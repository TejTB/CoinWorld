"""Prediction-markets adapter (placeholder for the second module).

The engine's core — strategy, portfolio caps, executor, backtester — is market
agnostic. This module will adapt a Solana prediction-market venue into the same
`MarketEvent` / `Signal` shapes so it reuses the exact same risk plumbing and
kill switches as the memecoin side.

It is a stub: the types sketch the contract so the dashboard and engine can be
built against it, but no venue is wired yet.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class MarketQualityConfig:
    """The prediction-market analogue of memecoin RiskConfig.

    Instead of "is this a rug?", the questions become "is this market real,
    liquid, and fairly resolvable?".
    """

    min_liquidity_sol: float = 50.0
    min_seconds_to_resolution: int = 6 * 60 * 60  # avoid near-resolution chop
    max_spread_pct: float = 0.10  # skip illiquid/wide books
    require_known_resolver: bool = True  # trusted oracle / resolution source


@dataclass
class PredictionMarket:
    market_id: str
    question: str
    outcomes: tuple[str, ...]
    liquidity_sol: float = 0.0
    spread_pct: float | None = None
    seconds_to_resolution: int | None = None
    resolver: str | None = None


def is_tradeable(market: PredictionMarket, cfg: MarketQualityConfig | None = None) -> bool:
    """Conservative gate, mirroring the memecoin filter's missing-data-is-risky
    stance. Returns False unless the market clearly clears every bar."""
    cfg = cfg or MarketQualityConfig()
    if market.liquidity_sol < cfg.min_liquidity_sol:
        return False
    if cfg.require_known_resolver and not market.resolver:
        return False
    if market.spread_pct is None or market.spread_pct > cfg.max_spread_pct:
        return False
    if (
        market.seconds_to_resolution is None
        or market.seconds_to_resolution < cfg.min_seconds_to_resolution
    ):
        return False
    return True


# NOTE: A full implementation would translate venue order-book / outcome-price
# updates into engine `MarketEvent`s and route fills through the same executor
# and portfolio caps used on the memecoin side. Tracked in the roadmap.
