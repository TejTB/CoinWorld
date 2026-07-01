import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { RaydiumAdapter } from "./RaydiumAdapter.js";
import type { AccountData } from "./PoolAdapter.js";

function loadRaydium(): AccountData & {
  decoded: { baseMint: string; quoteMint: string };
} {
  const url = new URL(
    "../../../../engine/tests/fixtures/raydium_amm_v4_pool.json",
    import.meta.url,
  );
  const f = JSON.parse(readFileSync(url, "utf8"));
  return {
    pubkey: f.pubkey,
    owner: f.owner_program,
    data: f.data_base64,
    decoded: f.decoded,
  };
}

describe("RaydiumAdapter", () => {
  const adapter = new RaydiumAdapter();

  it("decodes mints from LIQUIDITY_STATE_LAYOUT_V4 (752 bytes)", () => {
    const acc = loadRaydium();
    const out = adapter.decode(acc);
    expect(out.base_mint).toBe(acc.decoded.baseMint);
    expect(out.base_mint).toBe("So11111111111111111111111111111111111111112");
    expect(out.quote_mint).toBe(acc.decoded.quoteMint);
    expect(out.quote_mint).toBe("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    // depth/price need vault balances (2nd RPC) => omitted this sprint
    expect(out.liquidity_sol).toBeUndefined();
    expect(out.price_sol).toBeUndefined();
  });

  it("ignores accounts that are not 752 bytes (null-safe)", () => {
    const acc: AccountData = {
      pubkey: "x",
      owner: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
      data: Buffer.from([0, 0, 0]).toString("base64"),
    };
    expect(() => adapter.decode(acc)).not.toThrow();
    expect(adapter.decode(acc)).toEqual({});
  });

  it("exposes its program id", () => {
    expect(adapter.programIds).toContain(
      "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
    );
  });
});
