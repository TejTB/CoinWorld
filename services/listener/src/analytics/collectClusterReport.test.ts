import { describe, it, expect, vi } from "vitest";
import { collectClusterReport, type SolanaRpc } from "./collectClusterReport.js";

// Build a fully-mocked SolanaRpc from a tiny topology description.
//
// `fundedBy` maps an address -> the wallet that first sent it SOL (one hop).
// `sigCounts` maps an address -> how many prior signatures it has (history).
// getTransaction encodes the recipient address in the signature ("addr#idx")
// so the mock can synthesize a funding transaction on demand.
function makeRpc(opts: {
  largest: { address: string; uiAmount: number }[];
  owners: Record<string, string | null>; // tokenAccount -> owner (null = unresolved)
  fundedBy: Record<string, string>;
  sigCounts?: Record<string, number>;
}) {
  const sigCount = (addr: string) => opts.sigCounts?.[addr] ?? (addr in opts.fundedBy ? 1 : 0);

  const getTokenLargestAccounts = vi.fn(async (_mint: string) => opts.largest);

  const getMultipleAccounts = vi.fn(async (addresses: string[]) =>
    addresses.map((a) => {
      const owner = opts.owners[a];
      return owner ? { owner } : null;
    }),
  );

  const getSignaturesForAddress = vi.fn(async (address: string, _limit: number) => {
    const n = sigCount(address);
    return Array.from({ length: n }, (_, i) => ({ signature: `${address}#${i}` }));
  });

  const getTransaction = vi.fn(async (signature: string) => {
    const addr = signature.split("#")[0];
    const funder = opts.fundedBy[addr];
    if (!funder) return null;
    // funder sends 50 lamports to addr.
    return {
      accountKeys: [funder, addr],
      preBalances: [100, 0],
      postBalances: [50, 50],
    };
  });

  const rpc: SolanaRpc = {
    getTokenLargestAccounts,
    getMultipleAccounts,
    getSignaturesForAddress,
    getTransaction,
  };
  return {
    rpc,
    getTokenLargestAccounts,
    getMultipleAccounts,
    getSignaturesForAddress,
    getTransaction,
  };
}

describe("collectClusterReport — default OFF", () => {
  it("returns a conservative empty report and NEVER touches the rpc when live!==true", async () => {
    const m = makeRpc({ largest: [], owners: {}, fundedBy: {} });
    const r = await collectClusterReport("MINT", m.rpc, {});
    expect(r).toEqual({
      same_source_cluster_pct: 0,
      fresh_top_wallet_ratio: 0,
      repeat_wallet_ratio: 0,
      confidence: 0,
      hops: 0,
      sampled_holders: 0,
    });
    expect(m.getTokenLargestAccounts).not.toHaveBeenCalled();
    expect(m.getMultipleAccounts).not.toHaveBeenCalled();
    expect(m.getSignaturesForAddress).not.toHaveBeenCalled();
    expect(m.getTransaction).not.toHaveBeenCalled();
  });

  it("also stays off when live is explicitly false", async () => {
    const m = makeRpc({ largest: [], owners: {}, fundedBy: {} });
    await collectClusterReport("MINT", m.rpc, { live: false });
    expect(m.getTokenLargestAccounts).not.toHaveBeenCalled();
  });
});

describe("collectClusterReport — live walk over a planted bundle (mocked rpc)", () => {
  it("walks the graph and reports a high cluster %", async () => {
    // Four top holders; oA/oB/oC all trace (hop2) to a shared SEED ancestor,
    // oD traces to an unrelated SEED2.
    const m = makeRpc({
      largest: [
        { address: "ta1", uiAmount: 30 },
        { address: "ta2", uiAmount: 30 },
        { address: "ta3", uiAmount: 20 },
        { address: "ta4", uiAmount: 20 },
      ],
      owners: { ta1: "oA", ta2: "oB", ta3: "oC", ta4: "oD" },
      fundedBy: {
        oA: "BUNDLER",
        oB: "BUNDLER",
        oC: "BUNDLER",
        oD: "indD",
        BUNDLER: "SEED",
        indD: "SEED2",
      },
      // oA/oB/oC are fresh (1 sig); oD has a long history.
      sigCounts: { oA: 1, oB: 1, oC: 1, oD: 20, BUNDLER: 1, indD: 1 },
    });

    const r = await collectClusterReport("MINT", m.rpc, {
      live: true,
      maxOwners: 10,
      window: { repeatBuyers: 0, totalBuyers: 4 },
    });

    expect(m.getTokenLargestAccounts).toHaveBeenCalledOnce();
    expect(r.sampled_holders).toBe(4);
    expect(r.hops).toBe(2);
    // oA(0.3)+oB(0.3)+oC(0.2) share SEED => 0.8 of supply
    expect(r.same_source_cluster_pct).toBeCloseTo(0.8, 5);
    // 3 of 4 holders fresh
    expect(r.fresh_top_wallet_ratio).toBeCloseTo(0.75, 5);
    expect(r.confidence).toBeGreaterThan(0.7);
  });
});

describe("collectClusterReport — rate limiting degrades, never throws", () => {
  it("sets low confidence and does not throw when the rpc reports 429", async () => {
    const m = makeRpc({
      largest: [
        { address: "ta1", uiAmount: 50 },
        { address: "ta2", uiAmount: 50 },
      ],
      owners: { ta1: "oA", ta2: "oB" },
      fundedBy: { oA: "BUNDLER", oB: "BUNDLER", BUNDLER: "SEED" },
      sigCounts: { oA: 1, oB: 1, BUNDLER: 1 },
    });
    // Make signature lookups blow up with a rate-limit error.
    m.getSignaturesForAddress.mockRejectedValue(new Error("429 Too Many Requests"));

    const r = await collectClusterReport("MINT", m.rpc, { live: true });
    expect(r.confidence).toBeLessThan(0.4);
    // metrics still returned, not fabricated
    expect(r.sampled_holders).toBe(2);
  });
});

describe("collectClusterReport — excludes known CEX hot wallets", () => {
  it("does not flag a cluster when the shared ancestor is a known CEX wallet", async () => {
    const m = makeRpc({
      largest: [
        { address: "ta1", uiAmount: 50 },
        { address: "ta2", uiAmount: 50 },
      ],
      owners: { ta1: "oA", ta2: "oB" },
      // both trace up to the same CEX hot wallet
      fundedBy: { oA: "CEXHOT", oB: "CEXHOT" },
      sigCounts: { oA: 1, oB: 1, CEXHOT: 0 },
    });
    const r = await collectClusterReport("MINT", m.rpc, {
      live: true,
      knownCexHotWallets: new Set(["CEXHOT"]),
    });
    expect(r.same_source_cluster_pct).toBeCloseTo(0, 5);
  });
});
