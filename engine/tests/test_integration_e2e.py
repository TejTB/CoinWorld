"""Phase 2 integration — a real captured pump.fun launch flows through the whole
engine path: a real pool decode (loaded from the live-captured fixture the
listener's adapter produces) -> build_score_inputs -> score_coin -> a persisted
decision with the full scorecard breakdown -> survives a process restart.

The captured bonding curve is a brand-new launch with ~0 real SOL deposited, so
the honest outcome is NO_TRADE on thin liquidity. That is the point: a real coin
is logged through the full path with a real scorecard breakdown, and the hard
liquidity gate is *not* weakened to manufacture a fill. (A paper fill on a
tradeable coin + restart is covered separately in test_persistence.)
"""

from __future__ import annotations

import json
from pathlib import Path

from coinworld.backtest import Episode, run_backtest
from coinworld.config import Settings
from coinworld.models import EventType, MarketEvent, PoolInfo, TokenInfo
from coinworld.store import Store
from coinworld.trader import Trader

FIXTURES = Path(__file__).parent / "fixtures"


def _load_real_pumpfun_event() -> MarketEvent:
    """Build the MarketEvent the listener would emit for the real captured curve,
    using the values its PumpFunAdapter decodes (verified in the listener's
    vitest suite against this same fixture)."""
    data = json.loads(
        (FIXTURES / "pumpfun_bonding_curve_premigration.json").read_text()
    )
    dec = data["decoded"]
    mint = data["mint"]
    now_ms = 1_000_000_000_000  # listener stamps epoch millis
    return MarketEvent(
        type=EventType.POOL_CREATED,
        token=TokenInfo(mint=mint, mint_authority=None, freeze_authority=None),
        pool=PoolInfo(
            pool_address=data["pubkey"],
            base_mint=mint,
            liquidity_sol=dec["_derived_liquidity_sol_real"],
            price_sol=dec["_derived_price_sol_per_token"],
            lp_locked=True,  # bonding curve is program-custodied pre-migration
        ),
        meta={
            "adapter": "pumpfun",
            "lp_status": "program_custodied",
            "received_at": {
                "liquidity_sol": now_ms,
                "price_sol": now_ms,
                "lp_status": now_ms,
            },
        },
    )


def test_real_launch_flows_through_full_path_and_persists(tmp_path) -> None:
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'cw.sqlite'}")
    store = Store(settings.database_url)
    trader = Trader(settings=settings, store=store)

    event = _load_real_pumpfun_event()
    log = trader.handle_event(event)

    # A real scorecard was produced and the decision was logged.
    assert log.card is not None
    assert "contract_safety" in log.card.breakdown
    # Brand-new curve has ~0 real SOL -> correctly rejected on thin liquidity.
    assert log.kind == "skip"
    assert log.card.tradeable is False

    # The decision persisted with its full scorecard breakdown + reason.
    decisions = store.load_decisions()
    assert len(decisions) == 1
    persisted = decisions[0]
    assert persisted["mint"] == event.token.mint
    assert "contract_safety" in persisted["breakdown"]
    assert persisted["red_flags"]  # at least the thin-liquidity flag


def test_real_launch_decision_survives_restart(tmp_path) -> None:
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'cw.sqlite'}")
    Trader(settings=settings, store=Store(settings.database_url)).handle_event(
        _load_real_pumpfun_event()
    )

    # Bounce the process: the audit trail is still on disk.
    store2 = Store(settings.database_url)
    decisions = store2.load_decisions()
    assert len(decisions) == 1
    assert decisions[0]["band"] is not None


def test_backtest_replay_over_captured_real_episode_completes() -> None:
    """The DoD's backtest replay: a captured real episode runs through the
    harness and produces metrics. The brand-new curve is thin-liquidity, so the
    honest result is zero trades — but the replay completes with a full result."""
    event = _load_real_pumpfun_event()
    assert event.pool is not None
    episode = Episode(
        token=event.token,
        pool=event.pool,
        price_path=[event.pool.price_sol or 0.0, (event.pool.price_sol or 0.0) * 1.5],
        meta=event.meta,
    )
    result = run_backtest([episode], Settings())
    # Completes with metrics; the real launch is correctly never entered.
    assert result.trades == 0
    assert result.starting_sol == result.ending_equity_sol
    assert "return_pct" in result.as_dict()
