"""The LivenessGate spine.

Every input that feeds a trade decision carries a ``received_at`` timestamp.
The :class:`Liveness` collector gathers those stamps and answers, for one
decision, whether the *required real* fields are all present (complete) and
recent (fresh). This is the structure that lets the executor selector refuse to
route a live trade on stale or stubbed data — see :mod:`coinworld.execution`.

The required-field registry is the machine-checkable definition of "real":
a field produced by a stub adapter or arriving null is simply never stamped, so
the decision is marked incomplete and the path stays paper, with the reason
recorded in the decision log.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

# The fields that must be real (non-stub, non-null) before a live trade is even
# considered. Other tracks register their outputs against these names.
REQUIRED_REAL_FIELDS: frozenset[str] = frozenset(
    {
        "liquidity_sol",
        "price_sol",
        "lp_status",
        "top_holder_pct",
        "same_source_cluster_pct",
    }
)

DEFAULT_MAX_STALENESS_S = 30.0


@dataclass
class LivenessReport:
    """A snapshot of a decision's input liveness, suitable for the audit log."""

    complete: bool
    fresh: bool
    missing_fields: list[str]
    stale_fields: list[str]
    received_at: dict[str, float]
    max_staleness_s: float

    def reason(self) -> str:
        """A human-readable explanation, used to build ``execution_mode_reason``."""
        if self.missing_fields:
            return f"liveness incomplete: missing {sorted(self.missing_fields)}"
        if self.stale_fields:
            return (
                f"liveness stale: {sorted(self.stale_fields)} older than "
                f"{self.max_staleness_s:g}s"
            )
        return "liveness complete and fresh"

    def as_dict(self) -> dict:
        return {
            "complete": self.complete,
            "fresh": self.fresh,
            "missing_fields": sorted(self.missing_fields),
            "stale_fields": sorted(self.stale_fields),
            "received_at": dict(self.received_at),
            "max_staleness_s": self.max_staleness_s,
        }


class Liveness:
    """Collects ``received_at`` stamps for one decision's inputs.

    Never fabricates freshness or completeness: a field is only "present" if it
    was explicitly stamped with a real ``received_at``.
    """

    def __init__(self) -> None:
        self._stamps: dict[str, float] = {}

    def stamp(self, field: str, received_at: float) -> None:
        self._stamps[field] = received_at

    def is_complete(self, required: Iterable[str] = REQUIRED_REAL_FIELDS) -> bool:
        return all(f in self._stamps for f in required)

    def is_fresh(
        self, now: float, max_staleness_s: float = DEFAULT_MAX_STALENESS_S
    ) -> bool:
        return all(now - ts <= max_staleness_s for ts in self._stamps.values())

    def report(
        self,
        now: float,
        required: Iterable[str] = REQUIRED_REAL_FIELDS,
        max_staleness_s: float = DEFAULT_MAX_STALENESS_S,
    ) -> LivenessReport:
        required_set = set(required)
        missing = [f for f in required_set if f not in self._stamps]
        stale = [
            f
            for f in required_set
            if f in self._stamps and now - self._stamps[f] > max_staleness_s
        ]
        return LivenessReport(
            complete=not missing,
            fresh=not stale,
            missing_fields=missing,
            stale_fields=stale,
            received_at=dict(self._stamps),
            max_staleness_s=max_staleness_s,
        )
