from coinworld.models import PoolInfo, TokenInfo
from coinworld.scorecard import (
    BAND_SIZE_MULTIPLIER,
    Band,
    ChartStructure,
    ScoreInputs,
    score_coin,
)


def _clean_token(**kw) -> TokenInfo:
    base = dict(
        mint="Aplus11111111111111111111111111111111111111",
        symbol="APLUS", mint_authority=None, freeze_authority=None,
        metadata_mutable=False, holder_count=260, top_holder_pct=0.032,
        top10_holder_pct=0.22,
    )
    base.update(kw)
    return TokenInfo(**base)


def _clean_pool(**kw) -> PoolInfo:
    base = dict(
        pool_address="pool-aplus", base_mint="Aplus11111111111111111111111111111111111111",
        liquidity_sol=90.0, lp_burned_pct=1.0, price_sol=0.0001,
    )
    base.update(kw)
    return PoolInfo(**base)


def _aplus_inputs() -> ScoreInputs:
    # Mirrors the framework's "ideal A+ trade example".
    return ScoreInputs(
        token=_clean_token(),
        pool=_clean_pool(),
        market_cap_sol=500.0,  # ratio = 90/500 = 18% > 15% target
        unique_buyers=180,
        buy_count=200,
        sell_count=40,
        repeat_wallet_ratio=0.05,
        same_source_cluster_pct=0.03,
        deployer_selling=False,
        fresh_top_wallet_ratio=0.1,
        chart=ChartStructure.HIGHER_LOW,
        meme_strength=0.9,
        social_organic=0.8,
        market_risk_on=True,
    )


def test_aplus_setup_reaches_top_band():
    card = score_coin(_aplus_inputs())
    assert card.tradeable
    assert card.band in (Band.A_PLUS, Band.GOOD)
    assert card.total >= 80


def test_active_mint_authority_is_hard_no_trade_regardless_of_score():
    inp = _aplus_inputs()
    inp.token.mint_authority = "Mint1111111111111111111111111111111111111111"
    card = score_coin(inp)
    assert card.hard_fail
    assert card.band == Band.NO_TRADE
    assert not card.tradeable


def test_deployer_selling_is_hard_no_trade():
    inp = _aplus_inputs()
    inp.deployer_selling = True
    card = score_coin(inp)
    assert card.hard_fail
    assert any("deployer" in f.lower() for f in card.red_flags)


def test_missing_narrative_caps_the_score_below_aplus():
    inp = _aplus_inputs()
    inp.meme_strength = None
    inp.social_organic = None
    card = score_coin(inp)
    # Narrative(15) + social(5) = 20 points unreachable => can't be A+.
    assert card.total < 85
    assert any("narrative" in n.lower() for n in card.notes)


def test_same_source_cluster_flags_and_lowers_score():
    clean = score_coin(_aplus_inputs()).total
    inp = _aplus_inputs()
    inp.same_source_cluster_pct = 0.4
    card = score_coin(inp)
    assert card.total < clean
    assert any("cluster" in f.lower() for f in card.red_flags)


def test_vertical_chart_scores_worse_than_higher_low():
    hl = score_coin(_aplus_inputs()).total
    inp = _aplus_inputs()
    inp.chart = ChartStructure.VERTICAL
    assert score_coin(inp).total < hl


def test_band_size_multiplier_monotonic():
    assert (
        BAND_SIZE_MULTIPLIER[Band.A_PLUS]
        > BAND_SIZE_MULTIPLIER[Band.GOOD]
        > BAND_SIZE_MULTIPLIER[Band.SMALL]
        >= BAND_SIZE_MULTIPLIER[Band.AVOID]
        == 0.0
    )


def test_breakdown_sums_to_total_and_respects_caps():
    card = score_coin(_aplus_inputs())
    assert abs(sum(card.breakdown.values()) - card.total) < 1e-6
    assert card.total <= 100.0
