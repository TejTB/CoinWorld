import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { normalizeWebhook } from "../normalize.js";

const PUMP_BONDING_CURVE = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

function premigrationAccount() {
  const url = new URL(
    "../../../../engine/tests/fixtures/pumpfun_bonding_curve_premigration.json",
    import.meta.url,
  );
  const f = JSON.parse(readFileSync(url, "utf8"));
  return { pubkey: f.pubkey, owner: f.owner_program, data: f.data_base64 };
}

describe("normalize program-id routing", () => {
  it("routes a tx whose instruction programId is the pump bonding-curve id to PumpFunAdapter", async () => {
    const tx = {
      signature: "sig-routing-1",
      tokenTransfers: [{ mint: "JBhYL7gKFzsBj2mLyDNpH86xKPFtUpfQmXi7jHhupump" }],
      instructions: [{ programId: PUMP_BONDING_CURVE, accounts: [] }],
    };
    const events = await normalizeWebhook([tx]);
    expect(events).toHaveLength(1);
    expect(events[0].meta?.adapter).toBe("pumpfun");
  });

  it("merges decoded pool fields and stamps per-field received_at when account data is present", async () => {
    const tx = {
      signature: "sig-routing-2",
      tokenTransfers: [{ mint: "JBhYL7gKFzsBj2mLyDNpH86xKPFtUpfQmXi7jHhupump" }],
      instructions: [{ programId: PUMP_BONDING_CURVE, accounts: [] }],
      poolAccount: premigrationAccount(),
    };
    const before = Date.now();
    const events = await normalizeWebhook([tx]);
    const ev = events[0];
    expect(ev.meta?.adapter).toBe("pumpfun");
    expect(ev.meta?.lp_status).toBe("program_custodied");
    // real, non-null decoded depth
    expect(ev.pool?.liquidity_sol).toBeCloseTo(1.157e-6, 12);
    expect(ev.pool?.price_sol).toBeCloseTo(2.7958995631360026e-8, 18);
    expect(ev.pool?.lp_locked).toBe(true);
    // per-field received_at stamps, only for filled fields
    const recv = ev.meta?.received_at as Record<string, number> | undefined;
    expect(recv).toBeDefined();
    expect(recv!.liquidity_sol).toBeGreaterThanOrEqual(before);
    expect(recv!.price_sol).toBeGreaterThanOrEqual(before);
    expect(recv!.lp_locked).toBeGreaterThanOrEqual(before);
    // omitted field must NOT be stamped
    expect("lp_burned_pct" in recv!).toBe(false);
    // single now per event => all stamps equal
    expect(recv!.liquidity_sol).toBe(recv!.price_sol);
  });

  it("falls back to the legacy webhook shape when no adapter program id is present", async () => {
    const tx = {
      signature: "sig-no-adapter",
      tokenTransfers: [{ mint: "SomeRandomMint1111111111111111111111111111" }],
    };
    const events = await normalizeWebhook([tx]);
    expect(events).toHaveLength(1);
    expect(events[0].meta?.adapter).toBeUndefined();
  });
});
