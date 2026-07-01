import { describe, it, expect, vi, afterEach } from "vitest";
import { config } from "../config.js";
import {
  normalizeWebhook,
  __setLiveRpcForTest,
  REAL_LIQUIDITY_FLOOR,
} from "../normalize.js";
import type { EnrichRpc } from "./enrichLive.js";
import type { ParsedAccount } from "./holderEnrichment.js";

const PUMP_BONDING_CURVE = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const MINT = "JBhYL7gKFzsBj2mLyDNpH86xKPFtUpfQmXi7jHhupump";

// Build a synthetic CURRENT pump curve (115 bytes) with a chosen real-SOL depth.
function curveAccount(realSol: number) {
  const buf = Buffer.alloc(115);
  buf.writeBigUInt64LE(1_000_000_000_000n, 8); // virtualTokenReserves
  buf.writeBigUInt64LE(30_000_000_000n, 16); // virtualQuoteReserves
  buf.writeBigUInt64LE(500_000_000_000n, 24); // realTokenReserves
  buf.writeBigUInt64LE(BigInt(Math.round(realSol * 1e9)), 32); // realQuoteReserves
  buf.writeBigUInt64LE(1_000_000_000_000_000n, 40); // token_total_supply
  buf.writeUInt8(0, 48); // complete = false
  // quote_mint @83 left as 32 zero bytes => native SOL quote.
  return { pubkey: "aBa1mXjQ5ToPPRUF5SSM1WFeXGfFNPH4DrBUig5jWWw", owner: PUMP_PROGRAM, data: buf.toString("base64") };
}

function txWith(realSol: number) {
  return {
    signature: "sig-wiring",
    tokenTransfers: [{ mint: MINT }],
    instructions: [{ programId: PUMP_BONDING_CURVE, accounts: [] }],
    poolAccount: curveAccount(realSol),
  };
}

// Minimal EnrichRpc: holder concentration computes (curve reserve excluded);
// cluster owners unresolved => low confidence.
function mockRpc(): EnrichRpc {
  const authorityOf: Record<string, string> = { CURVE_ATA: "CURVE_PDA", W1: "walletA" };
  const programOwnerOf: Record<string, string> = {
    CURVE_ATA: TOKEN_PROGRAM,
    W1: TOKEN_PROGRAM,
    CURVE_PDA: PUMP_PROGRAM,
    walletA: "11111111111111111111111111111111",
  };
  return {
    getTokenLargestAccounts: vi.fn(async () => [
      { address: "CURVE_ATA", uiAmount: 850_000_000 },
      { address: "W1", uiAmount: 20_000_000 },
    ]),
    getAccountInfo: vi.fn(async (a: string): Promise<ParsedAccount | null> => {
      const owner = programOwnerOf[a];
      if (!owner) return null;
      const auth = authorityOf[a];
      return { owner, parsed: auth ? { info: { owner: auth } } : null };
    }),
    getTokenSupply: vi.fn(async () => ({ uiAmount: 1_000_000_000 })),
    getMultipleAccounts: vi.fn(async (addrs: string[]) => addrs.map(() => null)),
    getSignaturesForAddress: vi.fn(async () => []),
    getTransaction: vi.fn(async () => null),
  };
}

afterEach(() => {
  config.liveEnrich = false;
  __setLiveRpcForTest(null);
  vi.restoreAllMocks();
});

describe("normalize live-enrichment wiring", () => {
  it("does NOT enrich when liveEnrich is off (default path unchanged, no rpc)", async () => {
    const rpc = mockRpc();
    __setLiveRpcForTest(rpc);
    config.liveEnrich = false;
    const events = await normalizeWebhook([txWith(10)]);
    expect(events[0].token.top_holder_pct).toBeUndefined();
    expect(rpc.getTokenLargestAccounts).not.toHaveBeenCalled();
  });

  it("does NOT enrich when liveEnrich is on but liquidity is BELOW the floor", async () => {
    const rpc = mockRpc();
    __setLiveRpcForTest(rpc);
    config.liveEnrich = true;
    const belowFloor = REAL_LIQUIDITY_FLOOR - 1; // 4 SOL
    const events = await normalizeWebhook([txWith(belowFloor)]);
    expect(events[0].pool?.liquidity_sol).toBeCloseTo(belowFloor, 6);
    expect(events[0].token.top_holder_pct).toBeUndefined();
    expect(rpc.getTokenLargestAccounts).not.toHaveBeenCalled();
  });

  it("enriches when liveEnrich is on AND liquidity crosses the floor, merging fields", async () => {
    const rpc = mockRpc();
    __setLiveRpcForTest(rpc);
    config.liveEnrich = true;
    const events = await normalizeWebhook([txWith(10)]); // 10 SOL >= 5.0 floor
    const ev = events[0];
    // holder concentration merged (curve reserve excluded): 20M/1000M.
    expect(ev.token.top_holder_pct).toBeCloseTo(0.02, 6);
    expect(ev.token.holder_count).toBeNull();
    // holder received_at stamped alongside the existing pool-field stamps.
    const recv = ev.meta?.received_at as Record<string, number>;
    expect(recv.top_holder_pct).toBeGreaterThan(0);
    expect(recv.liquidity_sol).toBeGreaterThan(0); // pool stamps preserved
    // cluster passed through but low confidence => same_source not stamped.
    expect(ev.meta?.cluster).toBeDefined();
    expect(recv.same_source_cluster_pct).toBeUndefined();
  });
});
