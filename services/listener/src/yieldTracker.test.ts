import { describe, it, expect, vi, afterEach } from "vitest";
import { config } from "./config.js";
import { TokenBucket } from "./subscribe.js";
import {
  YieldTracker,
  maybeCreateYieldTracker,
  type TrackerRpc,
  type YieldObservation,
} from "./yieldTracker.js";

const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const FLOOR = 5.0;

// Build a current-layout (115-byte) bonding-curve account with a given real-SOL
// depth and complete flag — same shape the live chain serves.
function curveData(realSol: number, complete = false): string {
  const buf = Buffer.alloc(115);
  buf.writeBigUInt64LE(1_000_000_000_000n, 8); // virtualTokenReserves
  buf.writeBigUInt64LE(30_000_000_000n, 16); // virtualSolReserves
  buf.writeBigUInt64LE(500_000_000_000n, 24); // realTokenReserves
  buf.writeBigUInt64LE(BigInt(Math.round(realSol * 1e9)), 32); // realQuoteReserves
  buf.writeBigUInt64LE(1_000_000_000_000_000n, 40); // token_total_supply
  buf.writeUInt8(complete ? 1 : 0, 48);
  return buf.toString("base64");
}

// An rpc whose per-curve responses are scripted: each poll pops the next entry
// from that curve's sequence (last entry repeats).
function scriptedRpc(script: Record<string, ({ realSol: number; complete?: boolean } | null)[]>): TrackerRpc & {
  calls: string[][];
} {
  const cursors: Record<string, number> = {};
  const calls: string[][] = [];
  return {
    calls,
    getMultipleAccountsRaw: vi.fn(async (addrs: string[]) => {
      calls.push([...addrs]);
      return addrs.map((a) => {
        const seq = script[a];
        if (!seq) return null;
        const i = Math.min(cursors[a] ?? 0, seq.length - 1);
        cursors[a] = (cursors[a] ?? 0) + 1;
        const step = seq[i];
        if (step === null) return null;
        return { owner: PUMP_PROGRAM, data: curveData(step.realSol, step.complete) };
      });
    }),
  };
}

interface Harness {
  tracker: YieldTracker;
  records: YieldObservation[];
  advance: (ms: number) => void;
  rpc: ReturnType<typeof scriptedRpc>;
}

function makeTracker(
  script: Record<string, ({ realSol: number; complete?: boolean } | null)[]>,
  opts: Partial<{ pollS: number; windowMin: number; maxTracked: number; limiter: TokenBucket }> = {},
): Harness {
  let now = 1_000_000_000_000; // fixed epoch ms
  const clock = () => now;
  const records: YieldObservation[] = [];
  const rpc = scriptedRpc(script);
  const tracker = new YieldTracker({
    rpc,
    limiter: opts.limiter ?? new TokenBucket(1000, 1000, clock),
    onRecord: async (r) => {
      records.push(r);
    },
    floorSol: FLOOR,
    pollS: opts.pollS ?? 20,
    windowMin: opts.windowMin ?? 30,
    maxTracked: opts.maxTracked ?? 300,
    now: clock,
    log: () => {},
  });
  return { tracker, records, advance: (ms) => (now += ms), rpc };
}

afterEach(() => {
  config.trackYield = false;
  vi.restoreAllMocks();
});

describe("YieldTracker — cross detection on a rising-reserves curve", () => {
  it("records a floor cross with age-at-cross and stops tracking the mint", async () => {
    const h = makeTracker({
      CURVE_A: [{ realSol: 0.5 }, { realSol: 3.2 }, { realSol: 6.1 }], // crosses on 3rd poll
    });
    h.tracker.track({ mint: "MINT_A", bondingCurve: "CURVE_A" });
    expect(h.tracker.trackedCount).toBe(1);

    for (let i = 0; i < 3; i++) {
      h.advance(20_000);
      await h.tracker.pollDue();
    }

    expect(h.records).toHaveLength(1);
    const r = h.records[0];
    expect(r.mint).toBe("MINT_A");
    expect(r.crossed).toBe(true);
    expect(r.terminal_reason).toBe("crossed");
    expect(r.age_at_cross_s).toBe(60); // 3 polls x 20s
    expect(r.max_liquidity_sol).toBeCloseTo(6.1, 6);
    expect(r.samples.map((s) => s.liquidity_sol)).toEqual([0.5, 3.2, 6.1]);
    expect(h.tracker.trackedCount).toBe(0); // terminal -> stop tracking
  });

  it("NEVER treats virtual reserves as liquidity (the load-bearing rule)", async () => {
    // 30 virtual SOL on the curve, real deposits only 1 SOL -> must NOT cross.
    const h = makeTracker({ CURVE_V: [{ realSol: 1.0 }] });
    h.tracker.track({ mint: "MINT_V", bondingCurve: "CURVE_V" });
    h.advance(20_000);
    await h.tracker.pollDue();
    expect(h.records).toHaveLength(0);
    expect(h.tracker.trackedCount).toBe(1); // still tracking, no cross
  });
});

