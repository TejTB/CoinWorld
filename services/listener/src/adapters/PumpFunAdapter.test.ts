import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { PumpFunAdapter } from "./PumpFunAdapter.js";
import type { AccountData } from "./PoolAdapter.js";

const WSOL = "So11111111111111111111111111111111111111112";

function loadFixture(name: string): {
  pubkey: string;
  owner_program: string;
  data_base64: string;
} {
  const url = new URL(
    `../../../../engine/tests/fixtures/${name}`,
    import.meta.url,
  );
  return JSON.parse(readFileSync(url, "utf8"));
}

function toAcc(name: string): AccountData {
  const f = loadFixture(name);
  return { pubkey: f.pubkey, owner: f.owner_program, data: f.data_base64 };
}

describe("PumpFunAdapter", () => {
  const adapter = new PumpFunAdapter();

  it("decodes the CURRENT pre-migration bonding curve", () => {
    const out = adapter.decode(toAcc("pumpfun_bonding_curve_premigration.json"));
    // complete === false
    expect(out.lp_locked).toBe(true); // program-custodied curve liquidity
    expect(out.price_sol).toBeCloseTo(2.7958995631360026e-8, 18);
    expect(out.price_sol).toBeDefined();
    expect(Math.abs((out.price_sol as number) - 2.7958995631360026e-8)).toBeLessThan(1e-12);
    expect(Math.abs((out.liquidity_sol as number) - 1.157e-6)).toBeLessThan(1e-9);
    // SOL-quoted curve => quote_mint normalized to WSOL
    expect(out.quote_mint).toBe(WSOL);
    expect(out.lp_burned_pct).toBeUndefined();
  });

  it("derives liquidity_sol from REAL reserves, never virtual (fresh-curve guard)", () => {
    // The fresh captured curve has ~30 SOL of VIRTUAL quote but only 1157
    // lamports (~1.157e-6 SOL) of REAL quote. A correct decode reports the real
    // depth; mistaking virtual for real would make a brand-new rug look ~30-SOL
    // deep. This pins the distinction so that bug cannot regress in.
    const fixture = loadFixture("pumpfun_bonding_curve_premigration.json") as {
      pubkey: string;
      owner_program: string;
      data_base64: string;
      decoded: {
        virtual_quote_reserves: number;
        real_quote_reserves: number;
        virtual_token_reserves: number;
      };
    };
    const VIRTUAL_SOL = fixture.decoded.virtual_quote_reserves / 1e9; // ~30.0
    const REAL_SOL = fixture.decoded.real_quote_reserves / 1e9; // ~1.157e-6
    expect(VIRTUAL_SOL).toBeGreaterThan(29); // sanity: the trap value
    expect(REAL_SOL).toBeLessThan(1e-3); // sanity: the truthful value

    const out = adapter.decode(toAcc("pumpfun_bonding_curve_premigration.json"));

    // liquidity_sol tracks REAL reserves...
    expect(Math.abs((out.liquidity_sol as number) - REAL_SOL)).toBeLessThan(1e-9);
    // ...and is emphatically NOT the ~30 SOL virtual figure.
    expect(Math.abs((out.liquidity_sol as number) - VIRTUAL_SOL)).toBeGreaterThan(29);
    expect(out.liquidity_sol as number).toBeLessThan(1e-3);

    // Price, by contrast, is legitimately the virtual-reserve curve spot price.
    const expectedVirtualPrice =
      fixture.decoded.virtual_quote_reserves / 1e9 /
      (fixture.decoded.virtual_token_reserves / 1e6);
    expect(out.price_sol as number).toBeCloseTo(expectedVirtualPrice, 18);
  });

  it("decodes the LEGACY 49-byte bonding curve without crashing", () => {
    const out = adapter.decode(toAcc("pumpfun_bonding_curve_legacy_layout.json"));
    // complete === true => migrated => lp_locked omitted
    expect(out.lp_locked).toBeUndefined();
    // reserves all zero => divide-by-zero guarded => price_sol omitted
    expect(out.price_sol).toBeUndefined();
    // real SOL reserves 0 => liquidity 0
    expect(out.liquidity_sol).toBe(0);
  });

  it("decodes the PumpSwap (post-migration) pool: mints only, no depth", () => {
    const out = adapter.decode(toAcc("pumpfun_pumpswap_pool_postmigration.json"));
    expect(out.base_mint).toBe(WSOL);
    expect(out.quote_mint).toBe("9kbyGZegjWaAyyrBJrwiEzDDjDtcbsNdHYVBFzuyYF6Z");
    // depth requires SPL vault balances (2nd RPC) => omitted
    expect(out.liquidity_sol).toBeUndefined();
    expect(out.price_sol).toBeUndefined();
    // LP not burned (lp_supply > 0) => omitted
    expect(out.lp_burned_pct).toBeUndefined();
  });

  it("never throws on a too-short / partial buffer", () => {
    const acc: AccountData = {
      pubkey: "x",
      owner: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
      data: Buffer.from([1, 2, 3, 4]).toString("base64"),
    };
    expect(() => adapter.decode(acc)).not.toThrow();
    expect(adapter.decode(acc)).toEqual({});
  });

  it("exposes its program ids", () => {
    expect(adapter.programIds).toContain(
      "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
    );
    expect(adapter.programIds).toContain(
      "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
    );
  });
});
