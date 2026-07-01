// Live pump.fun launch feed.
//
// Subscribes to new-token launches on the pump.fun bonding-curve program over a
// Helius WebSocket and feeds each detected launch through the EXISTING intake
// path (normalizeWebhook -> floor gate -> enrich-if-floor-crossed -> engine). It
// is a data *source* only: it opens one socket, cheaply decodes each message to
// a mint with ZERO rpc, dedupes, rate-limits admissions to bound paid-RPC burn,
// and hands a normalizeWebhook-shaped payload to an injected callback. All the
// risk/liveness gating stays where it already lives; nothing here is bypassed.
//
// Gated behind config.liveFeed (LIVE_FEED=1). With the flag off, nothing here
// runs and the listener's behaviour is byte-identical to before.

import { WebSocket as WsClient } from "ws";
import { config } from "./config.js";

/** The pump.fun bonding-curve program — the launch venue we watch. */
export const PUMP_FUN_BONDING_CURVE_PROGRAM =
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

/**
 * Anchor event discriminator for pump.fun `CreateEvent`, i.e.
 * sha256("event:CreateEvent")[:8] as hex. A token launch emits exactly one such
 * CPI event log carrying the new mint. Keying off the discriminator (not the
 * instruction name) is robust across Create / CreateV2 / future variants and
 * avoids false positives like "Instruction: CreateTokenAccount".
 */
export const CREATE_EVENT_DISCRIMINATOR = "1b72a94ddeeb6376";

const PROGRAM_DATA_PREFIX = "Program data: ";

// --- base58 (Solana pubkey) encoding, no dependency -------------------------

const B58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Encode(bytes: Uint8Array): string {
  const digits: number[] = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (let k = 0; k < bytes.length && bytes[k] === 0; k++) out += "1"; // leading zeros
  for (let q = digits.length - 1; q >= 0; q--) out += B58_ALPHABET[digits[q]];
  return out;
}

// --- cheap, no-RPC decode ---------------------------------------------------

/** Initial curve reserves as carried by the CreateEvent. real SOL is
 *  structurally ZERO at the create instant (the event has no such field). */
export interface CreateEventReserves {
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  tokenTotalSupply: bigint;
}

export interface DecodedCreateEvent {
  mint: string;
  bondingCurve: string;
  reserves?: CreateEventReserves;
}

/**
 * Decode a base64 pump.fun CreateEvent (as carried in a `Program data:` log),
 * or null if it is not a CreateEvent / is malformed. Borsh layout after the
 * 8-byte discriminator (verified against live captures):
 *   name:String, symbol:String, uri:String,
 *   mint:Pubkey, bonding_curve:Pubkey, user:Pubkey, creator:Pubkey,
 *   timestamp:i64, virtual_token_reserves:u64, virtual_sol_reserves:u64,
 *   real_token_reserves:u64, token_total_supply:u64
 * (String = u32-le length prefix + utf8 bytes; Pubkey = 32 raw bytes.)
 * The reserve tail is optional: if a future layout is shorter we still return
 * mint + bonding curve and simply OMIT reserves (never fabricate them).
 */
export function decodeCreateEvent(programDataB64: string): DecodedCreateEvent | null {
  let buf: Buffer;
  try {
    buf = Buffer.from(programDataB64, "base64");
  } catch {
    return null;
  }
  if (buf.length < 8) return null;
  if (buf.subarray(0, 8).toString("hex") !== CREATE_EVENT_DISCRIMINATOR) return null;

  let o = 8;
  const skipString = (): boolean => {
    if (o + 4 > buf.length) return false;
    const len = buf.readUInt32LE(o);
    o += 4;
    // Guard against absurd lengths (corrupt / wrong layout).
    if (len > buf.length || o + len > buf.length) return false;
    o += len;
    return true;
  };
  if (!skipString() || !skipString() || !skipString()) return null; // name, symbol, uri
  if (o + 64 > buf.length) return null;
  const out: DecodedCreateEvent = {
    mint: base58Encode(buf.subarray(o, o + 32)),
    bondingCurve: base58Encode(buf.subarray(o + 32, o + 64)),
  };

  // Reserve tail: user(32) + creator(32) + timestamp(8), then four u64s.
  const reservesAt = o + 128 + 8;
  if (reservesAt + 32 <= buf.length) {
    const reserves: CreateEventReserves = {
      virtualTokenReserves: buf.readBigUInt64LE(reservesAt),
      virtualSolReserves: buf.readBigUInt64LE(reservesAt + 8),
      realTokenReserves: buf.readBigUInt64LE(reservesAt + 16),
      tokenTotalSupply: buf.readBigUInt64LE(reservesAt + 24),
    };
    // Sanity: a curve with zero virtual reserves is not a plausible launch
    // layout — omit rather than ship garbage downstream.
    if (reserves.virtualTokenReserves > 0n && reserves.virtualSolReserves > 0n) {
      out.reserves = reserves;
    }
  }
  return out;
}

