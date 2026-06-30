from coinworld.models import PoolInfo, RiskLevel, TokenInfo
from coinworld.risk import RiskConfig, evaluate_token


def _good_token() -> TokenInfo:
    return TokenInfo(
        mint="GoodMint11111111111111111111111111111111111",
        symbol="GOOD",
        mint_authority=None,  # renounced
        freeze_authority=None,  # renounced
        metadata_mutable=False,
        holder_count=500,
        top_holder_pct=0.05,
        top10_holder_pct=0.30,
    )


def _good_pool() -> PoolInfo:
    return PoolInfo(
        pool_address="Pool1111111111111111111111111111111111111111",
        base_mint="GoodMint11111111111111111111111111111111111",
        liquidity_sol=60.0,
        lp_burned_pct=1.0,
        price_sol=0.0000001,
    )


def test_clean_token_passes_and_is_safe():
    report = evaluate_token(_good_token(), _good_pool())
    assert report.passed
    assert report.level == RiskLevel.SAFE
    assert report.score > 0.7


def test_active_mint_authority_hard_fails():
    tok = _good_token()
    tok.mint_authority = "SomeAuthority1111111111111111111111111111111"
    report = evaluate_token(tok, _good_pool())
    assert not report.passed
    assert report.level == RiskLevel.DANGER
    assert any("mint authority" in r.lower() for r in report.reasons)


def test_active_freeze_authority_hard_fails():
    tok = _good_token()
    tok.freeze_authority = "Freeze11111111111111111111111111111111111111"
    report = evaluate_token(tok, _good_pool())
    assert not report.passed


def test_thin_liquidity_hard_fails():
    pool = _good_pool()
    pool.liquidity_sol = 1.0  # below 5 SOL floor
    report = evaluate_token(_good_token(), pool)
    assert not report.passed
    assert any("liquidity" in r.lower() for r in report.reasons)


def test_unburned_unlocked_lp_hard_fails():
    pool = _good_pool()
    pool.lp_burned_pct = 0.0
    pool.lp_locked = False
    report = evaluate_token(_good_token(), pool)
    assert not report.passed


def test_whale_concentration_hard_fails():
    tok = _good_token()
    tok.top_holder_pct = 0.5  # one wallet holds half
    report = evaluate_token(tok, _good_pool())
    assert not report.passed


def test_missing_data_is_treated_as_risky_not_safe():
    tok = TokenInfo(mint="Unknown11111111111111111111111111111111111")
    # No pool, no holder data: should not pass.
    report = evaluate_token(tok, None)
    assert not report.passed


def test_locked_not_burned_lp_passes_but_flagged():
    pool = _good_pool()
    pool.lp_burned_pct = 0.0
    pool.lp_locked = True
    report = evaluate_token(_good_token(), pool, RiskConfig())
    assert report.passed
    assert any("locked" in r.lower() for r in report.reasons)
