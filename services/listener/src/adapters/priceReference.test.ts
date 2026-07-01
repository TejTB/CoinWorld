import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { PumpFunAdapter } from "./PumpFunAdapter.js";
import type { AccountData } from "./PoolAdapter.js";

// ACCEPTANCE TEST A — external price oracle (non-circular).
//
// The other adapter tests compare decode output to a value the recon decode
// itself computed (fixture-embedded `_derived_price_sol_per_token`), which only
// proves the decode is self-consistent. This test instead compares the adapter's
// decoded price against an INDEPENDENT external reference — Dexscreener's
// `priceNative`, computed by Dexscreener's own indexer from on-chain state and
// captured alongside the raw account at a known slot. The expected price is NOT
// produced by the adapter under test, so a wrong offset/scale in our formula
// would fail here even though the self-consistent tests pass.
//
// Tolerance: 5%. The capture has a sub-slot skew between the RPC account snapshot
// and Dexscreener's indexed price (recorded ratio ~1.02); 5% absorbs that without
// hiding a real formula error (which would be off by orders of magnitude or a
// fixed decimal factor, not ~2%).

const REF = JSON.parse(
  readFileSync(
    new URL(
      "../../../../engine/tests/fixtures/pumpfun_price_reference.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

describe("PumpFunAdapter price vs external Dexscreener reference", () => {
  it("decodes a live bonding-curve price within 5% of Dexscreener's independent price", () => {
    // Provenance the fixture must carry for this acceptance test to count.
    expect(REF.fixture_status).toBe(
      "REAL_CAPTURE_WITH_EXTERNAL_PRICE_REFERENCE",
    );
    expect(REF.external_reference.source).toBe("dexscreener");
    expect(typeof REF.slot).toBe("number");
    expect(REF.external_reference.pair_address).toBeTruthy();

    const acc: AccountData = {
      pubkey: REF.pubkey,
      owner: REF.owner_program,
      data: REF.data_base64,
    };
    const out = new PumpFunAdapter().decode(acc);

    const decoded = out.price_sol as number;
    const external = REF.external_reference.price_native_sol as number;
    expect(decoded).toBeDefined();
    expect(external).toBeGreaterThan(0);

    const relErr = Math.abs(decoded - external) / external;
    // Decoded price must track the EXTERNAL reference, not a value we computed.
    expect(relErr).toBeLessThan(0.05);
  });
});
