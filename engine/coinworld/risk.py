"""Rug-risk filter for memecoins.

This is the most important defensive layer in the bot. Most memecoins are
designed to extract money; the cheapest way to make money is to *not buy the
obvious traps*. Every check is conservative: missing/unverifiable data counts
against the token, never for it.

The filter is intentionally a pure function of the data the listener provides
plus a `RiskConfig`. No network calls happen here, which makes it fully
unit-testable and backtestable.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .models import PoolInfo, RiskLevel, RiskReport, TokenInfo


@dataclass(frozen=True)
class RiskConfig:
    # Liquidity depth: thin pools are easy to rug and brutal on slippage.
    min_liquidity_sol: float = 5.0
    # LP must be mostly burned OR locked to clear the hard gate.
    min_lp_burned_pct: float = 0.9
    # Holder concentration: one whale can dump the whole market.
    max_top_holder_pct: float = 0.20
    max_top10_holder_pct: float = 0.50
    min_holder_count: int = 30
    # Authorities that, if still active, allow minting/freezing — hard fails.
    require_mint_renounced: bool = True
    require_freeze_renounced: bool = True
    # Weights for the soft score (need not sum to 1; normalized internally).
    weights: dict = field(
        default_factory=lambda: {
            "liquidity": 0.25,
            "lp": 0.25,
            "authorities": 0.20,
            "concentration": 0.20,
            "holders": 0.10,
        }
    )


def _clamp01(x: float) -> float:
    return max(0.0, min(1.0, x))


def evaluate_token(
    token: TokenInfo, pool: PoolInfo | None, cfg: RiskConfig | None = None
) -> RiskReport:
    """Return a RiskReport. `passed=False` means: do not trade, period.

    Hard gates (any one fails -> passed=False, level=DANGER):
      * mint authority still active (can inflate supply)
      * freeze authority still active (can freeze your tokens — honeypot)
      * liquidity below floor
      * LP neither burned nor locked
      * a single holder controls too much supply
    Soft score (0..1) ranks the survivors so the strategy can prefer the best.
    """
    cfg = cfg or RiskConfig()
    reasons: list[str] = []
    hard_fail = False

    # ---- Authorities -------------------------------------------------------
    auth_score = 1.0
    if token.mint_authority is not None:
        auth_score -= 0.6
        if cfg.require_mint_renounced:
            hard_fail = True
            reasons.append("mint authority NOT renounced (supply can be inflated)")
        else:
            reasons.append("mint authority not renounced")
    if token.freeze_authority is not None:
        auth_score -= 0.6
        if cfg.require_freeze_renounced:
            hard_fail = True
            reasons.append("freeze authority NOT renounced (tokens can be frozen)")
        else:
            reasons.append("freeze authority not renounced")
    if token.metadata_mutable:
        auth_score -= 0.2
        reasons.append("metadata is mutable")
    auth_score = _clamp01(auth_score)

    # ---- Liquidity ---------------------------------------------------------
    liq = pool.liquidity_sol if pool else 0.0
    if liq < cfg.min_liquidity_sol:
        hard_fail = True
        reasons.append(
            f"liquidity {liq:.2f} SOL below floor {cfg.min_liquidity_sol:.2f} SOL"
        )
    # Diminishing-returns score: floor -> 0, 10x floor -> ~1.
    liq_score = _clamp01(liq / (cfg.min_liquidity_sol * 10.0)) if liq > 0 else 0.0

    # ---- LP burned / locked ------------------------------------------------
    lp_burned = pool.lp_burned_pct if (pool and pool.lp_burned_pct is not None) else 0.0
    lp_locked = bool(pool and pool.lp_locked)
    if lp_burned >= cfg.min_lp_burned_pct:
        lp_score = 1.0
    elif lp_locked:
        lp_score = 0.8
        reasons.append("LP locked (not burned) — depends on lock duration")
    else:
        hard_fail = True
        lp_score = _clamp01(lp_burned)
        reasons.append(
            f"LP not burned/locked (burned {lp_burned*100:.0f}%, "
            f"need {cfg.min_lp_burned_pct*100:.0f}%)"
        )

    # ---- Holder concentration ---------------------------------------------
    conc_score = 1.0
    top = token.top_holder_pct
    top10 = token.top10_holder_pct
    if top is not None:
        if top > cfg.max_top_holder_pct:
            hard_fail = True
            reasons.append(
                f"top holder controls {top*100:.0f}% (max {cfg.max_top_holder_pct*100:.0f}%)"
            )
        conc_score -= _clamp01(top / max(cfg.max_top_holder_pct, 1e-9)) * 0.5
    else:
        conc_score -= 0.3
        reasons.append("top-holder share unknown")
    if top10 is not None and top10 > cfg.max_top10_holder_pct:
        reasons.append(
            f"top-10 hold {top10*100:.0f}% (max {cfg.max_top10_holder_pct*100:.0f}%)"
        )
        conc_score -= 0.3
    conc_score = _clamp01(conc_score)

    # ---- Holder count ------------------------------------------------------
    hc = token.holder_count
    if hc is not None and hc < cfg.min_holder_count:
        reasons.append(f"only {hc} holders (min {cfg.min_holder_count})")
        holder_score = _clamp01(hc / cfg.min_holder_count)
    elif hc is None:
        holder_score = 0.5
        reasons.append("holder count unknown")
    else:
        holder_score = 1.0

    # ---- Weighted soft score ----------------------------------------------
    w = cfg.weights
    wsum = sum(w.values()) or 1.0
    score = (
        w["liquidity"] * liq_score
        + w["lp"] * lp_score
        + w["authorities"] * auth_score
        + w["concentration"] * conc_score
        + w["holders"] * holder_score
    ) / wsum
    score = _clamp01(score)

    if hard_fail:
        level = RiskLevel.DANGER
        passed = False
    elif score >= 0.7:
        level = RiskLevel.SAFE
        passed = True
    else:
        level = RiskLevel.CAUTION
        passed = True

    if not reasons:
        reasons.append("no risk flags raised")

    return RiskReport(
        mint=token.mint, level=level, score=round(score, 4), passed=passed, reasons=reasons
    )
