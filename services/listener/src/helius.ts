import { config } from "./config.js";
import type { TokenInfo } from "./types.js";

// Enrichment via Helius DAS (Digital Asset Standard) `getAsset`. This fills in
// the authority/metadata fields the risk filter needs. Without an API key it
// no-ops and the engine treats the unknowns as risky (the safe default).
export async function enrichToken(mint: string): Promise<Partial<TokenInfo>> {
  if (!config.heliusApiKey) return {};
  try {
    const res = await fetch(config.heliusRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "coinworld-enrich",
        method: "getAsset",
        params: { id: mint },
      }),
    });
    if (!res.ok) return {};
    const json = (await res.json()) as { result?: HeliusAsset };
    const a = json.result;
    if (!a) return {};
    return {
      symbol: a.content?.metadata?.symbol ?? null,
      name: a.content?.metadata?.name ?? null,
      // DAS exposes mutability and authorities for the asset.
      metadata_mutable: a.mutable ?? null,
      mint_authority: a.token_info?.mint_authority ?? null,
      freeze_authority: a.token_info?.freeze_authority ?? null,
      decimals: a.token_info?.decimals ?? 9,
    };
  } catch (err) {
    console.error(`[helius] enrichToken(${mint}) failed:`, (err as Error).message);
    return {};
  }
}

interface HeliusAsset {
  mutable?: boolean;
  content?: { metadata?: { symbol?: string; name?: string } };
  token_info?: {
    decimals?: number;
    mint_authority?: string | null;
    freeze_authority?: string | null;
  };
}
