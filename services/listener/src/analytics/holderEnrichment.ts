// Live holder-concentration enrichment.
//
// Produces the two owner-level concentration fields the engine needs to be
// liveness-complete: top_holder_pct and top10_holder_pct. Both are computed
// HONESTLY over REAL owners only — after excluding program-controlled accounts
// (the bonding-curve reserve, AMM/LP vaults, incinerator, etc.).
//
// THE TRAP THIS FILE EXISTS TO AVOID (load-bearing):
//   A pre-migration pump.fun curve holds ~85% of supply in its reserve ATA.
//   getTokenLargestAccounts returns that ATA as the #1 "holder". Taken naively,
//   top_holder_pct = 0.85 and EVERY mid-curve token trips the engine's 0.20
//   concentration gate — the entire cohort is falsely rejected. The reserve ATA
//   is NOT a real owner: its authority is a PDA owned by the pump program, not
//   the System Program. We exclude such non-holders BEFORE computing anything.
//
// All network I/O is behind the injected HolderRpc so tests mock it with
// vi.fn() — there is NO real network here. Never throws: on any RPC failure we
// return null and the caller leaves the fields UNSET, so liveness stays
// (correctly) incomplete rather than fabricating a value.

/** System Program — an authority whose program-owner is this is a real wallet. */
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
/** The burn address: tokens sent here are destroyed, not "held". */
export const INCINERATOR = "1nc1nerator11111111111111111111111111111111";
/** Wrapped SOL mint — never a real token holder of some other mint. */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/**
 * Static non-holders excluded regardless of program-owner. The incinerator is
 * System-owned yet its balance is burned (not owned); the wSOL mint is not a
 * wallet. Program-controlled reserves/vaults are caught dynamically instead
 * (program-owner != System Program).
 */
export const KNOWN_NON_HOLDERS: ReadonlySet<string> = new Set([INCINERATOR, WSOL_MINT]);

/** Parsed account info, as returned by getAccountInfo with jsonParsed encoding. */
export interface ParsedAccount {
  /** The program that OWNS this account. System Program => a real wallet. */
  owner: string;
  /** jsonParsed data. For an SPL token account, info.owner = the AUTHORITY. */
  parsed?: { info?: { owner?: string } } | null;
}

/** Minimal RPC surface holder enrichment needs. Mockable in tests. */
export interface HolderRpc {
  /** Up to ~20 largest token accounts for a mint (uiAmount = human balance). */
  getTokenLargestAccounts(
    mint: string,
  ): Promise<{ address: string; uiAmount: number }[]>;
  /** jsonParsed account info for an address (null if not found). */
  getAccountInfo(address: string): Promise<ParsedAccount | null>;
  /** Total supply of a mint (uiAmount = human units), null if unavailable. */
  getTokenSupply(mint: string): Promise<{ uiAmount: number } | null>;
}

export interface HolderOpts {
  /** Cap on largest accounts to sample. Default 20 (RPC returns <= 20). */
  maxAccounts?: number;
  /** Top-N owners folded into top10_holder_pct. Default 10, clamped to <= 20. */
  topN?: number;
  /** Curve token_total_supply override (uiAmount). Skips getTokenSupply. */
  totalSupply?: number;
  /** Extra static non-holders on top of KNOWN_NON_HOLDERS. */
  knownNonHolders?: ReadonlySet<string>;
}

export interface HolderConcentration {
  /** 0..1 — largest REAL OWNER's share of TOTAL SUPPLY (after exclusion). */
  top_holder_pct: number;
  /**
   * 0..1 — sum of the top-N (<=20) REAL OWNER balances over total supply.
   * NOTE: this is top-N-OWNER-BOUNDED, not a true "top 10 of ALL holders": it
   * is bounded by the <=20 largest accounts getTokenLargestAccounts returns.
   */
  top10_holder_pct: number;
  /** null: a true holder count needs a paginated scan (out of scope) — never fabricated. */
  holder_count: null;
  /** Token-account addresses excluded as non-holders (reserves/vaults/burn). */
  excluded: string[];
  /** How many largest token accounts were sampled. */
  sampledAccounts: number;
  /** Always true: concentration is computed at the OWNER (authority) level. */
  ownerLevel: true;
  /**
   * The NAIVE top holder share (max token-account balance / supply, WITHOUT
   * exclusion). Surfaced so the reserve-ATA trap is provable and auditable —
   * NOT used by the engine.
   */
  naive_top_holder_pct: number;
}

