import { describe, it, expect, vi } from "vitest";
import { HeliusRpcClient } from "./HeliusRpcClient.js";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

// Build a fake fetch that dispatches on the JSON-RPC `method` field. Proves the
// client speaks JSON-RPC over an injected fetch — NO real network in tests.
function makeFetch(handlers: Record<string, (params: unknown) => unknown>) {
  return vi.fn(async (_url: string, init?: { body?: string }) => {
    const req = JSON.parse(init!.body!) as { method: string; params: unknown; id: unknown };
    const handler = handlers[req.method];
    if (!handler) throw new Error(`unexpected method ${req.method}`);
    return {
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: req.id, result: handler(req.params) }),
    } as unknown as Response;
  });
}

const URL = "https://mock.helius/?api-key=TEST";

describe("HeliusRpcClient — JSON-RPC over injected fetch (no network)", () => {
  it("getTokenLargestAccounts maps value[] to {address, uiAmount}", async () => {
    const fetchImpl = makeFetch({
      getTokenLargestAccounts: () => ({
        value: [
          { address: "A", amount: "850000000000000", decimals: 6, uiAmount: 850_000_000 },
          { address: "B", amount: "20000000000000", decimals: 6, uiAmount: 20_000_000 },
        ],
      }),
    });
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    const out = await rpc.getTokenLargestAccounts("MINT");
    expect(out).toEqual([
      { address: "A", uiAmount: 850_000_000 },
      { address: "B", uiAmount: 20_000_000 },
    ]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("getAccountInfo returns program-owner + jsonParsed authority", async () => {
    const fetchImpl = makeFetch({
      getAccountInfo: () => ({
        value: {
          owner: TOKEN_PROGRAM,
          data: { parsed: { type: "account", info: { owner: "WALLET" } } },
        },
      }),
    });
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    const info = await rpc.getAccountInfo("TOKEN_ACCOUNT");
    expect(info).toEqual({ owner: TOKEN_PROGRAM, parsed: { info: { owner: "WALLET" } } });
  });

  it("getAccountInfo returns null for a missing account (value=null)", async () => {
    const fetchImpl = makeFetch({ getAccountInfo: () => ({ value: null }) });
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    expect(await rpc.getAccountInfo("NOPE")).toBeNull();
  });

  it("getMultipleAccountsRaw requests base64 and maps to {owner, data} | null by index", async () => {
    const fetchImpl = makeFetch({
      getMultipleAccounts: (params: unknown) => {
        const [addrs, opts] = params as [string[], { encoding: string }];
        expect(opts.encoding).toBe("base64");
        expect(addrs).toEqual(["CURVE_A", "GONE", "CURVE_B"]);
        return {
          value: [
            { owner: "PUMP", data: ["AAEC", "base64"] },
            null,
            { owner: "PUMP", data: ["AwQF", "base64"] },
          ],
        };
      },
    });
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    const out = await rpc.getMultipleAccountsRaw(["CURVE_A", "GONE", "CURVE_B"]);
    expect(out).toEqual([
      { owner: "PUMP", data: "AAEC" },
      null,
      { owner: "PUMP", data: "AwQF" },
    ]);
    expect(fetchImpl).toHaveBeenCalledOnce(); // ONE round-trip for the whole batch
  });

  it("getMultipleAccountsRaw short-circuits an empty batch with zero calls", async () => {
    const fetchImpl = makeFetch({});
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    expect(await rpc.getMultipleAccountsRaw([])).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("getMultipleAccounts resolves each token account to its authority (or null)", async () => {
    const fetchImpl = makeFetch({
      getMultipleAccounts: () => ({
        value: [
          { owner: TOKEN_PROGRAM, data: { parsed: { info: { owner: "W1" } } } },
          null,
        ],
      }),
    });
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    expect(await rpc.getMultipleAccounts(["ta1", "ta2"])).toEqual([{ owner: "W1" }, null]);
  });

  it("getTokenSupply returns uiAmount", async () => {
    const fetchImpl = makeFetch({
      getTokenSupply: () => ({ value: { amount: "1000000000000000", decimals: 6, uiAmount: 1_000_000_000 } }),
    });
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    expect(await rpc.getTokenSupply("MINT")).toEqual({ uiAmount: 1_000_000_000 });
  });

  it("getSignaturesForAddress and getTransaction shape correctly", async () => {
    const fetchImpl = makeFetch({
      getSignaturesForAddress: () => [{ signature: "sigA" }, { signature: "sigB" }],
      getTransaction: () => ({
        transaction: { message: { accountKeys: ["funder", "recipient"] } },
        meta: { preBalances: [100, 0], postBalances: [50, 50] },
      }),
    });
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    expect(await rpc.getSignaturesForAddress("addr", 10)).toEqual([
      { signature: "sigA" },
      { signature: "sigB" },
    ]);
    expect(await rpc.getTransaction("sigA")).toEqual({
      accountKeys: ["funder", "recipient"],
      preBalances: [100, 0],
      postBalances: [50, 50],
    });
  });

  it("throws on a JSON-RPC error payload (so callers' catch/degrade paths fire)", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: { body?: string }) => {
      const req = JSON.parse(init!.body!) as { id: unknown };
      return {
        ok: true,
        json: async () => ({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "boom" } }),
      } as unknown as Response;
    });
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    await expect(rpc.getTokenSupply("MINT")).rejects.toThrow(/boom/);
  });

  it("throws on a non-ok HTTP response", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 429, statusText: "Too Many Requests", json: async () => ({}) }) as unknown as Response);
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    await expect(rpc.getTokenSupply("MINT")).rejects.toThrow(/429/);
  });

  it("defaults to global fetch when none injected (constructs without throwing)", () => {
    expect(() => new HeliusRpcClient(URL)).not.toThrow();
  });

  it("resolves a System-owned wallet authority (real holder classification input)", async () => {
    const fetchImpl = makeFetch({
      getAccountInfo: () => ({ value: { owner: SYSTEM_PROGRAM, data: ["", "base64"] } }),
    });
    const rpc = new HeliusRpcClient(URL, fetchImpl as unknown as typeof fetch);
    const info = await rpc.getAccountInfo("WALLET");
    expect(info?.owner).toBe(SYSTEM_PROGRAM);
    expect(info?.parsed).toBeNull();
  });
});
