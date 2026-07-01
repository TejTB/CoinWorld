import { describe, it, expect, vi } from "vitest";
import {
  computeHolderConcentration,
  KNOWN_NON_HOLDERS,
  INCINERATOR,
  type HolderRpc,
  type ParsedAccount,
} from "./holderEnrichment.js";

// === Program ids used to classify an authority as REAL WALLET vs NON-HOLDER ===
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
// pump.fun bonding-curve program — a PDA owned by this is program-controlled.
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

// Build a fully-mocked HolderRpc modelling the premigration curve topology.
//
// THE TRAP (load-bearing): the bonding-curve reserve ATA shows up as the #1
// "holder" with ~85% of supply. Taken naively, EVERY mid-curve pump.fun token
// looks maximally concentrated (>> the engine's 0.20 gate) and the whole cohort
// would be falsely rejected. The reserve ATA's AUTHORITY is a PDA owned by the
// pump program (NOT the System Program) => it is a NON-HOLDER and must be
// excluded before computing concentration.
function makeCurveRpc(overrides?: Partial<{ throwLargest: boolean }>): HolderRpc {
  // token account -> authority (parsed.info.owner)
  const authorityOf: Record<string, string> = {
    CURVE_ATA: "CURVE_PDA", // reserve ATA -> program PDA (non-holder)
    W1: "walletA",
    W2: "walletB",
    W3: "walletC",
  };
  // account -> program that owns it (getAccountInfo(..).owner)
  const programOwnerOf: Record<string, string> = {
    CURVE_ATA: TOKEN_PROGRAM,
    W1: TOKEN_PROGRAM,
    W2: TOKEN_PROGRAM,
    W3: TOKEN_PROGRAM,
    CURVE_PDA: PUMP_PROGRAM, // <- NON-HOLDER: program-owner != System Program
    walletA: SYSTEM_PROGRAM, // <- real wallet
    walletB: SYSTEM_PROGRAM,
    walletC: SYSTEM_PROGRAM,
  };

  const getTokenLargestAccounts = vi.fn(async (_mint: string) => {
    if (overrides?.throwLargest) throw new Error("rpc boom");
    return [
      { address: "CURVE_ATA", uiAmount: 850_000_000 },
      { address: "W1", uiAmount: 20_000_000 },
      { address: "W2", uiAmount: 15_000_000 },
      { address: "W3", uiAmount: 10_000_000 },
    ];
  });

  const getAccountInfo = vi.fn(async (address: string): Promise<ParsedAccount | null> => {
    const owner = programOwnerOf[address];
    if (!owner) return null;
    const authority = authorityOf[address];
    return {
      owner,
      parsed: authority ? { info: { owner: authority } } : null,
    };
  });

  const getTokenSupply = vi.fn(async (_mint: string) => ({ uiAmount: 1_000_000_000 }));

  return { getTokenLargestAccounts, getAccountInfo, getTokenSupply };
}

describe("computeHolderConcentration — Acceptance Test C (the reserve-ATA trap)", () => {
  it("NAIVE (no exclusion) top holder is the curve reserve ATA = 0.85, which would hard-fail the 0.20 gate", async () => {
    const rpc = makeCurveRpc();
    const result = await computeHolderConcentration("MINT", rpc, {});
    expect(result).not.toBeNull();
    // The naive figure is surfaced so the trap is provable: 850M/1000M.
    expect(result!.naive_top_holder_pct).toBeCloseTo(0.85, 6);
    // 0.85 >> 0.20: naively every mid-curve token is rejected as max-concentrated.
    expect(result!.naive_top_holder_pct).toBeGreaterThan(0.2);
  });

  it("WITH exclusion, the curve ATA is dropped and top_holder_pct = 0.02 (the largest REAL owner)", async () => {
    const rpc = makeCurveRpc();
    const result = await computeHolderConcentration("MINT", rpc, {});
    expect(result).not.toBeNull();
    // 20M/1000M — the biggest system-owned wallet, curve reserve removed.
    expect(result!.top_holder_pct).toBeCloseTo(0.02, 6);
    // top-N owner-bounded: (20M+15M+10M)/1000M.
    expect(result!.top10_holder_pct).toBeCloseTo(0.045, 6);
    // The curve reserve token account is explicitly excluded.
    expect(result!.excluded).toContain("CURVE_ATA");
    expect(result!.holder_count).toBeNull();
    expect(result!.ownerLevel).toBe(true);
    // 0.02 < 0.20: the honest figure clears the concentration gate.
    expect(result!.top_holder_pct).toBeLessThan(0.2);
  });

  it("aggregates BY authority so one owner holding two token accounts counts once", async () => {
    const rpc = makeCurveRpc();
    // walletA owns both W1 (20M) and an extra account W1b (5M).
    (rpc.getTokenLargestAccounts as any).mockResolvedValueOnce([
      { address: "W1", uiAmount: 20_000_000 },
      { address: "W1b", uiAmount: 5_000_000 },
      { address: "W2", uiAmount: 15_000_000 },
    ]);
    (rpc.getAccountInfo as any).mockImplementation(async (address: string) => {
      const map: Record<string, ParsedAccount | null> = {
        W1: { owner: TOKEN_PROGRAM, parsed: { info: { owner: "walletA" } } },
        W1b: { owner: TOKEN_PROGRAM, parsed: { info: { owner: "walletA" } } },
        W2: { owner: TOKEN_PROGRAM, parsed: { info: { owner: "walletB" } } },
        walletA: { owner: SYSTEM_PROGRAM, parsed: null },
        walletB: { owner: SYSTEM_PROGRAM, parsed: null },
      };
      return map[address] ?? null;
    });
    const result = await computeHolderConcentration("MINT", rpc, {});
    // walletA = 20M + 5M = 25M -> 0.025, greater than walletB's 15M -> 0.015.
    expect(result!.top_holder_pct).toBeCloseTo(0.025, 6);
  });

  it("KNOWN_NON_HOLDERS (incinerator, wSOL mint) are excluded even if System-owned", () => {
    expect(KNOWN_NON_HOLDERS.has(INCINERATOR)).toBe(true);
    expect(KNOWN_NON_HOLDERS.has("So11111111111111111111111111111111111111112")).toBe(true);
  });

  it("returns null on rpc failure (fields left UNSET -> liveness stays incomplete, correctly)", async () => {
    const rpc = makeCurveRpc({ throwLargest: true });
    const result = await computeHolderConcentration("MINT", rpc, {});
    expect(result).toBeNull();
  });

  it("uses a provided curve totalSupply override instead of getTokenSupply", async () => {
    const rpc = makeCurveRpc();
    const result = await computeHolderConcentration("MINT", rpc, {
      totalSupply: 2_000_000_000,
    });
    // 20M / 2000M = 0.01 with the override.
    expect(result!.top_holder_pct).toBeCloseTo(0.01, 6);
    expect(rpc.getTokenSupply).not.toHaveBeenCalled();
  });
});
