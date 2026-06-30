"""Track 1 — the trader's entry path is now the scorecard, not the legacy
risk-score strategy. handle_event scores the coin, blocks anything that isn't
tradeable, and sizes the buy by band multiplier. Band AVOID (tradeable but
multiplier 0) is a clean skip, not a silent zero-size fill.
"""

from __future__ import annotations

from coinworld.config import Settings
from coinworld.models import EventType, MarketEvent, PoolInfo, TokenInfo
from coinworld.trader import Trader

_A_PLUS_META = {
    "market_cap_sol": 300.0,
    "unique_buyers": 90,
    "buy_count": 50,
    "sell_count": 50,
    "chart": "higher_low",
    "meme_strength": 1.0,
    "social_organic": 1.0,
    "market_risk_on": True,
    "cluster": {
        "same_source_cluster_pct": 0.0,
        "fresh_top_wallet_ratio": 0.0,
        "repeat_wallet_ratio": 0.0,
        "confidence": 0.9,
    },
}

# Good band: narrative/social only partial, no chart, unknown market cap.
_GOOD_META = {
    "unique_buyers": 90,
    "buy_count": 50,
    "sell_count": 50,
    "meme_strength": 0.5,
    "social_organic": 0.5,
    "market_risk_on": True,
    "cluster": {
        "same_source_cluster_pct": 0.0,
        "fresh_top_wallet_ratio": 0.0,
        "repeat_wallet_ratio": 0.0,
        "confidence": 0.9,
    },
}


def _event(meta: dict | None = None, **token_over) -> MarketEvent:
    token_kw = dict(
        mint="Mint111", symbol="WIF", holder_count=500,
        top_holder_pct=0.02, top10_holder_pct=0.2,
    )
    token_kw.update(token_over)
    return MarketEvent(
        type=EventType.POOL_CREATED,
        token=TokenInfo(**token_kw),
        pool=PoolInfo(
            pool_address="Pool111", base_mint="Mint111",
            liquidity_sol=60.0, lp_burned_pct=1.0, price_sol=1e-6,
        ),
        meta=meta or {},
    )


def _trader() -> Trader:
    return Trader(settings=Settings())


def test_a_plus_event_buys_full_band_size() -> None:
    t = _trader()
    base = t.config.strategy.base_size_sol
    log = t.handle_event(_event(_A_PLUS_META))
    assert log.kind == "buy"
    assert "Mint111" in t.portfolio.positions
    # A+ multiplier is 1.0 -> full base size spent.
    assert log.fill is not None
    assert abs(log.fill.value_sol) == abs(round(base * 1.0, 6))


def test_good_event_buys_reduced_band_size() -> None:
    t = _trader()
    base = t.config.strategy.base_size_sol
    log = t.handle_event(_event(_GOOD_META))
    assert log.kind == "buy", log.detail
    # Good multiplier is 0.6.
    assert log.fill is not None
    assert abs(log.fill.value_sol) == abs(round(base * 0.6, 6))


def test_clean_token_without_narrative_is_avoid_and_skips_cleanly() -> None:
    """The Recon-Path finding: a clean coin with no analytics scores into AVOID,
    whose multiplier is 0. That must be an explicit skip, never a zero-size buy."""
    t = _trader()
    log = t.handle_event(_event(meta={}))
    assert log.kind == "skip"
    assert "Mint111" not in t.portfolio.positions
    assert log.card is not None
    assert log.card.band.value == "avoid"


def test_red_flag_blocks_trade() -> None:
    t = _trader()
    # Active mint authority is a hard red flag -> not tradeable.
    log = t.handle_event(_event(_A_PLUS_META, mint_authority="EvilMintAuth111"))
    assert log.kind == "skip"
    assert "Mint111" not in t.portfolio.positions
    assert log.card is not None and log.card.hard_fail is True


def test_buy_records_execution_mode_reason() -> None:
    t = _trader()
    log = t.handle_event(_event(_A_PLUS_META))
    assert log.kind == "buy"
    # Paper mode must be explained, not silent.
    assert log.execution_mode_reason is not None
    assert "paper" in log.execution_mode_reason.lower()
