"""Build the scorecard's ScoreInputs (and a Liveness report) from a normalized
MarketEvent plus the listener's analytics ``meta``.

The mapping is deliberately conservative: anything the listener did not supply
stays at the ScoreInputs default, which the scorecard already treats on the
danger side (unknown narrative/social score 0; unknown cluster is penalised).

A cluster report is only trusted when its ``confidence`` clears
``MIN_CLUSTER_CONFIDENCE``. A sparse or rate-limited graph yields a low
confidence, and we then pass the cluster fields through as *unknown* (None)
rather than handing the scorecard a clean-looking number we can't stand behind.
"""

from __future__ import annotations

from .liveness import REQUIRED_REAL_FIELDS, Liveness
from .models import MarketEvent, PoolInfo
from .scorecard import ChartStructure, ScoreInputs

# Below this, a cluster report is treated as unknown (raises conservatism).
MIN_CLUSTER_CONFIDENCE = 0.4


def _parse_chart(value: object) -> ChartStructure:
    if isinstance(value, ChartStructure):
        return value
    if isinstance(value, str):
        try:
            return ChartStructure(value)
        except ValueError:
            return ChartStructure.UNKNOWN
    return ChartStructure.UNKNOWN


def build_score_inputs(
    event: MarketEvent,
    pool: PoolInfo | None = None,
    meta: dict | None = None,
) -> ScoreInputs:
    meta = meta or {}
    pool = pool if pool is not None else event.pool

    cluster = meta.get("cluster") or {}
    confidence = float(cluster.get("confidence", 0.0))
    cluster_ok = bool(cluster) and confidence >= MIN_CLUSTER_CONFIDENCE

    return ScoreInputs(
        token=event.token,
        pool=pool,
        market_cap_sol=meta.get("market_cap_sol"),
        unique_buyers=meta.get("unique_buyers"),
        buy_count=meta.get("buy_count"),
        sell_count=meta.get("sell_count"),
        repeat_wallet_ratio=(
            cluster.get("repeat_wallet_ratio")
            if cluster_ok
            else meta.get("repeat_wallet_ratio")
        ),
        same_source_cluster_pct=(
            cluster.get("same_source_cluster_pct") if cluster_ok else None
        ),
        deployer_selling=meta.get("deployer_selling"),
        fresh_top_wallet_ratio=(
            cluster.get("fresh_top_wallet_ratio") if cluster_ok else None
        ),
        chart=_parse_chart(meta.get("chart")),
        meme_strength=meta.get("meme_strength"),
        social_organic=meta.get("social_organic"),
        market_risk_on=meta.get("market_risk_on"),
    )


def _to_seconds(ts: float) -> float:
    # The listener stamps epoch milliseconds; the engine reasons in seconds.
    return ts / 1000.0 if ts > 1e12 else ts


def build_liveness(
    event: MarketEvent,
    pool: PoolInfo | None,
    meta: dict | None,
    now: float,
) -> Liveness:
    """Stamp a Liveness from the per-field ``received_at`` the listener attached.

    A required field is only ever stamped when the listener tagged it with a
    real ``received_at`` *and* the corresponding value is actually present.
    Synthetic/backtest events carry no ``received_at``, so they are never
    "complete" — which correctly keeps them on the paper path.
    """
    meta = meta or {}
    received: dict = meta.get("received_at") or {}
    live = Liveness()

    present = _present_required_fields(event, pool, meta)
    for field in REQUIRED_REAL_FIELDS:
        ts = received.get(field)
        if ts is not None and field in present:
            live.stamp(field, _to_seconds(float(ts)))
    return live


def _present_required_fields(
    event: MarketEvent, pool: PoolInfo | None, meta: dict
) -> set[str]:
    present: set[str] = set()
    if pool is not None and pool.liquidity_sol:
        present.add("liquidity_sol")
    if pool is not None and pool.price_sol is not None:
        present.add("price_sol")
    if pool is not None and (
        pool.lp_burned_pct is not None or pool.lp_locked is not None
    ):
        present.add("lp_status")
    if event.token.top_holder_pct is not None:
        present.add("top_holder_pct")
    cluster = meta.get("cluster") or {}
    if cluster and float(cluster.get("confidence", 0.0)) >= MIN_CLUSTER_CONFIDENCE:
        present.add("same_source_cluster_pct")
    return present
