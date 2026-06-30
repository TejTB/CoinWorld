from coinworld.prediction_markets import (
    MarketQualityConfig,
    PredictionMarket,
    is_tradeable,
)


def _good_market(**kw) -> PredictionMarket:
    base = dict(
        market_id="m1", question="Will X happen?", outcomes=("yes", "no"),
        liquidity_sol=100.0, spread_pct=0.03, seconds_to_resolution=48 * 3600,
        resolver="trusted-oracle",
    )
    base.update(kw)
    return PredictionMarket(**base)


def test_quality_market_is_tradeable():
    assert is_tradeable(_good_market())


def test_thin_liquidity_rejected():
    assert not is_tradeable(_good_market(liquidity_sol=1.0))


def test_unknown_resolver_rejected():
    assert not is_tradeable(_good_market(resolver=None))


def test_wide_or_unknown_spread_rejected():
    assert not is_tradeable(_good_market(spread_pct=0.5))
    assert not is_tradeable(_good_market(spread_pct=None))


def test_near_resolution_rejected():
    cfg = MarketQualityConfig(min_seconds_to_resolution=3600)
    assert not is_tradeable(_good_market(seconds_to_resolution=60), cfg)
