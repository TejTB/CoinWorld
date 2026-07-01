"""The observation funnel: how far each launch got before it stalled.

Sprint-02a does not calibrate outcomes; it measures whether a live mid-curve
token can reach ``liveness_complete`` on real enrichment, and how rare that is.
Every observed launch is stamped with the *furthest* stage it reached. The
drop-off between stages is the honest denominator 02b needs — "calibration
applies to X% of observed launches" instead of a number pretending to generalize.

The stages are a monotonic pipeline; a launch reaches stage *i* only if every
earlier predicate also held, so the furthest stage is the first failure point.
"""

from __future__ import annotations

from .liveness import LivenessReport
from .models import MarketEvent, PoolInfo
from .scorecard import ScoreCard
from .score_inputs import MIN_CLUSTER_CONFIDENCE

FUNNEL_STAGES: list[str] = [
    "detected",             # an event arrived
    "decoded",              # a pool decode produced a price
    "real_liquidity_known", # real (non-stub) liquidity was stamped
    "crossed_floor",        # liquidity cleared the real-liquidity floor
    "holder_enriched",      # top-holder concentration was computed live
    "cluster_confident",    # the cluster walk returned a confident report
    "liveness_complete",    # all five required real fields present + stamped
    "risk_gate_passed",     # no hard red flag
    "score_banded",         # tradeable band assigned
]


def compute_stage(
    event: MarketEvent,
    pool: PoolInfo | None,
    meta: dict | None,
    card: ScoreCard | None,
    report: LivenessReport,
    min_liquidity_sol: float,
) -> str:
    meta = meta or {}
    received: dict = meta.get("received_at") or {}
    cluster: dict = meta.get("cluster") or {}

    predicates = [
        True,  # detected
        pool is not None and pool.price_sol is not None,  # decoded
        "liquidity_sol" in received,  # real_liquidity_known
        pool is not None and (pool.liquidity_sol or 0.0) >= min_liquidity_sol,  # crossed_floor
        event.token.top_holder_pct is not None and "top_holder_pct" in received,  # holder_enriched
        bool(cluster) and float(cluster.get("confidence", 0.0)) >= MIN_CLUSTER_CONFIDENCE,  # cluster_confident
        report.complete,  # liveness_complete
        card is not None and not card.hard_fail,  # risk_gate_passed
        card is not None and card.tradeable,  # score_banded
    ]

    furthest = FUNNEL_STAGES[0]
    for i, ok in enumerate(predicates):
        if not ok:
            break
        furthest = FUNNEL_STAGES[i]
    return furthest
