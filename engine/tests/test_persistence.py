"""Track 4 — restart-survival. A position, its realized PnL, ladder progress,
and the daily-loss kill-switch counter must all rehydrate from SQLite so that
bouncing the process cannot reset risk state (especially the daily loss limit).
"""

from __future__ import annotations

from coinworld.config import Settings
from coinworld.models import EventType, MarketEvent, PoolInfo, TokenInfo
from coinworld.store import Store
from coinworld.trader import Trader

_TRADEABLE_META = {
    "market_cap_sol": 400.0,
    "unique_buyers": 80,
    "buy_count": 50,
    "sell_count": 50,
    "chart": "higher_low",
    "meme_strength": 0.8,
    "social_organic": 0.7,
    "market_risk_on": True,
    "cluster": {
        "same_source_cluster_pct": 0.0,
        "fresh_top_wallet_ratio": 0.0,
        "repeat_wallet_ratio": 0.0,
        "confidence": 0.9,
    },
}


def _event(mint: str = "Mint111", entry_px: float = 1.0) -> MarketEvent:
    return MarketEvent(
        type=EventType.POOL_CREATED,
        token=TokenInfo(
            mint=mint, symbol="WIF", holder_count=500,
            top_holder_pct=0.02, top10_holder_pct=0.2,
        ),
        pool=PoolInfo(
            pool_address=f"pool-{mint}", base_mint=mint,
            liquidity_sol=60.0, lp_burned_pct=1.0, price_sol=entry_px,
        ),
        meta=dict(_TRADEABLE_META),
    )


def _settings(tmp_path, **over) -> Settings:
    db = tmp_path / "coinworld.sqlite"
    kw = dict(database_url=f"sqlite:///{db}", paper_starting_sol=10.0)
    kw.update(over)
    return Settings(**kw)


def test_open_position_survives_restart(tmp_path) -> None:
    settings = _settings(tmp_path)

    t1 = Trader(settings=settings, store=Store(settings.database_url))
    log = t1.handle_event(_event())
    assert log.kind == "buy"
    pos1 = t1.portfolio.positions["Mint111"]

    # Bounce the process: a brand-new Trader on the same DB.
    t2 = Trader(settings=settings, store=Store(settings.database_url))
    assert "Mint111" in t2.portfolio.positions
    pos2 = t2.portfolio.positions["Mint111"]
    assert pos2.qty_tokens == pos1.qty_tokens
    assert pos2.entry_price_sol == pos1.entry_price_sol
    assert pos2.cost_sol == pos1.cost_sol


def test_partial_ladder_exit_survives_restart(tmp_path) -> None:
    settings = _settings(tmp_path)
    t1 = Trader(settings=settings, store=Store(settings.database_url))
    t1.handle_event(_event(entry_px=1.0))
    # Comfortably above the 1.5x rung even after entry slippage (~1.01 fill).
    t1.handle_price("Mint111", 1.7)
    assert t1.strategy.ladder_progress.get("Mint111") == 1
    qty_after = t1.portfolio.positions["Mint111"].qty_tokens
    realized_after = t1.portfolio.realized_pnl_total()

    t2 = Trader(settings=settings, store=Store(settings.database_url))
    assert t2.strategy.ladder_progress.get("Mint111") == 1
    assert t2.portfolio.positions["Mint111"].qty_tokens == qty_after
    assert t2.portfolio.realized_pnl_total() == realized_after


def test_kill_switch_counter_cannot_be_reset_by_restart(tmp_path) -> None:
    # Tight daily loss limit so a single stopped-out trade trips the switch.
    settings = _settings(tmp_path, max_daily_loss_sol=0.02)
    t1 = Trader(settings=settings, store=Store(settings.database_url))
    t1.handle_event(_event("Mint111", entry_px=1.0))
    # Crater the price through the stop-loss to realize a loss.
    t1.handle_price("Mint111", 0.5)
    daily1 = dict(t1.portfolio._daily_realized)
    assert sum(daily1.values()) < 0  # we booked a loss

    # Restart: the daily realized counter must come back, still tripping the
    # switch. You cannot reset the daily loss limit by bouncing the process.
    t2 = Trader(settings=settings, store=Store(settings.database_url))
    assert dict(t2.portfolio._daily_realized) == daily1
    blocked = t2.handle_event(_event("Mint222", entry_px=1.0))
    assert blocked.kind == "blocked"
    assert "kill-switch" in blocked.detail.lower()


def test_decision_logged_with_scorecard_breakdown(tmp_path) -> None:
    settings = _settings(tmp_path)
    store = Store(settings.database_url)
    t1 = Trader(settings=settings, store=store)
    t1.handle_event(_event())

    decisions = store.load_decisions()
    assert len(decisions) >= 1
    d = decisions[-1]
    assert d["band"] is not None
    assert d["total"] is not None
    assert "contract_safety" in d["breakdown"]
    assert d["execution_mode_reason"] is not None
    assert "paper" in d["execution_mode_reason"].lower()
