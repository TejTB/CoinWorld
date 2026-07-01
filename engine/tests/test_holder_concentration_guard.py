"""Acceptance Test C (engine side) — the bonding-curve reserve trap.

Pre-migration, the bonding-curve PDA's associated token account holds all unsold
supply, so `getTokenLargestAccounts` returns it as the #1 "holder" at ~85%. Taken
naively, EVERY mid-curve token looks maximally concentrated and hard-fails the
concentration gate — you'd reject the whole cohort and it would look like "no
candidates," not a bug. The listener's exclusion filter must drop that account
before computing concentration.

This mirrors test_virtual_reserve_liquidity_guard.py: it pins both halves — the
trap value (curve included) hard-fails, the truthful value (curve excluded)
passes — so the exclusion is load-bearing, not cosmetic. The numbers match
Acceptance Test C in the listener (services/listener/.../holderEnrichment.test.ts):
curve ATA 850M/1000M supply, largest real wallet 20M/1000M.
"""

from __future__ import annotations

from coinworld.models import PoolInfo, TokenInfo
from coinworld.risk import RiskConfig, evaluate_token

# From the shared Test-C topology (share of total supply = 1e9).
TOP_HOLDER_IF_CURVE_INCLUDED = 850_000_000 / 1_000_000_000  # 0.85 (the trap)
TOP_HOLDER_AFTER_EXCLUSION = 20_000_000 / 1_000_000_000     # 0.02 (the truth)


def _token(top_holder_pct: float) -> TokenInfo:
    return TokenInfo(
        mint="JBhYL7gKFzsBj2mLyDNpH86xKPFtUpfQmXi7jHhupump",
        top_holder_pct=top_holder_pct,
        top10_holder_pct=0.10,
        holder_count=None,  # not fabricated
    )


def _pool() -> PoolInfo:
    # Above the liquidity floor with LP locked so ONLY concentration is variable.
    return PoolInfo(
        pool_address="curve", base_mint="JBhYL7gKFzsBj2mLyDNpH86xKPFtUpfQmXi7jHhupump",
        liquidity_sol=40.0, lp_locked=True, price_sol=1e-6,
    )


def test_curve_included_top_holder_is_the_trap_value() -> None:
    assert TOP_HOLDER_IF_CURVE_INCLUDED > 0.8
    assert TOP_HOLDER_AFTER_EXCLUSION < 0.05


def test_curve_included_concentration_hard_fails() -> None:
    cfg = RiskConfig()  # max_top_holder_pct = 0.20
    report = evaluate_token(_token(TOP_HOLDER_IF_CURVE_INCLUDED), _pool(), cfg)
    assert report.passed is False
    assert any(
        "top holder" in r.lower() for r in report.reasons
    ), report.reasons


def test_curve_excluded_concentration_passes() -> None:
    cfg = RiskConfig()
    report = evaluate_token(_token(TOP_HOLDER_AFTER_EXCLUSION), _pool(), cfg)
    assert report.passed is True
    assert not any(
        "top holder controls" in r.lower() for r in report.reasons
    ), report.reasons
