"""Track 1 — build_score_inputs maps a MarketEvent + listener meta into the
ScoreInputs the scorecard consumes. Unknowns stay on the conservative (danger)
side, and a low-confidence cluster report is dropped rather than trusted.
"""

from __future__ import annotations

from coinworld.models import EventType, MarketEvent, PoolInfo, TokenInfo
from coinworld.scorecard import Band, ChartStructure, score_coin
from coinworld.score_inputs import build_score_inputs


def _clean_event(meta: dict | None = None) -> MarketEvent:
    return MarketEvent(
        type=EventType.POOL_CREATED,
        token=TokenInfo(
            mint="Mint111",
            holder_count=500,
            top_holder_pct=0.02,
            top10_holder_pct=0.2,
        ),
        pool=PoolInfo(
            pool_address="Pool111",
            base_mint="Mint111",
            liquidity_sol=60.0,
            lp_burned_pct=1.0,
            price_sol=1e-6,
        ),
        meta=meta or {},
    )


def test_token_and_pool_pass_through() -> None:
    ev = _clean_event()
    inp = build_score_inputs(ev, ev.pool, ev.meta)
    assert inp.token is ev.token
    assert inp.pool is ev.pool


def test_empty_meta_yields_conservative_defaults() -> None:
    ev = _clean_event(meta={})
    inp = build_score_inputs(ev, ev.pool, ev.meta)
    # Narrative/social unknown; cluster unknown; chart unknown.
    assert inp.meme_strength is None
    assert inp.social_organic is None
    assert inp.same_source_cluster_pct is None
    assert inp.chart == ChartStructure.UNKNOWN


def test_meta_maps_analytics_fields() -> None:
    ev = _clean_event(
        meta={
            "market_cap_sol": 300.0,
            "unique_buyers": 90,
            "buy_count": 50,
            "sell_count": 50,
            "chart": "higher_low",
            "meme_strength": 0.8,
            "social_organic": 0.7,
            "market_risk_on": True,
        }
    )
    inp = build_score_inputs(ev, ev.pool, ev.meta)
    assert inp.market_cap_sol == 300.0
    assert inp.unique_buyers == 90
    assert inp.chart == ChartStructure.HIGHER_LOW
    assert inp.meme_strength == 0.8
    assert inp.market_risk_on is True


def test_low_confidence_cluster_is_dropped_to_unknown() -> None:
    ev = _clean_event(
        meta={
            "cluster": {
                "same_source_cluster_pct": 0.05,
                "fresh_top_wallet_ratio": 0.1,
                "repeat_wallet_ratio": 0.1,
                "confidence": 0.2,  # below threshold — do not trust
            }
        }
    )
    inp = build_score_inputs(ev, ev.pool, ev.meta)
    # A clean-looking 5% from a sparse graph must NOT be passed as fact.
    assert inp.same_source_cluster_pct is None
    assert inp.fresh_top_wallet_ratio is None


def test_high_confidence_cluster_is_used() -> None:
    ev = _clean_event(
        meta={
            "cluster": {
                "same_source_cluster_pct": 0.42,
                "fresh_top_wallet_ratio": 0.3,
                "repeat_wallet_ratio": 0.2,
                "confidence": 0.9,
            }
        }
    )
    inp = build_score_inputs(ev, ev.pool, ev.meta)
    assert inp.same_source_cluster_pct == 0.42
    assert inp.fresh_top_wallet_ratio == 0.3
    assert inp.repeat_wallet_ratio == 0.2


def test_automated_only_inputs_cannot_reach_a_plus() -> None:
    """Even pristine on-chain + good cluster, with NO narrative/social supplied,
    must stay below the A+ band. You cannot size up on a coin you can't fully
    assess — the conservative cap from the scorecard design holds end-to-end."""
    ev = _clean_event(
        meta={
            "market_cap_sol": 300.0,
            "unique_buyers": 95,
            "buy_count": 50,
            "sell_count": 50,
            "chart": "higher_low",
            "market_risk_on": True,
            "cluster": {
                "same_source_cluster_pct": 0.0,
                "fresh_top_wallet_ratio": 0.0,
                "repeat_wallet_ratio": 0.0,
                "confidence": 0.95,
            },
            # meme_strength / social_organic deliberately absent.
        }
    )
    card = score_coin(build_score_inputs(ev, ev.pool, ev.meta))
    assert card.band != Band.A_PLUS