describe("YieldTracker — terminal reasons", () => {
  it("window expiry records a censored non-cross with max liquidity", async () => {
    const h = makeTracker({ CURVE_W: [{ realSol: 2.0 }] }, { windowMin: 1 }); // 60s window
    h.tracker.track({ mint: "MINT_W", bondingCurve: "CURVE_W" });
    h.advance(20_000);
    await h.tracker.pollDue(); // one sample at 2.0
    h.advance(50_000); // age now 70s > 60s window
    await h.tracker.pollDue();
    expect(h.records).toHaveLength(1);
    expect(h.records[0].terminal_reason).toBe("window_expired");
    expect(h.records[0].crossed).toBe(false);
    expect(h.records[0].max_liquidity_sol).toBeCloseTo(2.0, 6);
  });

  it("curve completion records a migration terminal", async () => {
    const h = makeTracker({
      CURVE_M: [{ realSol: 3.0 }, { realSol: 4.0, complete: true }],
    });
    h.tracker.track({ mint: "MINT_M", bondingCurve: "CURVE_M" });
    h.advance(20_000);
    await h.tracker.pollDue();
    h.advance(20_000);
    await h.tracker.pollDue();
    expect(h.records).toHaveLength(1);
    expect(h.records[0].terminal_reason).toBe("migrated");
    expect(h.records[0].migrated).toBe(true);
  });

  it("a vanished account records a closed terminal", async () => {
    const h = makeTracker({ CURVE_C: [{ realSol: 1.0 }, null] });
    h.tracker.track({ mint: "MINT_C", bondingCurve: "CURVE_C" });
    h.advance(20_000);
    await h.tracker.pollDue();
    h.advance(20_000);
    await h.tracker.pollDue();
    expect(h.records).toHaveLength(1);
    expect(h.records[0].terminal_reason).toBe("closed");
  });

  it("stop() flushes still-tracked mints as shutdown-censored records", async () => {
    const h = makeTracker({ CURVE_S: [{ realSol: 1.5 }] });
    h.tracker.track({ mint: "MINT_S", bondingCurve: "CURVE_S" });
    h.advance(20_000);
    await h.tracker.pollDue();
    await h.tracker.stop();
    expect(h.records).toHaveLength(1);
    expect(h.records[0].terminal_reason).toBe("shutdown");
    expect(h.records[0].max_liquidity_sol).toBeCloseTo(1.5, 6);
  });
});

describe("YieldTracker — bounds and budget", () => {
  it("caps concurrent tracked mints, evicting the OLDEST as censored", async () => {
    const h = makeTracker({}, { maxTracked: 2 });
    h.tracker.track({ mint: "M1", bondingCurve: "C1" });
    h.tracker.track({ mint: "M2", bondingCurve: "C2" });
    h.tracker.track({ mint: "M3", bondingCurve: "C3" }); // evicts M1
    // eviction records may flush asynchronously; give the microtask queue a turn
    await Promise.resolve();
    expect(h.tracker.trackedCount).toBe(2);
    expect(h.records).toHaveLength(1);
    expect(h.records[0].mint).toBe("M1");
    expect(h.records[0].terminal_reason).toBe("evicted");
  });

  it("ignores duplicate track() calls for the same mint", () => {
    const h = makeTracker({});
    h.tracker.track({ mint: "M1", bondingCurve: "C1" });
    h.tracker.track({ mint: "M1", bondingCurve: "C1" });
    expect(h.tracker.trackedCount).toBe(1);
  });

  it("batches all due curves into <=100-address RPC calls", async () => {
    const script: Record<string, { realSol: number }[]> = {};
    const h = makeTracker(script);
    for (let i = 0; i < 150; i++) {
      script[`C${i}`] = [{ realSol: 0.1 }];
      h.tracker.track({ mint: `M${i}`, bondingCurve: `C${i}` });
    }
    h.advance(20_000);
    await h.tracker.pollDue();
    expect(h.rpc.calls).toHaveLength(2); // 100 + 50
    expect(h.rpc.calls[0]).toHaveLength(100);
    expect(h.rpc.calls[1]).toHaveLength(50);
    expect(h.tracker.rpcCalls).toBe(2);
  });

  it("defers polling (no RPC) when the token bucket is empty — mints stay tracked", async () => {
    const h = makeTracker(
      { C1: [{ realSol: 9.9 }] },
      { limiter: new TokenBucket(0.0001, 0) },
    );
    h.tracker.track({ mint: "M1", bondingCurve: "C1" });
    h.advance(20_000);
    await h.tracker.pollDue();
    expect(h.rpc.calls).toHaveLength(0);
    expect(h.tracker.trackedCount).toBe(1);
    expect(h.records).toHaveLength(0);
  });
});

describe("TRACK_YIELD gate", () => {
  it("maybeCreateYieldTracker returns null when config.trackYield is off", () => {
    config.trackYield = false;
    const t = maybeCreateYieldTracker({
      rpc: scriptedRpc({}),
      onRecord: async () => {},
    });
    expect(t).toBeNull();
  });

  it("creates a tracker when config.trackYield is on", () => {
    config.trackYield = true;
    const t = maybeCreateYieldTracker({
      rpc: scriptedRpc({}),
      onRecord: async () => {},
    });
    expect(t).not.toBeNull();
    t!.stopTicker();
  });
});
