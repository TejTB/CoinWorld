"""Sprint-02a — funnel instrumentation.

The funnel records how far each observed launch progressed through the pipeline:

    detected -> decoded -> real_liquidity_known -> crossed_floor ->
    holder_enriched -> cluster_confident -> liveness_complete ->
    risk_gate_passed -> score_banded

This is the honesty mechanism: 02b can only say "calibration applies to X% of
observed launches" if we counted the drop-off at every stage. A launch's row
records the FURTHEST stage it reached and, if it stalled, why (missing fields).
"""

from __future__ import annotations

from coinworld.config import Settings
from coinworld.funnel import FUNNEL_STAGES, compute_stage
from coinworld.liveness import REQUIRED_REAL_FIELDS
from coinworld.models import EventType, MarketEvent, PoolInfo, TokenInfo
from coinworld.risk import RiskConfig
from coinworld.scorecard import score_coin
from coinworld.score_inputs import build_liveness, build_score_inputs
from coinworld.store import Store
from coinworld.trader import Trader

_NOW_MS = 1_000_000_000_000

# A fully-enriched live-style event: all five required real fields present with a
# fresh received_at, clean on-chain, strong analytics -> should reach the end.
_FULL_META = {
    "source": "live-fetch",
    "adapter": "pumpfun",
    "lp_status": "program_custodied",
    "market_cap_sol": 400.0,
    "unique_buyers": 80, "buy_count": 50, "sell_count": 50,
    "chart": "higher_low", "meme_strength": 0.9, "social_organic": 0.8,
    "market_risk_on": True,
    "cluster": {
        "same_source_cluster_pct": 0.02, "fresh_top_wallet_ratio": 0.1,
        "repeat_wallet_ratio": 0.05, "confidence": 0.85, "hops": 2,
        "sampled_holders": 10,
    },
    "received_at": {
        "liquidity_sol": _NOW_MS, "price_sol": _NOW_MS, "lp_status": _NOW_MS,
        "top_holder_pct": _NOW_MS, "same_source_cluster_pct": _NOW_MS,
    },
}


def _event(meta: dict, **token_over) -> MarketEvent:
    tok = dict(mint="Mint111", symbol="WIF", holder_count=None,
               top_holder_pct=0.04, top10_holder_pct=0.18)
    tok.update(token_over)
    return MarketEvent(
        type=EventType.POOL_CREATED,
        token=TokenInfo(**tok),
        pool=PoolInfo(pool_address="Pool1", base_mint="Mint111",
                      liquidity_sol=40.0, lp_burned_pct=None, lp_locked=True,
                      price_sol=1e-6),
        meta=meta,
    )


def _stage_of(event: MarketEvent) -> str:
    cfg = RiskConfig()
    card = score_coin(build_score_inputs(event, event.pool, event.meta), cfg)
    now = _NOW_MS / 1000.0
    report = build_liveness(event, event.pool, event.meta, now).report(now)
    return compute_stage(event, event.pool, event.meta, card, report, cfg.min_liquidity_sol)


def test_stage_order_matches_registry() -> None:
    assert FUNNEL_STAGES[0] == "detected"
    assert FUNNEL_STAGES[-1] == "score_banded"
    assert "liveness_complete" in FUNNEL_STAGES


def test_bare_event_reaches_only_detected() -> None:
    # No pool decode, no analytics.
    ev = MarketEvent(type=EventType.POOL_CREATED,
                     token=TokenInfo(mint="X"), pool=None, meta={})
    assert _stage_of(ev) == "detected"


def test_decoded_but_thin_liquidity_stalls_before_floor() -> None:
    meta = {"received_at": {"liquidity_sol": _NOW_MS, "price_sol": _NOW_MS}}
    ev = _event(meta)
    ev.pool.liquidity_sol = 1.0  # below the 5.0 floor
    assert _stage_of(ev) == "real_liquidity_known"


def test_crossed_floor_but_no_holder_enrichment_stalls() -> None:
    meta = {"received_at": {"liquidity_sol": _NOW_MS, "price_sol": _NOW_MS}}
    # token holder unknown (no live enrichment yet)
    ev = _event(meta, top_holder_pct=None)
    assert _stage_of(ev) == "crossed_floor"


def test_holder_enriched_but_no_cluster_stalls() -> None:
    meta = {"received_at": {"liquidity_sol": _NOW_MS, "price_sol": _NOW_MS,
                            "top_holder_pct": _NOW_MS}}
    ev = _event(meta)
    assert _stage_of(ev) == "holder_enriched"


def test_full_enrichment_reaches_score_banded() -> None:
    ev = _event(dict(_FULL_META))
    assert _stage_of(ev) == "score_banded"


def test_full_enrichment_is_liveness_complete_and_fresh() -> None:
    ev = _event(dict(_FULL_META))
    now = _NOW_MS / 1000.0
    report = build_liveness(ev, ev.pool, ev.meta, now).report(now)
    assert report.complete is True
    assert report.fresh is True
    assert set(REQUIRED_REAL_FIELDS).issubset(set(report.received_at))


def test_missing_holder_keeps_liveness_incomplete_and_paper(tmp_path) -> None:
    meta = dict(_FULL_META)
    meta["received_at"] = {k: v for k, v in meta["received_at"].items()
                           if k != "top_holder_pct"}
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'cw.sqlite'}")
    store = Store(settings.database_url)
    t = Trader(settings=settings, store=store)
    ev = _event(meta, top_holder_pct=None)
    t.handle_event(ev)

    rows = store.load_decisions()
    assert rows[-1]["stage"] in ("crossed_floor", "cluster_confident")
    assert "top_holder_pct" in rows[-1]["missing_fields"]


def test_funnel_report_counts_reached_at_least_each_stage(tmp_path) -> None:
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'cw.sqlite'}")
    store = Store(settings.database_url)
    t = Trader(settings=settings, store=store)

    # One fully-enriched (reaches end), one thin-liquidity (stalls early).
    t.handle_event(_event(dict(_FULL_META), mint="Good1"))
    thin = _event({"received_at": {"liquidity_sol": _NOW_MS, "price_sol": _NOW_MS}},
                  mint="Thin1", top_holder_pct=None)
    thin.pool.liquidity_sol = 1.0
    t.handle_event(thin)

    rep = store.funnel_report()
    # Both were detected; only one crossed the floor.
    assert rep["detected"] == 2
    assert rep["crossed_floor"] == 1
    assert rep["score_banded"] == 1
