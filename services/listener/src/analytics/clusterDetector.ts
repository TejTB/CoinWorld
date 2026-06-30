// Funding-cluster detector v0.
//
// Goal: DETECT bundle/sniper patterns in OTHER people's coins so the engine can
// avoid being the exit liquidity. This module is deliberately split into a PURE
// graph analyzer (`analyzeFunderGraph`, this file) and a live RPC collector
// (`collectClusterReport`, ./collectClusterReport.ts) so the analysis is fully
// testable with synthetic graphs and zero network.
//
// HONESTY PRINCIPLE: correlation is not common ownership. We never claim more
// certainty than the graph supports. When the sampled graph is sparse or the
// RPC was rate-limited, we LOWER `confidence` rather than inventing a clean
// number. The engine treats unknown/low-confidence cluster metrics as RISKY, so
// a low confidence is the conservative signal — never a green light.

/** Frozen output interface — do NOT change shape. */
export interface ClusterReport {
  /** 0..1 — share of top-holder supply traced to a common funding ancestor set. */
  same_source_cluster_pct: number;
  /** 0..1 — top holders with near-zero prior history. */
  fresh_top_wallet_ratio: number;
  /** 0..1 — buyer-set overlap across the rolling window. */
  repeat_wallet_ratio: number;
  /** 0..1 — low confidence must raise caller conservatism. */
  confidence: number;
  /** max funding hops walked (start 2). */
  hops: number;
  /** how many top holders we actually resolved. */
  sampled_holders: number;
}

export interface HolderNode {
  owner: string;
  /** 0..1 of top-holder supply. */
  supplyShare: number;
  /** prior signatures seen for this wallet (proxy for age/history). */
  firstSeenSigCount: number;
  /** hop-1 funder (the wallet that first sent SOL to this holder). */
  firstFundedBy?: string;
  /** resolved common ancestor within MAX_HOPS, undefined if unresolved. */
  ancestor?: string;
}

export interface GraphInput {
  holders: HolderNode[];
  knownCexHotWallets: Set<string>;
  maxHops: number;
  /** how many top holders we intended to resolve. */
  requestedHolders: number;
  /** how many top holders we actually resolved (owner fetched). */
  resolvedHolders: number;
  /** any RPC call hit a 429 / rate-limit and we degraded. */
  rateLimited: boolean;
  /** rolling buyer window; absent => repeat ratio unknown (lowers confidence). */
  window?: { repeatBuyers: number; totalBuyers: number };
}

/** A wallet with <= this many prior signatures is treated as "fresh". */
export const FRESH_SIG_THRESHOLD = 2;

/** Below this confidence the engine should treat metrics as risky/unknown. */
export const LOW_CONF = 0.4;

/** Hard multiplicative penalty applied to confidence when rate-limited. */
export const RATE_LIMIT_PENALTY = 0.3;

/** Confidence penalty when no buyer window is available (repeat ratio unknown). */
export const NO_WINDOW_PENALTY = 0.8;

function clamp01(x: number): number {
  if (Number.isNaN(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

/**
 * Pure analysis over an already-collected in-memory funder graph.
 *
 * same_source_cluster_pct: summed supplyShare of holders whose `ancestor` is a
 *   SHARED FRESH funder — an ancestor that funds >= 2 sampled holders AND is NOT
 *   a known CEX hot wallet. A shared CEX hot wallet is benign (lots of unrelated
 *   users withdraw from the same exchange) and is therefore excluded.
 *
 * confidence: starts at 1.0 and is multiplied down by sampling completeness,
 *   ancestor-resolution completeness, an optional no-window penalty, and a hard
 *   rate-limit penalty. See LOW_CONF for the conservatism threshold.
 *
 * CONSERVATISM RULE (documented, intentional): when confidence < LOW_CONF we do
 * NOT zero or massage same_source_cluster_pct. We return the measured % AND the
 * honest low confidence together, so the engine — which already penalizes
 * unknown/low-confidence cluster metrics — makes the conservative call. Handing
 * back a fabricated clean number would be the dangerous behavior; we never do
 * that.
 */
export function analyzeFunderGraph(input: GraphInput): ClusterReport {
  const {
    holders,
    knownCexHotWallets,
    maxHops,
    requestedHolders,
    resolvedHolders,
    rateLimited,
    window,
  } = input;

  const sampled = holders.length;

  // --- same_source_cluster_pct ---
  // Count how many sampled holders each resolved ancestor funds.
  const ancestorCounts = new Map<string, number>();
  for (const h of holders) {
    if (h.ancestor === undefined) continue;
    ancestorCounts.set(h.ancestor, (ancestorCounts.get(h.ancestor) ?? 0) + 1);
  }
  // A "shared fresh funder" funds >= 2 sampled holders and is not a CEX wallet.
  const sharedFreshFunders = new Set<string>();
  for (const [ancestor, count] of ancestorCounts) {
    if (count >= 2 && !knownCexHotWallets.has(ancestor)) {
      sharedFreshFunders.add(ancestor);
    }
  }
  let clusterSupply = 0;
  for (const h of holders) {
    if (h.ancestor !== undefined && sharedFreshFunders.has(h.ancestor)) {
      clusterSupply += h.supplyShare;
    }
  }
  const same_source_cluster_pct = clamp01(clusterSupply);

  // --- fresh_top_wallet_ratio ---
  const freshCount = holders.filter(
    (h) => h.firstSeenSigCount <= FRESH_SIG_THRESHOLD,
  ).length;
  const fresh_top_wallet_ratio = sampled > 0 ? freshCount / sampled : 0;

  // --- repeat_wallet_ratio ---
  const repeat_wallet_ratio =
    window && window.totalBuyers > 0 ? window.repeatBuyers / window.totalBuyers : 0;

  // --- confidence ---
  // Factor 1: sampling completeness. If we only resolved 2 of 10 requested
  // holders, the picture is sparse and confidence drops proportionally.
  const samplingFactor =
    requestedHolders > 0 ? clamp01(resolvedHolders / requestedHolders) : 0;

  // Factor 2: ancestor-resolution completeness. Holders whose funding ancestor
  // could not be walked within maxHops weaken our cluster claim.
  const resolvedAncestors = holders.filter((h) => h.ancestor !== undefined).length;
  const ancestorFactor = sampled > 0 ? resolvedAncestors / sampled : 0;

  // Factor 3: no-window penalty — we cannot measure buyer overlap.
  const windowFactor = window ? 1 : NO_WINDOW_PENALTY;

  // Factor 4: hard rate-limit penalty.
  const rateFactor = rateLimited ? RATE_LIMIT_PENALTY : 1;

  const confidence = clamp01(
    samplingFactor * ancestorFactor * windowFactor * rateFactor,
  );

  return {
    same_source_cluster_pct,
    fresh_top_wallet_ratio,
    repeat_wallet_ratio,
    confidence,
    hops: maxHops,
    sampled_holders: sampled,
  };
}
