import type { PoolInfo } from "../types.js";
import {
  type AccountData,
  type PoolAdapter,
  readPubkey,
  SYSTEM_PROGRAM,
  WSOL_MINT,
} from "./PoolAdapter.js";

const BONDING_CURVE_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMPSWAP_AMM_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";

// Token decimals on a pump.fun bonding curve are fixed at 6; the SOL/quote
// side is native SOL with 9 decimals.
const TOKEN_DECIMALS_DIV = 1e6;
const SOL_DECIMALS_DIV = 1e9;

// pump.fun decoder. Handles three on-chain shapes, dispatched by account
// length (and owner program for the AMM pool):
//   - 49 bytes  -> legacy bonding curve (6-field struct, no creator/quote_mint)
//   - >=115     -> current bonding curve (creator-fee era)
//   - 301 bytes -> PumpSwap (pump AMM) pool, post-migration
export class PumpFunAdapter implements PoolAdapter {
  readonly name = "pumpfun";
  readonly programIds = [BONDING_CURVE_PROGRAM, PUMPSWAP_AMM_PROGRAM];

  decode(acc: AccountData): Partial<PoolInfo> {
    let buf: Buffer;
    try {
      buf = Buffer.from(acc.data, "base64");
    } catch {
      return {};
    }

    if (acc.owner === PUMPSWAP_AMM_PROGRAM || buf.length === 301) {
      return this.decodePumpSwapPool(acc, buf);
    }
    if (buf.length === 49) {
      return this.decodeLegacyCurve(acc, buf);
    }
    if (buf.length >= 115) {
      return this.decodeCurrentCurve(acc, buf);
    }
    return {};
  }

  // Current (post-creator-fee) bonding curve, >= 115 bytes.
  private decodeCurrentCurve(acc: AccountData, buf: Buffer): Partial<PoolInfo> {
    if (buf.length < 115) return {};

    const virtualTokenReserves = buf.readBigUInt64LE(8);
    const virtualQuoteReserves = buf.readBigUInt64LE(16);
    const realQuoteReserves = buf.readBigUInt64LE(32);
    const complete = buf.readUInt8(48) !== 0;
    const quoteMint = readPubkey(buf, 83);

    const solQuoted = quoteMint === WSOL_MINT || quoteMint === SYSTEM_PROGRAM;

    const out: Partial<PoolInfo> = {
      pool_address: acc.pubkey,
      quote_mint: solQuoted ? WSOL_MINT : quoteMint,
    };

    // Honest tradable depth = REAL SOL deposited (never the virtual amount).
    out.liquidity_sol = Number(realQuoteReserves) / SOL_DECIMALS_DIV;

    // Guard divide-by-zero: a curve with no virtual token reserves has no
    // meaningful price -> omit rather than emit Infinity/NaN.
    if (virtualTokenReserves > 0n) {
      const price =
        Number(virtualQuoteReserves) /
        SOL_DECIMALS_DIV /
        (Number(virtualTokenReserves) / TOKEN_DECIMALS_DIV);
      out.price_sol = price;
    }

    if (!complete) {
      // Pre-migration: no LP token exists; liquidity is program-custodied and
      // cannot be rugged by the dev. Express as locked; burn % is N/A (omit).
      out.lp_locked = true;
    }
    // complete === true: liquidity migrated to PumpSwap; lp_locked omitted
    // (decode the PumpSwap pool for the real LP status).

    return out;
  }

  // Legacy 49-byte bonding curve: 8 disc + 5*u64 + 1 bool, no creator/quote.
  private decodeLegacyCurve(acc: AccountData, buf: Buffer): Partial<PoolInfo> {
    if (buf.length < 49) return {};

    const virtualTokenReserves = buf.readBigUInt64LE(8);
    const realSolReserves = buf.readBigUInt64LE(32);
    const complete = buf.readUInt8(48) !== 0;

    const out: Partial<PoolInfo> = {
      pool_address: acc.pubkey,
      quote_mint: WSOL_MINT, // legacy curves are always SOL-quoted
      liquidity_sol: Number(realSolReserves) / SOL_DECIMALS_DIV,
    };

    if (virtualTokenReserves > 0n) {
      const virtualSolReserves = buf.readBigUInt64LE(16);
      out.price_sol =
        Number(virtualSolReserves) /
        SOL_DECIMALS_DIV /
        (Number(virtualTokenReserves) / TOKEN_DECIMALS_DIV);
    }

    if (!complete) out.lp_locked = true;

    return out;
  }

  // PumpSwap (pump AMM) Pool account, 301 bytes (245-byte struct + padding).
  // Structural only: mints + LP supply. Real depth/price need the SPL vault
  // balances via a second RPC (out of scope) -> omit liquidity/price.
  private decodePumpSwapPool(
    acc: AccountData,
    buf: Buffer,
  ): Partial<PoolInfo> {
    // lp_supply lives at offset 203 (+8). Anything shorter is unusable.
    if (buf.length < 211) return {};

    const baseMint = readPubkey(buf, 43);
    const quoteMint = readPubkey(buf, 75);
    const lpSupply = buf.readBigUInt64LE(203);

    const out: Partial<PoolInfo> = {
      pool_address: acc.pubkey,
      base_mint: baseMint,
      quote_mint: quoteMint,
    };

    // Only a fully-burned LP supply is a determinable burn signal here.
    if (lpSupply === 0n) out.lp_burned_pct = 100;

    return out;
  }
}
