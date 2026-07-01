"""Track 0 — LivenessGate spine.

The Liveness collector stamps a ``received_at`` per input field and answers two
questions about a decision's inputs: are all *required real* fields present
(complete), and are they recent enough (fresh). The required-field registry is
the machine-checkable definition of "real" — any field produced by a stub
adapter or arriving null is simply never stamped, so the path is incomplete.
"""

from __future__ import annotations

from coinworld.liveness import REQUIRED_REAL_FIELDS, Liveness


def _stamp_all(live: Liveness, now: float) -> None:
    for f in REQUIRED_REAL_FIELDS:
        live.stamp(f, now)


def test_all_required_fields_stamped_is_complete() -> None:
    live = Liveness()
    _stamp_all(live, now=100.0)
    assert live.is_complete(REQUIRED_REAL_FIELDS) is True


def test_missing_one_required_field_is_incomplete_and_reported() -> None:
    live = Liveness()
    _stamp_all(live, now=100.0)
    # Drop the marquee cluster field: it was never produced.
    live = Liveness()
    for f in REQUIRED_REAL_FIELDS - {"same_source_cluster_pct"}:
        live.stamp(f, 100.0)

    assert live.is_complete(REQUIRED_REAL_FIELDS) is False
    report = live.report(now=100.0)
    assert report.complete is False
    assert "same_source_cluster_pct" in report.missing_fields


def test_fresh_when_all_stamps_within_window() -> None:
    live = Liveness()
    _stamp_all(live, now=100.0)
    assert live.is_fresh(now=110.0, max_staleness_s=30.0) is True


def test_stale_required_field_is_not_fresh_and_reported() -> None:
    live = Liveness()
    _stamp_all(live, now=100.0)
    # price_sol arrived long ago relative to "now".
    live.stamp("price_sol", 10.0)

    report = live.report(now=100.0, max_staleness_s=30.0)
    assert report.fresh is False
    assert "price_sol" in report.stale_fields
    # Completeness is independent of freshness.
    assert report.complete is True


def test_report_carries_received_at_map() -> None:
    live = Liveness()
    live.stamp("price_sol", 42.0)
    report = live.report(now=50.0)
    assert report.received_at["price_sol"] == 42.0


def test_report_reason_explains_why() -> None:
    incomplete = Liveness().report(now=0.0)
    assert "incomplete" in incomplete.reason().lower()
