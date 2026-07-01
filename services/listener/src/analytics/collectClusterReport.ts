// Live funding-cluster collector.
//
// Walks the on-chain funder graph for a mint via an injected RPC client, builds
// an in-memory HolderNode[] graph, then hands it to the PURE analyzer
// (analyzeFunderGraph) for scoring. All network I/O lives here behind an
// interface so tests can mock it with vi.fn() — there is NO real network here.
//
// SAFETY: the live walk is behind a default-OFF flag. Unless opts.live === true
// we return a conservative empty report and make ZERO rpc calls, so production
// never incurs paid RPC unless explicitly enabled.

import {
  analyzeFunderGraph,
  type ClusterReport,
  type HolderNode,
} from "./clusterDetector.js";

/** Minimal Solana RPC surface needed for the funder walk. Mockable in tests. */
export interface SolanaRpc {
  /** Top token accounts for a mint (<= ~20). uiAmount is the human balance. */
  getTokenLargestAccounts(
    mint: string,
  ): Promise<{ address: string; uiAmount: number }[]>;
  /** Owners for a batch of token accounts. null = could not resolve. */
  getMultipleAccounts(
    addresses: string[],
  ): Promise<({ owner: string } | null)[]>;
  /** Signatures for an address, newest-first (oldest is the LAST element). */
  getSignaturesForAddress(
    address: string,
    limit: number,
  ): Promise<{ signature: string }[]>;
  /** A parsed transaction with parallel account-key / lamport-balance arrays. */
  getTransaction(signature: string): Promise<{
    accountKeys: string[];
    preBalances: number[];
    postBalances: number[];
  } | null>;
}

export interface CollectOpts {
  /** REQUIRED to make any network call. Default OFF for production safety. */
  live?: boolean;
  /** Cap on how many top holders we resolve (paid-call budget). Default 10. */
  maxOwners?: number;
  /** Max funding hops to walk. Default MAX_HOPS (2). */
  maxHops?: number;
  /** Benign shared funders (exchange hot wallets) to exclude from clusters. */
  knownCexHotWallets?: Set<string>;
  /** Optional rolling buyer window for the repeat-wallet metric. */
  window?: { repeatBuyers: number; totalBuyers: number };
}

export const MAX_HOPS = 2;
export const DEFAULT_MAX_OWNERS = 10;
/** How many signatures to pull when sizing history / finding the oldest tx. */
export const SIG_LIMIT = 50;

/** The conservative empty report returned when the live walk is disabled. */
export function emptyReport(): ClusterReport {
  return {
    same_source_cluster_pct: 0,
    fresh_top_wallet_ratio: 0,
    repeat_wallet_ratio: 0,
    confidence: 0,
    hops: 0,
    sampled_holders: 0,
  };
}

function isRateLimit(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|rate.?limit|too many requests/i.test(msg);
}

/**
 * Find the wallet that sent SOL to `recipient` in a transaction: the non-
 * recipient account with the largest lamport decrease. Returns null if the
 * recipient did not gain lamports or no sender is found. v0 heuristic.
 */
function findInboundSolFunder(
  tx: { accountKeys: string[]; preBalances: number[]; postBalances: number[] },
  recipient: string,
): string | null {
  const { accountKeys, preBalances, postBalances } = tx;
  const ri = accountKeys.indexOf(recipient);
  if (ri < 0) return null;
  // Recipient must have actually received lamports for this to be a funding tx.
  if (!(postBalances[ri] > preBalances[ri])) return null;
  let bestFunder: string | null = null;
  let bestDelta = 0;
  for (let i = 0; i < accountKeys.length; i++) {
    if (accountKeys[i] === recipient) continue;
    const delta = (preBalances[i] ?? 0) - (postBalances[i] ?? 0); // lamports sent
    if (delta > bestDelta) {
      bestDelta = delta;
      bestFunder = accountKeys[i];
    }
  }
  return bestFunder;
}

/**
 * Collect a ClusterReport for `mint`. Default OFF: without opts.live === true
 * this returns emptyReport() and makes no rpc calls. With live enabled it walks
 * largest-accounts -> owners -> (up to MAX_HOPS) funders, then analyzes.
 *
 * Never throws on RPC failure: errors are caught and degrade the report
 * (rate-limit errors additionally trip the hard confidence penalty).
 */
