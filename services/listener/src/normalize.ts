import { config } from "./config.js";
import { enrichToken } from "./helius.js";
import type { MarketEvent, PoolInfo, TokenInfo } from "./types.js";
import type { AccountData, PoolAdapter } from "./adapters/PoolAdapter.js";
import { PumpFunAdapter } from "./adapters/PumpFunAdapter.js";
import { RaydiumAdapter } from "./adapters/RaydiumAdapter.js";
import { enrichLive, type EnrichRpc } from "./analytics/enrichLive.js";
import { HeliusRpcClient } from "./rpc/HeliusRpcClient.js";

// Per-DEX pool decoders, selected by program id (see findAdapter).
const ADAPTERS: PoolAdapter[] = [new PumpFunAdapter(), new RaydiumAdapter()];

// The real-liquidity floor (SOL). Live holder/cluster enrichment only runs once
// a pool has crossed it — mirrors the engine's min_liquidity_sol so we never
// spend paid RPC on sub-floor dust. See engine RiskConfig.
export const REAL_LIQUIDITY_FLOOR = 5.0;

// Lazily-constructed live RPC client (only when liveEnrich is enabled). An
// injectable override keeps this testable with a mocked rpc and no network.
let _liveRpc: EnrichRpc | null = null;
let _liveRpcOverride: EnrichRpc | null = null;
export function __setLiveRpcForTest(rpc: EnrichRpc | null): void {
  _liveRpcOverride = rpc;
  _liveRpc = null;
}
function getLiveRpc(): EnrichRpc {
  if (_liveRpcOverride) return _liveRpcOverride;
  return (_liveRpc ??= new HeliusRpcClient(config.heliusRpcUrl));
}

// Pool fields a decoder may fill. Each one that the adapter actually fills
// gets a received_at timestamp recorded in event.meta.
const DECODED_FIELDS = [
  "liquidity_sol",
  "price_sol",
  "lp_burned_pct",
  "lp_locked",
] as const;

// Helius "enhanced transaction" webhook payloads arrive as an array of parsed
// transactions. We route each tx to a per-DEX adapter by program id and, when
// raw pool account data is available, decode real PoolInfo fields. Anything an
// adapter cannot determine is OMITTED so the engine errs on the side of caution.
export async function normalizeWebhook(payload: unknown): Promise<MarketEvent[]> {
  const txns = Array.isArray(payload) ? payload : [payload];
  const events: MarketEvent[] = [];

  for (const tx of txns) {
    const t = tx as HeliusEnhancedTx;
    const mint = pickNewMint(t);
    if (!mint) continue;

    const enrichment = await enrichToken(mint);
    const adapter = findAdapter(t);

    const meta: Record<string, unknown> = {
      // Preserve an upstream-declared origin (e.g. "launch-feed"); default to
      // the webhook source for stock Helius payloads.
      source: t.meta?.source ?? "helius-webhook",
      signature: t.signature,
    };

    let pool: PoolInfo;

    if (adapter) {
      meta.adapter = adapter.name;
      const acc = findPoolAccount(t, adapter);

      if (acc) {
        const decoded = adapter.decode(acc);
        const now = Date.now();
        const receivedAt: Record<string, number> = {};

        // Start from the decoded pool, falling back to sensible identifiers.
        pool = {
          pool_address: decoded.pool_address ?? acc.pubkey ?? t.signature ?? mint,
          base_mint: decoded.base_mint ?? mint,
        };
        if (decoded.quote_mint !== undefined) pool.quote_mint = decoded.quote_mint;

        // Merge only the fields the adapter actually filled and stamp each one.
        for (const field of DECODED_FIELDS) {
          const value = decoded[field];
          if (value !== undefined) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (pool as any)[field] = value;
            receivedAt[field] = now;
          }
        }

        if (Object.keys(receivedAt).length > 0) meta.received_at = receivedAt;
        meta.lp_status = deriveLpStatus(adapter, decoded);
      } else {
        // Adapter matched but no raw account to decode (webhook had none).
        pool = baseLinePool(t, mint);
        meta.lp_status = "unknown";
      }
    } else {
      // No recognized program id: keep the conservative legacy shape.
      pool = baseLinePool(t, mint);
    }

    const token: TokenInfo = { mint, ...enrichment };

    // LIVE ENRICHMENT (default OFF). Only when explicitly enabled AND the pool
    // has crossed the real-liquidity floor do we spend paid RPC to produce the
    // honest holder-concentration + funder-cluster fields. Never breaks the
    // default path: any failure is swallowed and the event ships as-is.
    if (config.liveEnrich && (pool.liquidity_sol ?? 0) >= REAL_LIQUIDITY_FLOOR) {
      try {
        const frag = await enrichLive(mint, getLiveRpc(), { live: true });
        Object.assign(token, frag.token);
        if (frag.meta.received_at) {
          const prior = (meta.received_at as Record<string, number>) ?? {};
          meta.received_at = { ...prior, ...frag.meta.received_at };
        }
        if (frag.meta.cluster) meta.cluster = frag.meta.cluster;
      } catch (err) {
        console.error(`[listener] enrichLive(${mint}) failed:`, (err as Error).message);
      }
    }

    events.push({
      type: "pool_created",
      token,
      pool,
      meta,
    });
  }

  return events;
}

