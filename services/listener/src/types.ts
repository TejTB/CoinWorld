// Normalized event shapes. These MUST stay in sync with the engine's Pydantic
// models (engine/coinworld/models.py). The engine is the source of truth;
// this is the wire contract the listener produces.

export type EventType =
  | "pool_created"
  | "token_created"
  | "liquidity_added"
  | "liquidity_removed"
  | "first_trade"
  | "price_tick";

export interface TokenInfo {
  mint: string;
  symbol?: string | null;
  name?: string | null;
  decimals?: number;
  mint_authority?: string | null;
  freeze_authority?: string | null;
  metadata_mutable?: boolean | null;
  holder_count?: number | null;
  top_holder_pct?: number | null;
  top10_holder_pct?: number | null;
}

export interface PoolInfo {
  pool_address: string;
  base_mint: string;
  quote_mint?: string;
  liquidity_sol?: number;
  lp_burned_pct?: number | null;
  lp_locked?: boolean | null;
  price_sol?: number | null;
  created_at?: string | null;
}

export interface MarketEvent {
  type: EventType;
  token: TokenInfo;
  pool?: PoolInfo | null;
  meta?: Record<string, unknown>;
}
