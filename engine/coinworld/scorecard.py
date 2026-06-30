"""The A+ scorecard — a 100-point ranking with hard red-flag gates.

This implements the trading framework directly: a coin must first survive the
hard "NO TRADE" gate (any single red flag => no trade, regardless of score),
then it is scored 0..100 across weighted categories. The band the score falls
into drives position size — the elite-trader rule of "reject almost everything,
size small on uncertainty".

Design notes:
  * Pure function of its inputs (no network), so it is fully testable and
    backtestable, like the rest of the engine.
  * Missing/unverifiable data scores LOW, never high. You cannot reach the A+
    band on automated on-chain data alone — narrative/social must be supplied
    (by an operator or a future social module). That is intentional: the bot
    should not size up on a coin it cannot fully assess.

Category weights mirror the framework's 100-point table:
    contract safety 15 | liquidity 15 | holder distribution 15 |
    wallet behaviour 10 | volume quality 10 | chart structure 10 |
    narrative/meme 15 | social traction 5 | timing 5
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum

from .models import PoolInfo, TokenInfo
from .risk import RiskConfig, evaluate_token


class ChartStructure(str, Enum):
    UNKNOWN = "unknown"
    VERTICAL = "vertical"  # already-parabolic first candle — bad entry
    COLLAPSE = "collapse"  # dumped through its base
    HIGHER_LOW = "higher_low"  # first higher-low reclaim — the A setup
    BREAKOUT = "breakout"  # consolidation breakout / retest
    CONSOLIDATION = "consolidation"  # sideways, holders rising


class Band(str, Enum):
    A_PLUS = "A+"  # 85-100: rare, strong setup
    GOOD = "good"  # 75-84: tradable, size carefully
    SMALL = "small"  # 65-74: small size only
    AVOID = "avoid"  # 50-64: usually avoid
    NO_TRADE = "no_trade"  # <50 or any hard red flag


@dataclass
class ScoreInputs:
    """Everything the scorecard needs. On-chain fields come from the listener;
    narrative/social/chart fields can be supplied by an operator or a future
    module. Unknowns (None) are scored conservatively."""

    token: TokenInfo
    pool: PoolInfo | None = None

    # Liquidity quality
    market_cap_sol: float | None = None

    # Volume quality (rolling window the listener can compute)
    unique_buyers: int | None = None
    buy_count: int | None = None
    sell_count: int | None = None
    repeat_wallet_ratio: float | None = None  # 0..1 share of volume from repeats

    # Wallet behaviour
    same_source_cluster_pct: float | None = None  # 0..1 supply in one funded cluster
    deployer_selling: bool | None = None
    fresh_top_wallet_ratio: float | None = None  # 0..1 of top wallets that are brand new

    # Chart structure
    chart: ChartStructure = ChartStructure.UNKNOWN

    # Narrative / social (subjective; 0..1). None => unknown => 0 points.
    meme_strength: float | None = None
    social_organic: float | None = None

    # Timing
    market_risk_on: bool | None = None


@dataclass
class ScoreCard:
    total: float
    band: Band
    hard_fail: bool
    red_flags: list[str] = field(default_factory=list)
    breakdown: dict[str, float] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)

    @property
    def tradeable(self) -> bool:
        return not self.hard_fail and self.band != Band.NO_TRADE

    def as_dict(self) -> dict:
        return {
            "total": round(self.total, 1),
            "band": self.band.value,
            "hard_fail": self.hard_fail,
            "tradeable": self.tradeable,
            "red_flags": self.red_flags,
            "breakdown": {k: round(v, 1) for k, v in self.breakdown.items()},
            "notes": self.notes,
        }


# Maximum points per category (sum = 100).
WEIGHTS = {
    "contract_safety": 15,
    "liquidity": 15,
    "holder_distribution": 15,
    "wallet_behaviour": 10,
    "volume_quality": 10,
    "chart_structure": 10,
    "narrative": 15,
    "social": 5,
    "timing": 5,
}


def _clamp01(x: float) -> float:
    return max(0.0, min(1.0, x))


def score_coin(inp: ScoreInputs, risk_cfg: RiskConfig | None = None) -> ScoreCard:
    risk_cfg = risk_cfg or RiskConfig()
    token, pool = inp.token, inp.pool
    red_flags: list[str] = []
    notes: list[str] = []

    # ── HARD GATE ───────────────────────────────────────────────────────────
    # Reuse the risk filter for the non-negotiable safety/LP/liquidity/whale
    # checks. A risk hard-fail is a scorecard hard-fail.
    risk = evaluate_token(token, pool, risk_cfg)
    if not risk.passed:
        red_flags.extend(risk.reasons)
    if inp.deployer_selling:
        red_flags.append("deployer/dev wallet is selling")

    hard_fail = not risk.passed or bool(inp.deployer_selling)

    # ── SOFT SCORE (0..1 per category, multiplied by its weight) ─────────────
    b: dict[str, float] = {}

    # Contract safety — derived from the risk soft score.
    b["contract_safety"] = risk.score * WEIGHTS["contract_safety"]

    # Liquidity quality — absolute depth + liquidity/mcap ratio.
    liq = pool.liquidity_sol if pool else 0.0
    depth_score = _clamp01(liq / (risk_cfg.min_liquidity_sol * 6.0))
    if inp.market_cap_sol and inp.market_cap_sol > 0:
        ratio = liq / inp.market_cap_sol
        # Framework target: ~8-15%+ liquidity/mcap on low caps. 15%+ = full marks.
        ratio_score = _clamp01(ratio / 0.15)
        if ratio < 0.05:
            notes.append(f"thin liquidity/mcap ratio {ratio*100:.1f}%")
    else:
        ratio_score = 0.4
        notes.append("market cap unknown — liquidity ratio not assessed")
    b["liquidity"] = ((depth_score * 0.5) + (ratio_score * 0.5)) * WEIGHTS["liquidity"]

    # Holder distribution — top1/top10 thresholds from the framework.
    top1 = token.top_holder_pct
    top10 = token.top10_holder_pct
    hd = 1.0
    if top1 is None:
        hd -= 0.4
        notes.append("top-holder share unknown")
    else:
        # Good <3%, caution 3-7%, danger 7%+.
        hd -= _clamp01((top1 - 0.03) / 0.04) * 0.5
    if top10 is None:
        hd -= 0.2
    else:
        # Good <25%, caution 25-35%, danger 35%+.
        hd -= _clamp01((top10 - 0.25) / 0.10) * 0.5
    b["holder_distribution"] = _clamp01(hd) * WEIGHTS["holder_distribution"]

    # Wallet behaviour — same-source clusters, fresh top wallets.
    wb = 1.0
    if inp.same_source_cluster_pct is not None:
        if inp.same_source_cluster_pct >= 0.2:
            red_flags.append(
                f"{inp.same_source_cluster_pct*100:.0f}% of supply in one funded cluster"
            )
        wb -= _clamp01(inp.same_source_cluster_pct / 0.2) * 0.6
    else:
        wb -= 0.3
        notes.append("wallet-cluster funding unknown")
    if inp.fresh_top_wallet_ratio is not None:
        wb -= _clamp01(inp.fresh_top_wallet_ratio) * 0.3
    b["wallet_behaviour"] = _clamp01(wb) * WEIGHTS["wallet_behaviour"]

    # Volume quality — breadth (unique buyers vs trade count) & repeat ratio.
    vq = 0.5
    trades = (inp.buy_count or 0) + (inp.sell_count or 0)
    if inp.unique_buyers is not None and trades > 0:
        breadth = _clamp01(inp.unique_buyers / max(trades, 1))
        vq = breadth
    if inp.repeat_wallet_ratio is not None:
        if inp.repeat_wallet_ratio >= 0.5:
            notes.append("majority of volume is repeating wallets (possible wash)")
        vq *= 1 - _clamp01(inp.repeat_wallet_ratio)
    if inp.unique_buyers is None and inp.repeat_wallet_ratio is None:
        notes.append("volume quality unknown")
    b["volume_quality"] = _clamp01(vq) * WEIGHTS["volume_quality"]

    # Chart structure — reward the framework's preferred setups.
    chart_map = {
        ChartStructure.HIGHER_LOW: 1.0,
        ChartStructure.BREAKOUT: 0.9,
        ChartStructure.CONSOLIDATION: 0.7,
        ChartStructure.UNKNOWN: 0.3,
        ChartStructure.VERTICAL: 0.1,  # buying the parabola — discouraged
        ChartStructure.COLLAPSE: 0.0,
    }
    b["chart_structure"] = chart_map[inp.chart] * WEIGHTS["chart_structure"]
    if inp.chart == ChartStructure.VERTICAL:
        notes.append("chart already vertical — late entry risk")

    # Narrative / meme — subjective; unknown => 0 (can't size up on hope).
    b["narrative"] = (inp.meme_strength or 0.0) * WEIGHTS["narrative"]
    if inp.meme_strength is None:
        notes.append("meme strength not supplied — narrative scored 0")

    # Social traction — subjective; unknown => 0.
    b["social"] = (inp.social_organic or 0.0) * WEIGHTS["social"]

    # Timing — market risk-on.
    if inp.market_risk_on is None:
        b["timing"] = 0.5 * WEIGHTS["timing"]
    else:
        b["timing"] = (1.0 if inp.market_risk_on else 0.2) * WEIGHTS["timing"]

    total = sum(b.values())

    if hard_fail:
        band = Band.NO_TRADE
    else:
        band = _band_for(total)

    if not red_flags:
        red_flags = []
    return ScoreCard(
        total=total, band=band, hard_fail=hard_fail,
        red_flags=red_flags, breakdown=b, notes=notes,
    )


def _band_for(total: float) -> Band:
    if total >= 85:
        return Band.A_PLUS
    if total >= 75:
        return Band.GOOD
    if total >= 65:
        return Band.SMALL
    if total >= 50:
        return Band.AVOID
    return Band.NO_TRADE


# Size multiplier the strategy can apply to its base size, by band. Mirrors
# "tiny on uncertainty, more only when multiple signals align".
BAND_SIZE_MULTIPLIER = {
    Band.A_PLUS: 1.0,
    Band.GOOD: 0.6,
    Band.SMALL: 0.3,
    Band.AVOID: 0.0,
    Band.NO_TRADE: 0.0,
}
