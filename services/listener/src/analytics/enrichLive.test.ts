import { describe, it, expect, vi } from "vitest";
import { enrichLive, MIN_CLUSTER_CONFIDENCE } from "./enrichLive.js";
import type { HolderRpc, ParsedAccount } from "./holderEnrichment.js";
import type { SolanaRpc } from "./collectClusterReport.js";

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

type FullRpc = HolderRpc & SolanaRpc;

// A combined mock supporting BOTH holder enrichment and the cluster walk.
// `clusterResolves` toggles whether the cluster walk can resolve owners:
//   true  -> planted bundle, high confidence (>= MIN_CLUSTER_CONFIDENCE)
//   false -> owners unresolved, confidence 0 (< MIN_CLUSTER_CONFIDENCE)
function makeRpc(clusterResolves: boolean): FullRpc {
  const authorityOf: Record<string, string> = {
    CURVE_ATA: "CURVE_PDA",
    W1: "walletA",
    W2: "walletB",
  };
  const programOwnerOf: Record<string, string> = {
    CURVE_ATA: TOKEN_PROGRAM,
    W1: TOKEN_PROGRAM,
    W2: TOKEN_PROGRAM,
    CURVE_PDA: PUMP_PROGRAM,
    walletA: SYSTEM_PROGRAM,
    walletB: SYSTEM_PROGRAM,
  };

  const getTokenLargestAccounts = vi.fn(async (_mint: string) => [
    { address: "CURVE_ATA", uiAmount: 850_000_000 },
    { address: "W1", uiAmount: 20_000_000 },
    { address: "W2", uiAmount: 10_000_000 },
  ]);

  const getAccountInfo = vi.fn(async (address: string): Promise<ParsedAccount | null> => {
    const owner = programOwnerOf[address];
    if (!owner) return null;
    const authority = authorityOf[address];
    return { owner, parsed: authority ? { info: { owner: authority } } : null };
  });

  const getTokenSupply = vi.fn(async (_mint: string) => ({ uiAmount: 1_000_000_000 }));

  // Cluster walk surface. When clusterResolves is false, owners are unresolved
  // (null) so the graph is empty -> confidence 0.
  const getMultipleAccounts = vi.fn(async (addrs: string[]) =>
    addrs.map((a) => (clusterResolves ? { owner: `own_${a}` } : null)),
  );
  const getSignaturesForAddress = vi.fn(async (address: string, _limit: number) => {
    // Every owner is fresh (1 sig) and traces to a shared BUNDLER.
    return [{ signature: `${address}#0` }];
  });
  const getTransaction = vi.fn(async (signature: string) => {
    const addr = signature.split("#")[0];
    // Everything funded by one shared BUNDLER seed => strong cluster.
    return {
      accountKeys: ["BUNDLER", addr],
      preBalances: [100, 0],
      postBalances: [50, 50],
    };
  });

  return {
    getTokenLargestAccounts,
    getAccountInfo,
    getTokenSupply,
    getMultipleAccounts,
    getSignaturesForAddress,
    getTransaction,
  };
}

describe("enrichLive — default OFF", () => {
  it("makes ZERO rpc calls and returns empty fragments when live !== true", async () => {
    const rpc = makeRpc(true);
    const frag = await enrichLive("MINT", rpc, { live: false });
    expect(frag.token).toEqual({});
    expect(frag.meta).toEqual({});
    expect(rpc.getTokenLargestAccounts).not.toHaveBeenCalled();
    expect(rpc.getMultipleAccounts).not.toHaveBeenCalled();
  });
});

describe("enrichLive — holder fields per the frozen contract", () => {
  it("sets top_holder_pct (real owner, curve excluded) + received_at.top_holder_pct, holder_count null", async () => {
    const rpc = makeRpc(false);
    const now = 1_700_000_000_000;
    const frag = await enrichLive("MINT", rpc, { live: true, now: () => now });

    expect(frag.token.top_holder_pct).toBeCloseTo(0.02, 6); // 20M/1000M, curve excluded
    expect(frag.token.top10_holder_pct).toBeCloseTo(0.03, 6); // (20M+10M)/1000M
    expect(frag.token.holder_count).toBeNull();
    expect(frag.meta.received_at?.top_holder_pct).toBe(now);
  });
});

describe("enrichLive — cluster confidence gating (MIN_CLUSTER_CONFIDENCE = 0.4)", () => {
  it("below the gate: passes cluster through but leaves same_source_cluster_pct received_at UNSET", async () => {
    const rpc = makeRpc(false); // owners unresolved -> confidence 0
    const frag = await enrichLive("MINT", rpc, { live: true });

    expect(frag.meta.cluster).toBeDefined();
    expect(frag.meta.cluster!.confidence).toBeLessThan(MIN_CLUSTER_CONFIDENCE);
    // NOT trusted: no timestamp stamped for the cluster metric.
    expect(frag.meta.received_at?.same_source_cluster_pct).toBeUndefined();
  });

  it("at/above the gate: stamps received_at.same_source_cluster_pct", async () => {
    const rpc = makeRpc(true); // planted bundle -> high confidence
    const now = 1_700_000_000_001;
    const frag = await enrichLive("MINT", rpc, {
      live: true,
      now: () => now,
      cluster: { window: { repeatBuyers: 0, totalBuyers: 3 } },
    });

    expect(frag.meta.cluster!.confidence).toBeGreaterThanOrEqual(MIN_CLUSTER_CONFIDENCE);
    expect(frag.meta.received_at?.same_source_cluster_pct).toBe(now);
    expect(frag.meta.cluster!.same_source_cluster_pct).toBeGreaterThan(0);
  });
});

describe("enrichLive — holder enrichment failure leaves fields unset", () => {
  it("no token fields / no received_at.top_holder_pct when concentration cannot be computed", async () => {
    const rpc = makeRpc(false);
    (rpc.getTokenLargestAccounts as any).mockRejectedValueOnce(new Error("rpc boom"));
    const frag = await enrichLive("MINT", rpc, { live: true });

    expect(frag.token.top_holder_pct).toBeUndefined();
    expect(frag.meta.received_at?.top_holder_pct).toBeUndefined();
  });
});
