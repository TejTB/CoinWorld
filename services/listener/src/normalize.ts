import { config } from "./config.js";
import { enrichToken } from "./helius.js";
import type { MarketEvent } from "./types.js";

// Helius "enhanced transaction" webhook payloads arrive as an array of parsed
// transactions. Detecting a *pool creation* robustly across every Solana DEX
// (Raydium, Orca, Meteora, pump.fun, ...) is program-specific work; this
// normalizer handles the common token-transfer shape and leaves anything it
// can't verify as null so the engine errs on the side of caution.
//
// Returns the events worth forwarding to the engine.
export async function normalizeWebhook(payload: unknown): Promise<MarketEvent[]> {
  const txns = Array.isArray(payload) ? payload : [payload];
  const events: MarketEvent[] = [];

  for (const tx of txns) {
    const t = tx as HeliusEnhancedTx;
    const mint = pickNewMint(t);
    if (!mint) continue;

    const enrichment = await enrichToken(mint);
    events.push({
      type: "pool_created",
      token: { mint, ...enrichment },
      pool: {
        pool_address: t.signature ?? mint,
        base_mint: mint,
        quote_mint: config.wsolMint,
        // Depth/price/LP-burn require pool-account decoding per DEX; left for
        // the per-DEX adapters. Null here => risk filter will reject until known.
        liquidity_sol: 0,
        lp_burned_pct: null,
        price_sol: null,
      },
      meta: { source: "helius-webhook", signature: t.signature },
    });
  }
  return events;
}

// Heuristic: the new token is the non-SOL mint that appears in token transfers
// or token balance changes. Real adapters should key off the specific program
// instruction (e.g. Raydium initialize2) instead.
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
}
