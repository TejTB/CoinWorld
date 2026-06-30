"""Backtest harness.

Replays a list of token "episodes" through the full trader stack (risk ->
strategy -> portfolio -> paper executor) and reports performance metrics. This
is how you validate a strategy change without risking a lamport.

An episode is a token plus a price path (list of prices in SOL over time). The
harness emits the launch event, lets the trader decide whether to enter, then
streams price ticks so exit rules fire.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .config import Settings
from .models import EventType, MarketEvent, PoolInfo, TokenInfo
from .portfolio import Portfolio
from .trader import Trader, TraderConfig


@dataclass
class Episode:
    token: TokenInfo
    pool: PoolInfo
    price_path: list[float]  # price in SOL at each tick after launch
    # Scorecard analytics for this simulated launch (narrative/social/chart/
    # cluster/etc.). The scorecard scores an empty meta conservatively into the
    # AVOID band (multiplier 0), so an episode meant to be *entered* must carry
    # the analytics a real listener would supply for that scenario.
    meta: dict = field(default_factory=dict)


@dataclass
class BacktestResult:
    starting_sol: float
    ending_equity_sol: float
    realized_pnl_sol: float
    trades: int
    wins: int
    losses: int
    win_rate: float
    max_drawdown_pct: float
    return_pct: float

    def as_dict(self) -> dict:
        return self.__dict__


def run_backtest(
    episodes: list[Episode],
    settings: Settings | None = None,
    config: TraderConfig | None = None,
) -> BacktestResult:
    settings = settings or Settings()
    portfolio = Portfolio(settings)
    trader = Trader(settings=settings, config=config, portfolio=portfolio)

    start = portfolio.cash_sol
    peak = start
    max_dd = 0.0

    def track_equity() -> None:
        nonlocal peak, max_dd
        eq = trader.portfolio.equity_sol(trader.last_price)
        peak = max(peak, eq)
        if peak > 0:
            max_dd = max(max_dd, (peak - eq) / peak)

    for ep in episodes:
        launch = MarketEvent(
            type=EventType.POOL_CREATED, token=ep.token, pool=ep.pool, meta=ep.meta
        )
        trader.handle_event(launch)
        track_equity()
        for px in ep.price_path:
            trader.handle_price(ep.token.mint, px)
            track_equity()

    closed = trader.portfolio.closed
    wins = sum(1 for p in closed if (p.realized_pnl_sol or 0) > 0)
    losses = sum(1 for p in closed if (p.realized_pnl_sol or 0) <= 0)
    end_eq = trader.portfolio.equity_sol(trader.last_price)

    return BacktestResult(
        starting_sol=round(start, 6),
        ending_equity_sol=round(end_eq, 6),
        realized_pnl_sol=trader.portfolio.realized_pnl_total(),
        trades=len(closed),
        wins=wins,
        losses=losses,
        win_rate=round(wins / len(closed), 4) if closed else 0.0,
        max_drawdown_pct=round(max_dd * 100, 2),
        return_pct=round((end_eq - start) / start * 100, 2) if start else 0.0,
    )
