import type { PoolInfo } from "../types.js";
import {
  type AccountData,
  type PoolAdapter,
  readPubkey,
} from "./PoolAdapter.js";

const RAYDIUM_AMM_V4 = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";

// Raydium Liquidity Pool V4 (AMM v4). Decodes the structural fields of
// LIQUIDITY_STATE_LAYOUT_V4 (752 bytes, no header). Depth and price require
// the SPL vault token-account balances (a second RPC), which is out of scope
// this sprint -> liquidity_sol/price_sol are OMITTED. This adapter exists to
// prove the PoolAdapter protocol generalizes beyond pump.fun.
export class RaydiumAdapter implements PoolAdapter {
  readonly name = "raydium";
  readonly programIds = [RAYDIUM_AMM_V4];

  decode(acc: AccountData): Partial<PoolInfo> {
    let buf: Buffer;
    try {
      buf = Buffer.from(acc.data, "base64");
    } catch {
      return {};
    }
    if (buf.length !== 752) return {};

    const baseMint = readPubkey(buf, 400);
    const quoteMint = readPubkey(buf, 432);

    return {
      pool_address: acc.pubkey,
      base_mint: baseMint,
      quote_mint: quoteMint,
      // liquidity_sol / price_sol intentionally omitted (need vault balances).
    };
  }
}
