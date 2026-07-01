"""Curve-yield observations: append-only persistence + the yield report.

Sprint 02b-pre measures ONE number — what fraction of live launches ever cross
the real-liquidity floor, and how fast. These tests pin the store contract:
observations land in their own append-only table (decisions/funnel untouched)
and yield_report() aggregates honestly, keeping censored observations
(evicted/shutdown — windows that never completed) out of the denominators.
"""

from coinworld.store import Store


def _obs(mint, *, crossed=False, age=None, reason="window_expired", max_liq=0.5,
         migrated=False, polls=3):
    return dict(
        mint=mint,
        bonding_curve=f"curve-{mint}",
        detected_at=1_700_000_000.0,
        polls=polls,
        max_liquidity_sol=max_liq,
        crossed=crossed,
        age_at_cross_s=age,
        migrated=migrated,
        terminal_reason=reason,
        samples=[{"age_s": 20, "liquidity_sol": max_liq}],
    )


def make_store():
    return Store("sqlite:///:memory:")


def test_record_and_report_yield():
    s = make_store()
    s.record_yield(**_obs("m1", crossed=True, age=30, reason="crossed", max_liq=6.0))
    s.record_yield(**_obs("m2", crossed=True, age=90, reason="crossed", max_liq=8.5))
    s.record_yield(**_obs("m3", reason="window_expired", max_liq=1.2))
    s.record_yield(**_obs("m4", reason="migrated", migrated=True, max_liq=4.0))
    s.record_yield(**_obs("m5", reason="shutdown", max_liq=0.3))  # censored

    r = s.yield_report()
    assert r["n_tracked"] == 5
    assert r["n_censored"] == 1          # shutdown window never completed
    assert r["n_completed"] == 4
    assert r["crossed_n"] == 2
    assert r["crossed_pct_of_completed"] == 50.0
    # nearest-rank percentiles over [30, 90]
    assert r["age_at_cross_s"] == {"p25": 30, "p50": 30, "p75": 90}
    assert r["migrated_n"] == 1
    assert r["window_expired_n"] == 1
    assert r["closed_n"] == 0


def test_yield_report_empty_store():
    s = make_store()
    r = s.yield_report()
    assert r["n_tracked"] == 0
    assert r["crossed_n"] == 0
    assert r["crossed_pct_of_completed"] is None  # no denominator -> no fake 0%
    assert r["age_at_cross_s"] is None


def test_yield_rows_do_not_touch_decisions_or_funnel():
    s = make_store()
    s.record_yield(**_obs("m1", crossed=True, age=45, reason="crossed"))
    # The funnel (decisions table) must be completely unaffected.
    assert all(v == 0 for v in s.funnel_report().values())
    assert s.load_decisions() == []


def test_yield_samples_round_trip():
    s = make_store()
    samples = [{"age_s": 20, "liquidity_sol": 0.5}, {"age_s": 40, "liquidity_sol": 5.2}]
    s.record_yield(**{**_obs("m1", crossed=True, age=40, reason="crossed"),
                      "samples": samples})
    rows = s.load_yield_observations()
    assert len(rows) == 1
    assert rows[0]["mint"] == "m1"
    assert rows[0]["samples"] == samples
    assert rows[0]["terminal_reason"] == "crossed"
