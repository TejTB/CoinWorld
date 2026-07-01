// Concrete JSON-RPC client for Solana (via a Helius RPC URL).
//
// Implements the analytics `SolanaRpc` surface (used by the funder-cluster walk)
// PLUS the holder-enrichment surface (getAccountInfo, getTokenSupply). All calls
// are hand-rolled thin JSON-RPC over `fetch` — deliberately NO @solana/web3.js
// or any heavy dependency.
//
// `fetch` is injected (constructor arg, default global fetch) so tests mock it
// with vi.fn() and there is NEVER a real network call under test.

import type { SolanaRpc } from "../analytics/collectClusterReport.js";
import type { HolderRpc, ParsedAccount } from "../analytics/holderEnrichment.js";

type FetchLike = typeof fetch;

interface JsonRpcResponse<T> {
  result?: T;
  error?: { code: number; message: string };
}

/** A jsonParsed account as returned by the RPC (before we normalize it). */
interface RawParsedAccount {
  owner: string;
  data?: { parsed?: { info?: { owner?: string } } } | unknown;
}

export class HeliusRpcClient implements SolanaRpc, HolderRpc {
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  /** One JSON-RPC round-trip. Throws on HTTP error and on a JSON-RPC error. */
  private async call<T>(method: string, params: unknown[]): Promise<T> {
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
    });
    if (!res.ok) {
      throw new Error(`Helius RPC ${method} HTTP ${res.status} ${res.statusText}`);
    }
    const json = (await res.json()) as JsonRpcResponse<T>;
    if (json.error) {
      throw new Error(`Helius RPC ${method} error ${json.error.code}: ${json.error.message}`);
    }
    return json.result as T;
  }

  // --- HolderRpc + SolanaRpc: largest token accounts ---
  async getTokenLargestAccounts(
    mint: string,
  ): Promise<{ address: string; uiAmount: number }[]> {
    const result = await this.call<{
      value: { address: string; uiAmount: number | null; uiAmountString?: string }[];
    }>("getTokenLargestAccounts", [mint]);
    return (result.value ?? []).map((v) => ({
      address: v.address,
      uiAmount: v.uiAmount ?? Number(v.uiAmountString ?? 0),
    }));
  }

  // --- HolderRpc: single account (program-owner + jsonParsed authority) ---
  async getAccountInfo(address: string): Promise<ParsedAccount | null> {
    const result = await this.call<{ value: RawParsedAccount | null }>(
      "getAccountInfo",
      [address, { encoding: "jsonParsed" }],
    );
    return normalizeAccount(result.value);
  }

  // --- HolderRpc: total supply ---
  async getTokenSupply(mint: string): Promise<{ uiAmount: number } | null> {
    const result = await this.call<{
      value: { uiAmount: number | null; uiAmountString?: string } | null;
    }>("getTokenSupply", [mint]);
    if (!result.value) return null;
    const uiAmount = result.value.uiAmount ?? Number(result.value.uiAmountString ?? 0);
    return { uiAmount };
  }

  // --- SolanaRpc: batch owner (authority) resolution for token accounts ---
  async getMultipleAccounts(
    addresses: string[],
  ): Promise<({ owner: string } | null)[]> {
    if (addresses.length === 0) return [];
    const result = await this.call<{ value: (RawParsedAccount | null)[] }>(
      "getMultipleAccounts",
      [addresses, { encoding: "jsonParsed" }],
    );
    return (result.value ?? []).map((acc) => {
      const authority = normalizeAccount(acc)?.parsed?.info?.owner;
      return authority ? { owner: authority } : null;
    });
  }

  // --- Yield tracker: batched RAW (base64) account fetch. One JSON-RPC call
  // per <=100 addresses — this is what keeps curve re-polling ~100x cheaper
  // than per-mint getAccountInfo. Returns {owner, data} or null, index-aligned
  // with the input addresses. ---
  async getMultipleAccountsRaw(
    addresses: string[],
  ): Promise<({ owner: string; data: string } | null)[]> {
    if (addresses.length === 0) return [];
    const result = await this.call<{
      value: ({ owner: string; data: [string, string] } | null)[];
    }>("getMultipleAccounts", [addresses, { encoding: "base64" }]);
    return (result.value ?? []).map((acc) =>
      acc ? { owner: acc.owner, data: acc.data[0] } : null,
    );
  }

  // --- SolanaRpc: signatures for an address (newest-first) ---
  async getSignaturesForAddress(
    address: string,
    limit: number,
  ): Promise<{ signature: string }[]> {
    const result = await this.call<{ signature: string }[]>(
      "getSignaturesForAddress",
      [address, { limit }],
    );
    return (result ?? []).map((s) => ({ signature: s.signature }));
  }

  // --- SolanaRpc: a transaction's account keys and lamport balances ---
  async getTransaction(signature: string): Promise<{
    accountKeys: string[];
    preBalances: number[];
    postBalances: number[];
  } | null> {
    const result = await this.call<{
      transaction?: { message?: { accountKeys?: (string | { pubkey: string })[] } };
      meta?: { preBalances?: number[]; postBalances?: number[] };
    } | null>("getTransaction", [
      signature,
      { encoding: "json", maxSupportedTransactionVersion: 0 },
    ]);
    if (!result) return null;
    const rawKeys = result.transaction?.message?.accountKeys ?? [];
    const accountKeys = rawKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
    return {
      accountKeys,
      preBalances: result.meta?.preBalances ?? [],
      postBalances: result.meta?.postBalances ?? [],
    };
  }
}

/** Normalize a raw RPC account to our ParsedAccount (program-owner + authority). */
function normalizeAccount(acc: RawParsedAccount | null): ParsedAccount | null {
  if (!acc) return null;
  const data = acc.data as { parsed?: { info?: { owner?: string } } } | undefined;
  const info = data && !Array.isArray(data) ? data.parsed?.info : undefined;
  return {
    owner: acc.owner,
    parsed: info ? { info } : null,
  };
}