export type LaunchFeedMode = "logs" | "transactions";

export interface DetectedLaunch {
  mint: string;
  signature?: string;
  /** Bonding-curve account address, when the CreateEvent carried it. */
  bondingCurve?: string;
  /** Initial curve reserves from the CreateEvent (real SOL = 0 at t=0). */
  reserves?: CreateEventReserves;
}

/**
 * Detect a pump.fun launch in a single parsed WS message and return the mint
 * (+ signature), or null if the message is not a launch. Pure and network-free
 * — this is the "cheap decode BEFORE any per-mint RPC" the budget depends on.
 */
export function detectLaunch(
  raw: unknown,
  mode: LaunchFeedMode = "logs",
): DetectedLaunch | null {
  if (!raw || typeof raw !== "object") return null;
  const msg = raw as Record<string, unknown>;
  if ((msg as { method?: string }).method === undefined) return null; // e.g. sub-confirmation

  return mode === "transactions"
    ? detectFromTransaction(msg)
    : detectFromLogs(msg);
}

function detectFromLogs(msg: Record<string, unknown>): DetectedLaunch | null {
  if (msg.method !== "logsNotification") return null;
  const value = readNotificationValue(msg) as
    | { signature?: string; err?: unknown; logs?: unknown }
    | null;
  if (!value || value.err) return null;
  const logs = Array.isArray(value.logs) ? (value.logs as string[]) : [];
  for (const line of logs) {
    if (typeof line !== "string" || !line.startsWith(PROGRAM_DATA_PREFIX)) continue;
    const decoded = decodeCreateEvent(line.slice(PROGRAM_DATA_PREFIX.length));
    if (decoded) {
      return {
        mint: decoded.mint,
        bondingCurve: decoded.bondingCurve,
        reserves: decoded.reserves,
        signature: typeof value.signature === "string" ? value.signature : undefined,
      };
    }
  }
  return null;
}

// Helius enhanced transactionSubscribe: the launched mint is the sole non-WSOL
// mint appearing in the transaction's token balances. Only used on paid plans;
// the message shape mirrors Helius' documented transactionNotification.
function detectFromTransaction(msg: Record<string, unknown>): DetectedLaunch | null {
  if (msg.method !== "transactionNotification") return null;
  const value = readNotificationValue(msg) as
    | { signature?: string; transaction?: unknown } | null;
  if (!value) return null;
  const tx = value.transaction as
    | { meta?: { err?: unknown; postTokenBalances?: { mint?: string }[] } }
    | undefined;
  const meta = tx?.meta;
  if (!meta || meta.err) return null;
  const mints = new Set<string>();
  for (const b of meta.postTokenBalances ?? []) {
    if (b.mint && b.mint !== config.wsolMint) mints.add(b.mint);
  }
  if (mints.size !== 1) return null; // ambiguous / not a single-mint launch
  return {
    mint: [...mints][0],
    signature: typeof value.signature === "string" ? value.signature : undefined,
  };
}

function readNotificationValue(msg: Record<string, unknown>): unknown {
  const params = msg.params as { result?: { value?: unknown } } | undefined;
  return params?.result?.value ?? null;
}

/**
 * Map a detected launch into the payload shape normalizeWebhook already consumes
 * (an enhanced-tx-like object): one non-WSOL token transfer for the mint, tagged
 * with the bonding-curve program id so the pump.fun adapter is selected.
 *
 * When the CreateEvent carried the initial reserves, we also attach the curve
 * account in the standard 115-byte layout, rebuilt byte-for-byte from those
 * on-chain event values (real SOL = 0 at the create instant — the honest value,
 * not a stub). The EXISTING adapter decode then fills price/liquidity and the
 * received_at stamps, so `decoded` and `real_liquidity_known` populate from log
 * data alone, with zero RPC. Without reserves the payload stays account-free and
 * the normalizer keeps its conservative baseline.
 */
export function launchToWebhookPayload(launch: DetectedLaunch): unknown {
  const payload: Record<string, unknown> = {
    signature: launch.signature,
    tokenTransfers: [{ mint: launch.mint }],
    instructions: [{ programId: PUMP_FUN_BONDING_CURVE_PROGRAM }],
    meta: { source: "launch-feed" },
  };
  if (launch.reserves && launch.bondingCurve) {
    payload.poolAccount = {
      pubkey: launch.bondingCurve,
      owner: PUMP_FUN_BONDING_CURVE_PROGRAM,
      data: synthesizeCurveAccount(launch.reserves),
    };
  }
  return payload;
}

