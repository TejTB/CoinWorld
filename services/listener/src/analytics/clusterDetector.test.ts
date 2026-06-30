import { describe, it, expect } from "vitest";
import {
  analyzeFunderGraph,
  FRESH_SIG_THRESHOLD,
  LOW_CONF,
  type GraphInput,
  type HolderNode,
} from "./clusterDetector.js";

// Helper to build a GraphInput with sensible defaults that tests override.
function makeInput(holders: HolderNode[], over: Partial<GraphInput> = {}): GraphInput {
  return {
    holders,
    knownCexHotWallets: new Set<string>(),
    maxHops: 2,
    requestedHolders: holders.length,
    resolvedHolders: holders.length,
    rateLimited: false,
    window: { repeatBuyers: 0, totalBuyers: 1 },
    ...over,
  };
}

describe("analyzeFunderGraph — planted bundle", () => {
  it("attributes the shared-fresh-funder supply to the cluster with high confidence", () => {
    // 8 holders; 5 share ONE fresh ancestor ("BUNDLER") covering 0.6 of supply.
    const holders: HolderNode[] = [
      { owner: "h1", supplyShare: 0.15, firstSeenSigCount: 1, ancestor: "BUNDLER" },
      { owner: "h2", supplyShare: 0.15, firstSeenSigCount: 0, ancestor: "BUNDLER" },
      { owner: "h3", supplyShare: 0.12, firstSeenSigCount: 2, ancestor: "BUNDLER" },
      { owner: "h4", supplyShare: 0.1, firstSeenSigCount: 1, ancestor: "BUNDLER" },
      { owner: "h5", supplyShare: 0.08, firstSeenSigCount: 0, ancestor: "BUNDLER" },
      // 3 independent holders, each its own ancestor
      { owner: "h6", supplyShare: 0.15, firstSeenSigCount: 50, ancestor: "ind6" },
      { owner: "h7", supplyShare: 0.13, firstSeenSigCount: 80, ancestor: "ind7" },
      { owner: "h8", supplyShare: 0.12, firstSeenSigCount: 99, ancestor: "ind8" },
    ];
    const r = analyzeFunderGraph(makeInput(holders));
    expect(r.same_source_cluster_pct).toBeCloseTo(0.6, 5);
    expect(r.confidence).toBeGreaterThan(0.7);
    expect(r.sampled_holders).toBe(8);
    expect(r.hops).toBe(2);
  });
});

describe("analyzeFunderGraph — independent funders", () => {
  it("reports ~0 cluster with high confidence when every ancestor is distinct", () => {
    const holders: HolderNode[] = Array.from({ length: 6 }, (_, i) => ({
      owner: `h${i}`,
      supplyShare: 1 / 6,
      firstSeenSigCount: 100,
      ancestor: `distinct${i}`,
    }));
    const r = analyzeFunderGraph(makeInput(holders));
    expect(r.same_source_cluster_pct).toBeCloseTo(0, 5);
    expect(r.confidence).toBeGreaterThan(0.7);
  });
});

describe("analyzeFunderGraph — shared CEX hot wallet is benign", () => {
  it("does NOT count a shared known-CEX ancestor as a cluster", () => {
    const holders: HolderNode[] = Array.from({ length: 5 }, (_, i) => ({
      owner: `h${i}`,
      supplyShare: 0.2,
      // funded by a CEX => established wallets, not fresh
      firstSeenSigCount: 500,
      ancestor: "BINANCE_HOT",
    }));
    const r = analyzeFunderGraph(
      makeInput(holders, { knownCexHotWallets: new Set(["BINANCE_HOT"]) }),
    );
    expect(r.same_source_cluster_pct).toBeCloseTo(0, 5);
    // none are fresh
    expect(r.fresh_top_wallet_ratio).toBeCloseTo(0, 5);
  });
});

describe("analyzeFunderGraph — fresh wallet ratio", () => {
  it("counts holders with firstSeenSigCount <= threshold as fresh", () => {
    const holders: HolderNode[] = [
      { owner: "a", supplyShare: 0.25, firstSeenSigCount: 0, ancestor: "x1" },
      { owner: "b", supplyShare: 0.25, firstSeenSigCount: 2, ancestor: "x2" },
      { owner: "c", supplyShare: 0.25, firstSeenSigCount: 3, ancestor: "x3" }, // not fresh
      { owner: "d", supplyShare: 0.25, firstSeenSigCount: 40, ancestor: "x4" }, // not fresh
    ];
    const r = analyzeFunderGraph(makeInput(holders));
    expect(FRESH_SIG_THRESHOLD).toBe(2);
    expect(r.fresh_top_wallet_ratio).toBeCloseTo(0.5, 5);
  });
});

