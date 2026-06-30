"""Acceptance Test B (engine side) — the virtual-reserve liquidity trap.

A fresh pump.fun curve has large VIRTUAL quote reserves (~30 SOL) but ~0 REAL
quote reserves. The adapter must surface real depth; if it ever surfaced the
virtual figure, a brand-new rug would look ~30-SOL deep and sail through the risk
filter. This test pins both halves: the truthful (real) liquidity is rejected on
the liquidity floor, and the trap (virtual) liquidity would have passed it — so
the distinction is load-bearing, not cosmetic.
"""

from __future__ import annotations

import json
from pathlib import Path

from coinworld.models import PoolInfo, TokenInfo
from coinworld.risk import RiskConfig, evaluate_token

FIXTURE = (
    Path(__file__).parent / "fixtures" / "pumpfun_bonding_curve_premigration.json"
)


def _reserves() -> tuple[float, float]:
    dec = json.loads(FIXTURE.read_text())["decoded"]
    real_sol = dec["real_quote_reserves"] / 1e9  # ~1.157e-6
    virtual_sol = dec["virtual_quote_reserves"] / 1e9  # ~30.0
    return real_sol, virtual_sol


def _token() -> TokenInfo:
    return TokenInfo(mint="JBhYL7gKFzsBj2mLyDNpH86xKPFtUpfQmXi7jHhupump")


def _pool(liquidity_sol: float) -> PoolInfo:
    # lp_locked True so the ONLY failing gate under test is liquidity, isolating it.
    return PoolInfo(
        pool_address="aBa1mXjQ5ToPPRUF5SSM1WFeXGfFNPH4DrBUig5jWWw",
        base_mint="JBhYL7gKFzsBj2mLyDNpH86xKPFtUpfQmXi7jHhupump",
        liquidity_sol=liquidity_sol,
        lp_locked=True,
        price_sol=2.7958995631360026e-08,
    )


def test_real_reserves_are_near_zero_and_virtual_are_large() -> None:
    real_sol, virtual_sol = _reserves()
    assert real_sol < 1e-3          # truthful depth: ~0
    assert virtual_sol > 29.0       # the trap value: ~30 SOL


def test_real_liquidity_is_rejected_on_the_liquidity_floor() -> None:
    real_sol, _ = _reserves()
    cfg = RiskConfig()  # min_liquidity_sol = 5.0
    report = evaluate_token(_token(), _pool(real_sol), cfg)
    assert report.passed is False
    assert any(
        "liquidity" in r.lower() and "below floor" in r.lower() for r in report.reasons
    ), report.reasons


def test_virtual_liquidity_would_have_slipped_through_the_floor() -> None:
    """Proves the bug's impact: had the adapter surfaced the ~30 SOL virtual
    figure, the liquidity floor would NOT have caught it. This is exactly why
    liquidity_sol must come from real reserves only."""
    _, virtual_sol = _reserves()
    cfg = RiskConfig()
    report = evaluate_token(_token(), _pool(virtual_sol), cfg)
    # The liquidity gate specifically would not fire on the virtual figure.
    assert not any(
        "liquidity" in r.lower() and "below floor" in r.lower() for r in report.reasons
    ), report.reasons
