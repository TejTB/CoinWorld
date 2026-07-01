// Curve-yield measurement (Sprint 02b-pre).
//
// Answers ONE question with real data: of detected pump.fun launches, what
// fraction ever cross the real-liquidity floor, and how long does a crosser
// take? Each detected mint is tracked for a bounded window and its bonding
// curve re-polled on a bounded cadence; every poll goes through the SAME
// PumpFunAdapter decode as the webhook path, so the real-reserves-only rule
// (never count virtual SOL as liquidity) is enforced by the exact code that
// owns it. This module OBSERVES only — it never scores, trades, or feeds the
// engine's decision path; terminal records go to a dedicated append-only
// engine table via the injected onRecord sink.
//
// Budget: polls are batched (<=100 curve accounts per getMultipleAccounts
// call) and admissions run through a token bucket, so worst case at the
// defaults (300 tracked / 20s cadence) is 3 RPC calls per 20s ≈ 0.15 req/s.
//
// Gated behind config.trackYield (TRACK_YIELD=1). Default off; when off the
// listener is byte-identical to before.

import { config } from "./config.js";
import { PumpFunAdapter } from "./adapters/PumpFunAdapter.js";
import { REAL_LIQUIDITY_FLOOR } from "./normalize.js";
import { TokenBucket } from "./subscribe.js";

/** The one RPC surface the tracker needs (batched raw account fetch). */
export interface TrackerRpc {
  getMultipleAccountsRaw(
    addresses: string[],
  ): Promise<({ owner: string; data: string } | null)[]>;
}

export type TerminalReason =
  | "crossed"
  | "window_expired"
  | "migrated"
  | "closed"
  | "evicted"
  | "shutdown";

/** One finished observation — the append-only record the engine persists. */
export interface YieldObservation {
  mint: string;
  bonding_curve: string;
  detected_at: number; // epoch seconds
  polls: number;
  max_liquidity_sol: number;
  crossed: boolean;
  age_at_cross_s: number | null;
  migrated: boolean;
  terminal_reason: TerminalReason;
  samples: { age_s: number; liquidity_sol: number }[];
}

export interface YieldTrackerOpts {
  rpc: TrackerRpc;
  limiter: TokenBucket;
  onRecord: (obs: YieldObservation) => Promise<void>;
  floorSol?: number;
  pollS?: number;
  windowMin?: number;
  maxTracked?: number;
  /** Injectable clock (ms) for deterministic tests. Default Date.now. */
  now?: () => number;
  log?: (msg: string) => void;
}

interface Tracked {
  mint: string;
  bondingCurve: string;
  detectedAtMs: number;
  lastPollAtMs: number;
  polls: number;
  maxLiquiditySol: number;
  samples: { age_s: number; liquidity_sol: number }[];
}

const BATCH_SIZE = 100; // getMultipleAccounts hard limit
const STATS_LOG_EVERY_MS = 60_000;

