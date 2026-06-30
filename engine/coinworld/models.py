"""Domain models shared across the engine.

These are deliberately provider-agnostic: the Helius listener normalizes raw
on-chain data into these shapes before the engine ever sees it, so the strategy
and risk logic never depend on a specific data vendor.
"""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum

from pydantic import BaseModel, Field


def _now() -> datetime:
    return datetime.now(timezone.utc)


class EventType(str, Enum):
    POOL_CREATED = "pool_created"
    TOKEN_CREATED = "token_created"
    LIQUIDITY_ADDED = "liquidity_added"
    LIQUIDITY_REMOVED = "liquidity_removed"
    FIRST_TRADE = "first_trade"
    PRICE_TICK = "price_tick"


class TokenInfo(BaseModel):
    """What we know about a token's on-chain authorities and metadata.

    These fields drive the rug-risk checks. Unknown/None means "could not
    verify" and is treated as risky, not safe.
    """

    mint: str
    symbol: str | None = None
    name: str | None = None
    decimals: int = 9
    # Authorities — renounced (None) is generally safer for a fair launch.
    mint_authority: str | None = None
    freeze_authority: str | None = None
    metadata_mutable: bool | None = None
    # Holder distribution.
    holder_count: int | None = None
    top_holder_pct: float | None = None  # 0..1, share held by largest non-LP holder
    top10_holder_pct: float | None = None


class PoolInfo(BaseModel):
    """Liquidity-pool state for the token/SOL pair."""

    pool_address: str
    base_mint: str  # the memecoin
    quote_mint: str = "So11111111111111111111111111111111111111112"  # wSOL
    liquidity_sol: float = 0.0  # SOL-equivalent depth on the quote side
    lp_burned_pct: float | None = None  # 0..1 of LP tokens burned
    lp_locked: bool | None = None
    lp_lock_until: datetime | None = None
    price_sol: float | None = None  # price of 1 base token in SOL
    created_at: datetime | None = None


class MarketEvent(BaseModel):
    """A normalized event from the listener."""

    type: EventType
    received_at: datetime = Field(default_factory=_now)
    token: TokenInfo
    pool: PoolInfo | None = None
    # Free-form extras the strategy can use without schema churn.
    meta: dict = Field(default_factory=dict)


class RiskLevel(str, Enum):
    SAFE = "safe"
    CAUTION = "caution"
    DANGER = "danger"


class RiskReport(BaseModel):
    """Output of the risk filter for a single token."""

    mint: str
    level: RiskLevel
    score: float  # 0 (worst) .. 1 (best)
    passed: bool  # may we even consider trading this?
    reasons: list[str] = Field(default_factory=list)  # human-readable findings
    checked_at: datetime = Field(default_factory=_now)


class SignalAction(str, Enum):
    BUY = "buy"
    SELL = "sell"
    HOLD = "hold"


class Signal(BaseModel):
    action: SignalAction
    mint: str
    confidence: float = 0.0  # 0..1
    size_sol: float = 0.0  # requested notional for a BUY
    reason: str = ""


class PositionStatus(str, Enum):
    OPEN = "open"
    CLOSED = "closed"


class Position(BaseModel):
    mint: str
    symbol: str | None = None
    status: PositionStatus = PositionStatus.OPEN
    qty_tokens: float = 0.0
    entry_price_sol: float = 0.0
    cost_sol: float = 0.0  # SOL actually spent (incl. simulated slippage)
    high_water_price_sol: float = 0.0  # for trailing stops
    opened_at: datetime = Field(default_factory=_now)
    # Exit bookkeeping.
    closed_at: datetime | None = None
    exit_price_sol: float | None = None
    proceeds_sol: float | None = None
    realized_pnl_sol: float | None = None
    exit_reason: str | None = None


class Fill(BaseModel):
    """Result of an execution attempt (paper or live)."""

    mint: str
    action: SignalAction
    qty_tokens: float
    price_sol: float
    value_sol: float  # signed: negative on buy (out), positive on sell (in)
    slippage_bps: int = 0
    tx_signature: str | None = None  # set only for live fills
    simulated: bool = True
    at: datetime = Field(default_factory=_now)
