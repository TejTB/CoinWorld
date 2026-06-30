import type { PoolInfo } from "../types.js";

// Raw Solana account, as returned by `getAccountInfo`/`getProgramAccounts`
// (and the shape we expect a webhook to optionally carry for decoding).
export interface AccountData {
  pubkey: string;
  owner: string;
  data: string; // base64-encoded account data
}

// A per-DEX pool decoder. `decode` returns a Partial<PoolInfo>: any field it
// cannot determine from the raw account is OMITTED (never null), so the
// engine's LivenessGate marks the pool incomplete instead of trusting a
// fabricated value.
export interface PoolAdapter {
  readonly name: string;
  readonly programIds: string[];
  decode(acc: AccountData): Partial<PoolInfo>;
}

// Canonical wrapped-SOL mint.
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
// The system / zero pubkey (32 zero bytes). pump.fun uses this in the
// `quote_mint` slot to mean "native SOL quote".
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// Minimal base58 (Bitcoin/Solana alphabet) encoder — no external deps.
// Encodes a big-endian byte array to a base58 string, preserving leading
// zero bytes as leading '1's (so 32 zero bytes -> the system pubkey string).
export function base58Encode(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";

  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;

  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }

  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]];
  return out;
}

// Read a 32-byte pubkey at `offset` and return it base58-encoded.
export function readPubkey(buf: Buffer, offset: number): string {
  return base58Encode(buf.subarray(offset, offset + 32));
}