describe("analyzeFunderGraph — repeat wallet ratio + window", () => {
  it("computes repeatBuyers/totalBuyers when a window is present", () => {
    const holders: HolderNode[] = [
      { owner: "a", supplyShare: 1, firstSeenSigCount: 0, ancestor: "x1" },
    ];
    const r = analyzeFunderGraph(
      makeInput(holders, { window: { repeatBuyers: 3, totalBuyers: 12 } }),
    );
    expect(r.repeat_wallet_ratio).toBeCloseTo(0.25, 5);
  });

  it("returns 0 repeat ratio and lowers confidence when the window is absent", () => {
    const holders: HolderNode[] = [
      { owner: "a", supplyShare: 1, firstSeenSigCount: 0, ancestor: "x1" },
    ];
    const withWindow = analyzeFunderGraph(
      makeInput(holders, { window: { repeatBuyers: 0, totalBuyers: 1 } }),
    );
    const noWindow = analyzeFunderGraph(makeInput(holders, { window: undefined }));
    expect(noWindow.repeat_wallet_ratio).toBe(0);
    expect(noWindow.confidence).toBeLessThan(withWindow.confidence);
  });
});

describe("analyzeFunderGraph — sparse / rate-limited raises conservatism", () => {
  it("drops confidence below LOW_CONF when sampling is sparse, but still returns measured metrics", () => {
    // Planted bundle topology but we only resolved 2 of 10 requested holders.
    const holders: HolderNode[] = [
      { owner: "h1", supplyShare: 0.5, firstSeenSigCount: 0, ancestor: "BUNDLER" },
      { owner: "h2", supplyShare: 0.5, firstSeenSigCount: 1, ancestor: "BUNDLER" },
    ];
    const r = analyzeFunderGraph(
      makeInput(holders, { requestedHolders: 10, resolvedHolders: 2 }),
    );
    expect(r.confidence).toBeLessThan(LOW_CONF);
    // metric is NOT fabricated/zeroed — the cluster is still surfaced
    expect(r.same_source_cluster_pct).toBeCloseTo(1.0, 5);
  });

  it("applies a hard penalty when rateLimited, dropping confidence below LOW_CONF", () => {
    const holders: HolderNode[] = [
      { owner: "h1", supplyShare: 0.5, firstSeenSigCount: 0, ancestor: "BUNDLER" },
      { owner: "h2", supplyShare: 0.5, firstSeenSigCount: 1, ancestor: "BUNDLER" },
    ];
    const r = analyzeFunderGraph(makeInput(holders, { rateLimited: true }));
    expect(r.confidence).toBeLessThan(LOW_CONF);
    expect(r.same_source_cluster_pct).toBeCloseTo(1.0, 5);
  });

  it("lowers confidence when many ancestors are unresolved within maxHops", () => {
    const holders: HolderNode[] = [
      { owner: "h1", supplyShare: 0.25, firstSeenSigCount: 0, ancestor: "BUNDLER" },
      { owner: "h2", supplyShare: 0.25, firstSeenSigCount: 1, ancestor: "BUNDLER" },
      { owner: "h3", supplyShare: 0.25, firstSeenSigCount: 1, ancestor: undefined },
      { owner: "h4", supplyShare: 0.25, firstSeenSigCount: 1, ancestor: undefined },
    ];
    const allResolved: HolderNode[] = holders.map((h) => ({ ...h, ancestor: "BUNDLER" }));
    const partial = analyzeFunderGraph(makeInput(holders));
    const full = analyzeFunderGraph(makeInput(allResolved));
    expect(partial.confidence).toBeLessThan(full.confidence);
  });
});

describe("analyzeFunderGraph — empty graph", () => {
  it("returns 0 confidence and 0 metrics without throwing", () => {
    const r = analyzeFunderGraph(
      makeInput([], { requestedHolders: 10, resolvedHolders: 0, window: undefined }),
    );
    expect(r.sampled_holders).toBe(0);
    expect(r.confidence).toBe(0);
    expect(r.same_source_cluster_pct).toBe(0);
    expect(r.fresh_top_wallet_ratio).toBe(0);
  });
});