/** Rebuild a current-layout (115-byte) bonding-curve account from CreateEvent
 *  reserves: vTok@8, vSol@16, realTok@24, realSol@32 (=0 at create), supply@40,
 *  complete@48 (=0), quote_mint@83 zeroed (native SOL). Matches the shapes
 *  PumpFunAdapter.decodeCurrentCurve reads. */
function synthesizeCurveAccount(r: CreateEventReserves): string {
  const buf = Buffer.alloc(115);
  buf.writeBigUInt64LE(r.virtualTokenReserves, 8);
  buf.writeBigUInt64LE(r.virtualSolReserves, 16);
  buf.writeBigUInt64LE(r.realTokenReserves, 24);
  buf.writeBigUInt64LE(0n, 32); // real SOL deposited: zero at the create instant
  buf.writeBigUInt64LE(r.tokenTotalSupply, 40);
  // complete = 0 (pre-migration) and quote_mint left as 32 zero bytes @83
  // (all-zero pubkey = native SOL quote, which the adapter maps to WSOL).
  return buf.toString("base64");
}

// --- dedupe (bounded, FIFO eviction) ----------------------------------------

/** Remembers recently-seen mints so the same launch (surfacing in multiple
 *  messages) is forwarded once. Bounded via insertion-order eviction. */
export class MintDeduper {
  private readonly seen = new Set<string>();
  constructor(private readonly capacity = 5000) {}

  /** Returns true if this mint is newly seen (and records it); false if dup. */
  add(mint: string): boolean {
    if (this.seen.has(mint)) return false;
    this.seen.add(mint);
    if (this.seen.size > this.capacity) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }
}

// --- outbound-RPC rate limiter (token bucket) -------------------------------

/** A simple token-bucket limiter. Refills at `ratePerSec`, holds up to `burst`
 *  tokens. tryAcquire() consumes one token if available, else returns false. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = burst;
    this.last = now();
  }

  tryAcquire(): boolean {
    const t = this.now();
    const elapsed = (t - this.last) / 1000;
    if (elapsed > 0) {
      this.tokens = Math.min(this.burst, this.tokens + elapsed * this.ratePerSec);
      this.last = t;
    }
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

/** Exponential backoff with a 30s cap: 1s, 2s, 4s, 8s, 16s, 30s, 30s… */
export function backoffDelayMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** attempt);
}

// --- per-message pipeline ---------------------------------------------------

export interface LaunchFeedStats {
  detected: number;
  deduped: number;
  rateLimited: number;
  forwarded: number;
}

export interface LaunchFeedContext {
  mode: LaunchFeedMode;
  deduper: MintDeduper;
  limiter: TokenBucket;
  onLaunch: (payload: unknown) => Promise<void>;
  /** Fired once per fresh (deduped) mint, BEFORE the forward rate limiter —
   *  observation hooks (e.g. the yield tracker) must not lose launches to the
   *  enrichment budget. Never fired for duplicates. */
  onDetected?: (launch: DetectedLaunch) => void;
  log: (msg: string) => void;
  stats: LaunchFeedStats;
}

export type ProcessResult =
  | "forwarded"
  | "duplicate"
  | "rate_limited"
  | "skip";

/**
 * Run one WS message through the pipeline: cheap detect -> dedupe -> rate-limit
 * -> hand the normalizeWebhook payload to the sink. Returns what happened. Never
 * throws: a downstream failure is logged and swallowed so the socket stays up.
 */
export async function processLaunchMessage(
  raw: unknown,
  ctx: LaunchFeedContext,
): Promise<ProcessResult> {
  const launch = detectLaunch(raw, ctx.mode);
  if (!launch) return "skip";
  ctx.stats.detected++;

  if (!ctx.deduper.add(launch.mint)) {
    ctx.stats.deduped++;
    return "duplicate";
  }

  try {
    ctx.onDetected?.(launch);
  } catch (err) {
    ctx.log(`[launch-feed] onDetected failed for ${launch.mint}: ${(err as Error).message}`);
  }

  // Cheap work is done; the per-mint RPC (enrichToken, maybe enrichLive) is the
  // cost driver, so gate admissions here.
  if (!ctx.limiter.tryAcquire()) {
    ctx.stats.rateLimited++;
    ctx.log(`[launch-feed] rate-limited ${launch.mint} (RPC budget)`);
    return "rate_limited";
  }

  try {
    await ctx.onLaunch(launchToWebhookPayload(launch));
    ctx.stats.forwarded++;
    return "forwarded";
  } catch (err) {
    ctx.log(`[launch-feed] downstream failed for ${launch.mint}: ${(err as Error).message}`);
    return "forwarded";
  }
}