export class YieldTracker {
  private readonly tracked = new Map<string, Tracked>();
  private readonly adapter = new PumpFunAdapter();
  private readonly rpc: TrackerRpc;
  private readonly limiter: TokenBucket;
  private readonly onRecord: (obs: YieldObservation) => Promise<void>;
  private readonly floorSol: number;
  private readonly pollMs: number;
  private readonly windowMs: number;
  private readonly maxTracked: number;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  /** Credit-relevant counter: total getMultipleAccounts calls made. */
  rpcCalls = 0;
  /** How many tracked mints ever crossed the floor. */
  crossedCount = 0;
  private terminals = 0;
  private lastStatsLogMs = 0;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(opts: YieldTrackerOpts) {
    this.rpc = opts.rpc;
    this.limiter = opts.limiter;
    this.onRecord = opts.onRecord;
    this.floorSol = opts.floorSol ?? REAL_LIQUIDITY_FLOOR;
    this.pollMs = (opts.pollS ?? config.trackPollS) * 1000;
    this.windowMs = (opts.windowMin ?? config.trackWindowMin) * 60_000;
    this.maxTracked = opts.maxTracked ?? config.maxTracked;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.log(m));
  }

  get trackedCount(): number {
    return this.tracked.size;
  }

  /** Begin tracking a freshly-detected launch. Duplicates are ignored; beyond
   *  maxTracked the OLDEST mint is evicted as a censored observation. */
  track(launch: { mint: string; bondingCurve?: string }): void {
    if (!launch.bondingCurve) return; // nothing to poll without the curve
    if (this.tracked.has(launch.mint)) return;
    if (this.tracked.size >= this.maxTracked) {
      const oldest = this.tracked.values().next().value;
      if (oldest) void this.finish(oldest, "evicted");
    }
    const t = this.now();
    this.tracked.set(launch.mint, {
      mint: launch.mint,
      bondingCurve: launch.bondingCurve,
      detectedAtMs: t,
      lastPollAtMs: t,
      polls: 0,
      maxLiquiditySol: 0,
      samples: [],
    });
  }

  /** One scheduler tick: expire windows, then batch-poll every due curve
   *  within the RPC budget (whatever the bucket denies stays due). */
  async pollDue(): Promise<void> {
    if (this.polling) return; // re-entrancy guard for slow RPC + fast ticker
    this.polling = true;
    try {
      const t = this.now();

      // 1) Window expiry (no RPC needed to know a window is over).
      for (const m of [...this.tracked.values()]) {
        if (t - m.detectedAtMs >= this.windowMs) {
          await this.finish(m, "window_expired");
        }
      }

      // 2) Batch-poll due curves.
      const due = [...this.tracked.values()].filter(
        (m) => t - m.lastPollAtMs >= this.pollMs,
      );
      for (let i = 0; i < due.length; i += BATCH_SIZE) {
        if (!this.limiter.tryAcquire()) break; // over budget: rest stay due
        const chunk = due.slice(i, i + BATCH_SIZE);
        this.rpcCalls++;
        let results: ({ owner: string; data: string } | null)[];
        try {
          results = await this.rpc.getMultipleAccountsRaw(
            chunk.map((m) => m.bondingCurve),
          );
        } catch (err) {
          this.log(`[yield] batch poll failed: ${(err as Error).message}`);
          continue; // chunk stays due; retried next tick
        }
        for (let j = 0; j < chunk.length; j++) {
          await this.applyPoll(chunk[j], results[j], t);
        }
      }

      this.maybeLogStats(t);
    } finally {
      this.polling = false;
    }
  }

  private async applyPoll(
    m: Tracked,
    acc: { owner: string; data: string } | null,
    t: number,
  ): Promise<void> {
    if (!this.tracked.has(m.mint)) return; // already terminal (e.g. expired)
    m.lastPollAtMs = t;
    m.polls++;

    if (!acc) {
      await this.finish(m, "closed");
      return;
    }

    // The SAME decode as the webhook path: liquidity is REAL reserves only.
    const decoded = this.adapter.decode({
      pubkey: m.bondingCurve,
      owner: acc.owner,
      data: acc.data,
    });
    const liq = decoded.liquidity_sol;
    if (liq !== undefined) {
      m.samples.push({
        age_s: Math.round((t - m.detectedAtMs) / 1000),
        liquidity_sol: liq,
      });
      if (liq > m.maxLiquiditySol) m.maxLiquiditySol = liq;
    }

    if (liq !== undefined && liq >= this.floorSol) {
      await this.finish(m, "crossed");
      return;
    }
    if (curveComplete(acc.data)) {
      await this.finish(m, "migrated");
    }
  }

  private async finish(m: Tracked, reason: TerminalReason): Promise<void> {
    this.tracked.delete(m.mint);
    this.terminals++;
    const crossed = reason === "crossed";
    if (crossed) this.crossedCount++;
    const obs: YieldObservation = {
      mint: m.mint,
      bonding_curve: m.bondingCurve,
      detected_at: m.detectedAtMs / 1000,
      polls: m.polls,
      max_liquidity_sol: m.maxLiquiditySol,
      crossed,
      age_at_cross_s: crossed
        ? Math.round((this.now() - m.detectedAtMs) / 1000)
        : null,
      migrated: reason === "migrated",
      terminal_reason: reason,
      samples: m.samples,
    };
    try {
      await this.onRecord(obs);
    } catch (err) {
      this.log(`[yield] record sink failed for ${m.mint}: ${(err as Error).message}`);
    }
  }

  private maybeLogStats(t: number): void {
    if (t - this.lastStatsLogMs < STATS_LOG_EVERY_MS) return;
    this.lastStatsLogMs = t;
    this.log(
      `[yield] tracking=${this.tracked.size} terminals=${this.terminals} ` +
        `crossed=${this.crossedCount} rpc_calls=${this.rpcCalls}`,
    );
  }

  /** Start the poll scheduler. */
  startTicker(tickMs = 1000): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => void this.pollDue(), tickMs);
  }

  stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  /** Stop and flush every still-tracked mint as a shutdown-censored record so
   *  a bounded run never silently discards in-flight observations. Flushes in
   *  parallel — a dying process gives us a narrow window. */
  async stop(): Promise<void> {
    this.stopTicker();
    const remaining = [...this.tracked.values()];
    await Promise.all(remaining.map((m) => this.finish(m, "shutdown")));
  }
}

/** complete flag lives at byte 48 in both legacy (49B) and current (>=115B)
 *  curve layouts. Undecodable/short data reads as not-complete. */
function curveComplete(dataB64: string): boolean {
  try {
    const buf = Buffer.from(dataB64, "base64");
    return buf.length >= 49 && buf.readUInt8(48) !== 0;
  } catch {
    return false;
  }
}

/**
 * Create + start the tracker IFF config.trackYield is on; otherwise null and
 * no side effects (byte-identical off path). Defaults come from config.
 */
export function maybeCreateYieldTracker(deps: {
  rpc: TrackerRpc;
  onRecord: (obs: YieldObservation) => Promise<void>;
  log?: (msg: string) => void;
}): YieldTracker | null {
  if (!config.trackYield) return null;
  const tracker = new YieldTracker({
    rpc: deps.rpc,
    // Its own small budget (2 req/s): worst case at defaults is ~0.15 req/s,
    // and launch-feed admissions (<=5/s) plus this stay inside free-tier 10/s.
    limiter: new TokenBucket(2, 2),
    onRecord: deps.onRecord,
    log: deps.log,
  });
  tracker.startTicker();
  return tracker;
}