const DEFAULT_MAX_ACCOUNTS = 20;
const DEFAULT_TOP_N = 10;

/**
 * Resolve a token account to its AUTHORITY (the wallet that owns the tokens).
 * Falls back to the token-account address itself if jsonParsed info is missing,
 * so the balance is still attributed to SOMETHING (never silently dropped).
 */
async function resolveAuthority(rpc: HolderRpc, tokenAccount: string): Promise<string> {
  const info = await rpc.getAccountInfo(tokenAccount);
  return info?.parsed?.info?.owner ?? tokenAccount;
}

/**
 * Classify an authority as a NON-HOLDER (must be excluded).
 *
 * NON-HOLDER when it is in the static known set OR its program-owner is NOT the
 * System Program (i.e. a PDA / program-controlled account: bonding-curve
 * reserve authority, AMM pool/LP vault authority, ...).
 *
 * CONSERVATISM: if we CANNOT resolve the authority's account (null), we do NOT
 * exclude it — hiding a real whale would UNDER-report concentration and let a
 * dangerous token slip the gate. Unknown => keep it as a holder.
 */
async function isNonHolder(
  rpc: HolderRpc,
  authority: string,
  known: ReadonlySet<string>,
): Promise<boolean> {
  if (known.has(authority)) return true;
  const info = await rpc.getAccountInfo(authority);
  if (!info) return false; // unknown -> keep (do not hide concentration)
  return info.owner !== SYSTEM_PROGRAM;
}

/**
 * Compute owner-level holder concentration for a mint. Returns null (never
 * throws) if concentration cannot be computed, so the caller leaves the fields
 * unset and liveness stays incomplete.
 */
export async function computeHolderConcentration(
  mint: string,
  rpc: HolderRpc,
  opts: HolderOpts = {},
): Promise<HolderConcentration | null> {
  const maxAccounts = opts.maxAccounts ?? DEFAULT_MAX_ACCOUNTS;
  const topN = Math.min(opts.topN ?? DEFAULT_TOP_N, DEFAULT_MAX_ACCOUNTS);
  const known = new Set<string>([...KNOWN_NON_HOLDERS, ...(opts.knownNonHolders ?? [])]);

  try {
    const largest = (await rpc.getTokenLargestAccounts(mint)).slice(0, maxAccounts);
    if (largest.length === 0) return null;

    // Total supply: explicit curve override, else on-chain getTokenSupply.
    let totalSupply = opts.totalSupply;
    if (totalSupply === undefined) {
      const supply = await rpc.getTokenSupply(mint);
      totalSupply = supply?.uiAmount;
    }
    if (totalSupply === undefined || !(totalSupply > 0)) return null;

    // Naive figure (the trap): biggest token account / supply, no exclusion.
    const naive_top_holder_pct =
      Math.max(...largest.map((a) => a.uiAmount)) / totalSupply;

    // Exclude non-holder token accounts, then aggregate the rest BY authority.
    const excluded: string[] = [];
    const byOwner = new Map<string, number>();
    for (const acct of largest) {
      const authority = await resolveAuthority(rpc, acct.address);
      if (await isNonHolder(rpc, authority, known)) {
        excluded.push(acct.address);
        continue;
      }
      byOwner.set(authority, (byOwner.get(authority) ?? 0) + acct.uiAmount);
    }

    const ownerBalances = [...byOwner.values()].sort((a, b) => b - a);
    if (ownerBalances.length === 0) return null; // no real owners -> cannot compute

    const top_holder_pct = ownerBalances[0] / totalSupply;
    const top10_holder_pct =
      ownerBalances.slice(0, topN).reduce((s, v) => s + v, 0) / totalSupply;

    return {
      top_holder_pct,
      top10_holder_pct,
      holder_count: null,
      excluded,
      sampledAccounts: largest.length,
      ownerLevel: true,
      naive_top_holder_pct,
    };
  } catch {
    // Any RPC failure -> unknown. Leave fields unset; do not fabricate.
    return null;
  }
}