// --- socket runtime (reconnect + backoff) -----------------------------------

export interface MinimalSocket {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, cb: (...args: any[]) => void): void;
  send(data: string): void;
  close(): void;
}

export interface LaunchFeedDeps {
  onLaunch: (payload: unknown) => Promise<void>;
  /** Observation hook: fired once per fresh mint (see LaunchFeedContext). */
  onDetected?: (launch: DetectedLaunch) => void;
  createSocket?: (url: string) => MinimalSocket;
  log?: (msg: string) => void;
}

export interface LaunchFeedHandle {
  stop(): void;
  stats: LaunchFeedStats;
}

function subscribeRequest(mode: LaunchFeedMode): string {
  if (mode === "transactions") {
    return JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "transactionSubscribe",
      params: [
        { accountInclude: [PUMP_FUN_BONDING_CURVE_PROGRAM], failed: false },
        {
          commitment: "processed",
          encoding: "jsonParsed",
          transactionDetails: "full",
          maxSupportedTransactionVersion: 0,
        },
      ],
    });
  }
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "logsSubscribe",
    params: [
      { mentions: [PUMP_FUN_BONDING_CURVE_PROGRAM] },
      { commitment: "processed" },
    ],
  });
}

/**
 * Start the launch feed IFF config.liveFeed is on; otherwise return null and do
 * nothing (open no socket). The single entry point index.ts calls.
 */
export function maybeStartLaunchFeed(
  deps: LaunchFeedDeps,
): LaunchFeedHandle | null {
  if (!config.liveFeed) return null;
  return startLaunchFeed(deps);
}

function startLaunchFeed(deps: LaunchFeedDeps): LaunchFeedHandle {
  const log = deps.log ?? ((m: string) => console.log(m));
  const createSocket =
    deps.createSocket ?? ((url: string) => defaultSocketFactory(url));

  const ctx: LaunchFeedContext = {
    mode: config.launchFeedMode,
    deduper: new MintDeduper(),
    limiter: new TokenBucket(config.launchFeedRps, config.launchFeedRps),
    onLaunch: deps.onLaunch,
    onDetected: deps.onDetected,
    log,
    stats: { detected: 0, deduped: 0, rateLimited: 0, forwarded: 0 },
  };

  let stopped = false;
  let attempt = 0;
  let socket: MinimalSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = (): void => {
    if (stopped) return;
    log(`[launch-feed] connecting (mode=${ctx.mode}, program=${PUMP_FUN_BONDING_CURVE_PROGRAM})`);
    socket = createSocket(config.heliusWsUrl);

    socket.on("open", () => {
      attempt = 0;
      log(`[launch-feed] connected; active mode: ${ctx.mode}`);
      socket?.send(subscribeRequest(ctx.mode));
    });

    socket.on("message", (data: unknown) => {
      const parsed = parseMessage(data);
      if (parsed === null) return;
      // Detect a plan-unsupported error for transactionSubscribe and fall back.
      if (
        ctx.mode === "transactions" &&
        isSubscribeError(parsed)
      ) {
        log("[launch-feed] transactionSubscribe rejected by plan; falling back to logs mode");
        ctx.mode = "logs";
        socket?.send(subscribeRequest("logs"));
        return;
      }
      void processLaunchMessage(parsed, ctx);
    });

    socket.on("error", (err: unknown) => {
      log(`[launch-feed] socket error: ${(err as Error)?.message ?? String(err)}`);
    });

    socket.on("close", () => {
      if (stopped) return;
      const delay = backoffDelayMs(attempt++);
      log(`[launch-feed] disconnected; reconnecting in ${delay}ms (attempt ${attempt})`);
      reconnectTimer = setTimeout(connect, delay);
    });
  };

  connect();

  return {
    stats: ctx.stats,
    stop: () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        socket?.close();
      } catch {
        /* ignore */
      }
    },
  };
}

function parseMessage(data: unknown): Record<string, unknown> | null {
  try {
    const text =
      typeof data === "string"
        ? data
        : data instanceof Uint8Array || Buffer.isBuffer(data)
          ? Buffer.from(data as Uint8Array).toString("utf8")
          : String(data);
    const obj = JSON.parse(text);
    return obj && typeof obj === "object" ? (obj as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isSubscribeError(msg: Record<string, unknown>): boolean {
  return msg.id === 1 && msg.error !== undefined && msg.error !== null;
}

// Default transport: the `ws` client. Tests always inject createSocket, so this
// is only exercised in live mode.
function defaultSocketFactory(url: string): MinimalSocket {
  return new WsClient(url) as unknown as MinimalSocket;
}
