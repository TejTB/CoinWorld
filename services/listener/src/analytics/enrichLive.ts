// Live per-mint enrichment orchestrator.
//
// Combines holder-concentration enrichment (holderEnrichment.ts) and the funder-
// cluster walk (collectClusterReport.ts) into the token/meta fragments the
// engine reads, per the FROZEN meta CONTRACT:
//
//   token.top_holder_pct    = largest REAL owner's share of supply (curve/vault excluded)
//   token.top10_holder_pct  = top-N (<=20) owner-bounded share of supply
//   token.holder_count      = null  (a true count needs a paginated scan)
//   meta.received_at.top_holder_pct        = now  (ONLY when holder enrichment produced a value)
//   meta.cluster            = ClusterReport (pass-through when the live walk ran)
//   meta.received_at.same_source_cluster_pct = now  (ONLY when cluster.confidence >= 0.4)
//
// SAFETY: everything is behind opts.live === true (default OFF). With live off we
// make ZERO rpc calls, so production incurs no paid calls unless explicitly
// enabled. Intended to be invoked per FLOOR-CROSSING mint by the caller.

import type { TokenInfo } from "../types.js";
import {
  computeHolderConcentration,
  type HolderRpc,
  type HolderOpts,
} from "./holderEnrichment.js";
import {
  collectClusterReport,
  type SolanaRpc,
  type CollectOpts,
} from "./collectClusterReport.js";
import { LOW_CONF, type ClusterReport } from "./clusterDetector.js";

/**
 * The confidence gate: at/above this the cluster metric is trustworthy enough to
 * stamp a received_at. Mirrors clusterDetector.LOW_CONF (below it the engine
 * already treats cluster metrics as risky/unknown).
 */
export const MIN_CLUSTER_CONFIDENCE = LOW_CONF; // 0.4

/** The RPC surface enrichLive needs (holder enrichment + cluster walk). */
export type EnrichRpc = HolderRpc & SolanaRpc;

export interface EnrichLiveOpts {
  /** REQUIRED to make any network call. Default OFF for production safety. */
  live?: boolean;
  /** Curve token_total_supply override (uiAmount) for holder concentration. */
  totalSupply?: number;
  /** Extra holder-enrichment options (maxAccounts, topN, knownNonHolders). */
  holder?: Omit<HolderOpts, "totalSupply">;
  /** Extra cluster-walk options (maxOwners, maxHops, knownCexHotWallets, window). */
  cluster?: Omit<CollectOpts, "live">;
  /** Injectable clock for deterministic tests. Default Date.now. */
  now?: () => number;
}

export interface EnrichLiveResult {
  /** Token fields to merge onto event.token (only those actually produced). */
  token: Partial<TokenInfo>;
  /** Meta fragments to merge onto event.meta. */
  meta: {
    received_at?: { top_holder_pct?: number; same_source_cluster_pct?: number };
    cluster?: ClusterReport;
  };
}

/**
 * Enrich a single mint. Returns fragments to merge into the MarketEvent. Guarded
 * by opts.live: with live !== true this makes no rpc calls and returns empties.
 */
export async function enrichLive(
  mint: string,
  rpc: EnrichRpc,
  opts: EnrichLiveOpts,
): Promise<EnrichLiveResult> {
  const result: EnrichLiveResult = { token: {}, meta: {} };
  if (opts.live !== true) return result;

  const now = opts.now ?? Date.now;
  const receivedAt: { top_holder_pct?: number; same_source_cluster_pct?: number } = {};

  // --- Holder concentration ---
  const holder = await computeHolderConcentration(mint, rpc, {
    ...opts.holder,
    totalSupply: opts.totalSupply,
  });
  if (holder) {
    result.token.top_holder_pct = holder.top_holder_pct;
    result.token.top10_holder_pct = holder.top10_holder_pct;
    result.token.holder_count = null; // never fabricated
    receivedAt.top_holder_pct = now();
  }

  // --- Funder cluster walk ---
  const cluster = await collectClusterReport(mint, rpc, {
    ...opts.cluster,
    live: true,
  });
  // Always pass the cluster through; the engine treats low-confidence as unknown.
  result.meta.cluster = cluster;
  // Only stamp the metric as trustworthy when confidence clears the gate.
  if (cluster.confidence >= MIN_CLUSTER_CONFIDENCE) {
    receivedAt.same_source_cluster_pct = now();
  }

  if (Object.keys(receivedAt).length > 0) result.meta.received_at = receivedAt;
  return result;
}