// Conservative fallback pool: depth/price/LP unknown -> the risk filter will
// reject until a per-DEX decode fills them in.
function baseLinePool(t: HeliusEnhancedTx, mint: string): PoolInfo {
  return {
    pool_address: t.signature ?? mint,
    base_mint: mint,
    quote_mint: config.wsolMint,
    liquidity_sol: 0,
    lp_burned_pct: null,
    price_sol: null,
  };
}

// Program-id routing: scan the tx's instructions (and any provided account
// owners) and pick the first adapter that recognizes one of those programs.
function findAdapter(tx: HeliusEnhancedTx): PoolAdapter | undefined {
  const ids = new Set<string>();
  for (const ix of tx.instructions ?? []) {
    if (ix.programId) ids.add(ix.programId);
    for (const inner of ix.innerInstructions ?? []) {
      if (inner.programId) ids.add(inner.programId);
    }
  }
  for (const acc of tx.accounts ?? []) {
    if (acc.owner) ids.add(acc.owner);
  }
  if (tx.poolAccount?.owner) ids.add(tx.poolAccount.owner);

  for (const id of ids) {
    const adapter = ADAPTERS.find((a) => a.programIds.includes(id));
    if (adapter) return adapter;
  }
  return undefined;
}

// Locate raw pool account data on the tx, if the webhook carried any. The
// standard Helius enhanced payload does NOT include raw account data, so this
// is only populated when an upstream caller attaches it (poolAccount / a
// matching entry in accounts[]). When absent, decode is skipped.
function findPoolAccount(
  tx: HeliusEnhancedTx,
  adapter: PoolAdapter,
): AccountData | undefined {
  if (tx.poolAccount && adapter.programIds.includes(tx.poolAccount.owner)) {
    return tx.poolAccount;
  }
  for (const acc of tx.accounts ?? []) {
    if (acc.data && acc.owner && adapter.programIds.includes(acc.owner)) {
      return { pubkey: acc.pubkey, owner: acc.owner, data: acc.data };
    }
  }
  return undefined;
}

type LpStatus =
  | "burned"
  | "locked"
  | "program_custodied"
  | "unlocked"
  | "unknown";

// Map the decoded pool fields to a human-readable LP status for the engine.
function deriveLpStatus(
  adapter: PoolAdapter,
  decoded: Partial<PoolInfo>,
): LpStatus {
  if (decoded.lp_burned_pct === 100) return "burned";
  if (decoded.lp_locked === true) {
    // A pump.fun pre-migration curve's liquidity is custodied by the program
    // (not a user-held LP timelock) -> distinguish it as program_custodied.
    return adapter.name === "pumpfun" ? "program_custodied" : "locked";
  }
  if (decoded.lp_locked === false) return "unlocked";
  return "unknown";
}

// Heuristic mint selection for the token side. Real pool decodes set the mint
// from account data; this still drives which non-SOL token an event is about.
function pickNewMint(tx: HeliusEnhancedTx): string | null {
  const mints = new Set<string>();
  for (const tr of tx.tokenTransfers ?? []) {
    if (tr.mint && tr.mint !== config.wsolMint) mints.add(tr.mint);
  }
  for (const ad of tx.accountData ?? []) {
    for (const tb of ad.tokenBalanceChanges ?? []) {
      if (tb.mint && tb.mint !== config.wsolMint) mints.add(tb.mint);
    }
  }
  return mints.size === 1 ? [...mints][0] : null;
}

interface HeliusEnhancedTx {
  signature?: string;
  tokenTransfers?: Array<{ mint?: string }>;
  accountData?: Array<{
    tokenBalanceChanges?: Array<{ mint?: string }>;
  }>;
  instructions?: Array<{
    programId?: string;
    innerInstructions?: Array<{ programId?: string }>;
  }>;
  // Optional raw account data attached by an upstream enricher (not part of
  // the stock Helius enhanced payload).
  accounts?: Array<{ pubkey: string; owner?: string; data?: string }>;
  poolAccount?: AccountData;
  // Optional origin tag attached by an upstream producer (e.g. the launch feed).
  meta?: { source?: string };
}