export async function collectClusterReport(
  mint: string,
  rpc: SolanaRpc,
  opts: CollectOpts,
): Promise<ClusterReport> {
  if (opts.live !== true) return emptyReport();

  const maxOwners = opts.maxOwners ?? DEFAULT_MAX_OWNERS;
  const maxHops = opts.maxHops ?? MAX_HOPS;
  const knownCexHotWallets = opts.knownCexHotWallets ?? new Set<string>();

  const state = { rateLimited: false };
  async function safe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (isRateLimit(err)) state.rateLimited = true;
      return fallback;
    }
  }

  // 1) Top token accounts (cap to the paid-call budget).
  const largest = await safe(
    () => rpc.getTokenLargestAccounts(mint),
    [] as { address: string; uiAmount: number }[],
  );
  const capped = largest.slice(0, maxOwners);
  const requestedHolders = capped.length;

  if (requestedHolders === 0) {
    return analyzeFunderGraph({
      holders: [],
      knownCexHotWallets,
      maxHops,
      requestedHolders: 0,
      resolvedHolders: 0,
      rateLimited: state.rateLimited,
      window: opts.window,
    });
  }

  // Supply share is relative to the top-holder supply we actually sampled.
  const totalSampledSupply = capped.reduce((s, a) => s + a.uiAmount, 0);

  // 2) Resolve owners for the sampled token accounts.
  const owners = await safe(
    () => rpc.getMultipleAccounts(capped.map((a) => a.address)),
    capped.map(() => null as { owner: string } | null),
  );

  // Walk one address up to its oldest funder (one hop). Returns null on miss.
  async function funderOfAddress(address: string): Promise<string | null> {
    const sigs = await safe(
      () => rpc.getSignaturesForAddress(address, SIG_LIMIT),
      [] as { signature: string }[],
    );
    if (sigs.length === 0) return null;
    const oldest = sigs[sigs.length - 1].signature;
    const tx = await safe(() => rpc.getTransaction(oldest), null);
    if (!tx) return null;
    return findInboundSolFunder(tx, address);
  }

  // 3) Build holder nodes by walking the funding graph for each resolved owner.
  const holders: HolderNode[] = [];
  for (let i = 0; i < capped.length; i++) {
    const ownerInfo = owners[i];
    if (!ownerInfo) continue; // unresolved -> not sampled (lowers samplingFactor)
    const owner = ownerInfo.owner;
    const supplyShare =
      totalSampledSupply > 0 ? capped[i].uiAmount / totalSampledSupply : 0;

    // History size: how many prior signatures (proxy for wallet age/freshness).
    const ownerSigs = await safe(
      () => rpc.getSignaturesForAddress(owner, SIG_LIMIT),
      [] as { signature: string }[],
    );
    const firstSeenSigCount = ownerSigs.length;

    // hop 1: first inbound SOL funder of the owner.
    let firstFundedBy: string | undefined;
    let ancestor: string | undefined;
    if (ownerSigs.length > 0) {
      const oldest = ownerSigs[ownerSigs.length - 1].signature;
      const tx = await safe(() => rpc.getTransaction(oldest), null);
      const hop1 = tx ? findInboundSolFunder(tx, owner) : null;
      if (hop1) {
        firstFundedBy = hop1;
        ancestor = hop1;
        // hops 2..maxHops: keep walking up; deepest funder reached = ancestor.
        let current = hop1;
        for (let hop = 2; hop <= maxHops; hop++) {
          const next = await funderOfAddress(current);
          if (!next) break;
          ancestor = next;
          current = next;
        }
      }
    }

    holders.push({ owner, supplyShare, firstSeenSigCount, firstFundedBy, ancestor });
  }

  // 4) Pure scoring over the collected graph.
  return analyzeFunderGraph({
    holders,
    knownCexHotWallets,
    maxHops,
    requestedHolders,
    resolvedHolders: holders.length,
    rateLimited: state.rateLimited,
    window: opts.window,
  });
}
