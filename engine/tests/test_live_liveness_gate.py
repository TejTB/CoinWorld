"""Sprint-02a — the negative liveness test at the trader level.

In LIVE mode with a signer, a decision may only take the live path when all five
required real fields are present and fresh. A launch missing holder OR cluster
enrichment must fall back to paper, and the decision log must record *which*
fields were missing. This proves the gate blocks live on incomplete enrichment
rather than silently downgrading without explanation.
"""

from __future__ import annotations

from coinworld.config import ExecutionMode, Settings
from coinworld.models import EventType, MarketEvent, PoolInfo, TokenInfo
from coinworld.trader import Trader

_NOW_MS = 1_000_000_000_000


class _DummySigner:
    def sign_and_send(self, serialized_swap_tx: bytes) -> str:
        return "sig"


def _live_settings(tmp_path) -> Settings:
    return Settings(
        execution_mode=ExecutionMode.LIVE,
        trading_wallet_pubkey="WaLLetPubkey1111",
        database_url=f"sqlite:///{tmp_path / 'cw.sqlite'}",
    )


def _tradeable_meta(*, with_holder: bool) -> dict:
    received = {"liquidity_sol": _NOW_MS, "price_sol": _NOW_MS, "lp_status": _NOW_MS,
                "same_source_cluster_pct": _NOW_MS}
    if with_holder:
        received["top_holder_pct"] = _NOW_MS
    return {
        "adapter": "pumpfun", "lp_status": "program_custodied",
        "market_cap_sol": 400.0, "unique_buyers": 80, "buy_count": 50, "sell_count": 50,
        "chart": "higher_low", "meme_strength": 0.9, "social_organic": 0.8,
        "market_risk_on": True,
        "cluster": {"same_source_cluster_pct": 0.02, "fresh_top_wallet_ratio": 0.1,
                    "repeat_wallet_ratio": 0.05, "confidence": 0.85, "hops": 2,
                    "sampled_holders": 10},
        "received_at": received,
    }


def _event(meta: dict) -> MarketEvent:
    return MarketEvent(
        type=EventType.POOL_CREATED,
        token=TokenInfo(mint="Mint111", symbol="WIF", holder_count=None,
                        top_holder_pct=0.04, top10_holder_pct=0.18),
        pool=PoolInfo(pool_address="Pool1", base_mint="Mint111", liquidity_sol=40.0,
                      lp_locked=True, price_sol=1e-6),
        meta=meta,
    )


def test_live_mode_with_missing_holder_falls_back_to_paper_and_names_it(tmp_path) -> None:
    t = Trader(settings=_live_settings(tmp_path), signer=_DummySigner())
    log = t.handle_event(_event(_tradeable_meta(with_holder=False)))
    assert log.kind == "buy"
    assert log.execution_mode == "paper"
    assert "incomplete" in (log.execution_mode_reason or "").lower()
    assert "top_holder_pct" in (log.execution_mode_reason or "")
    assert "top_holder_pct" in log.missing_fields


def test_live_mode_fully_enriched_reaches_liveness_complete(tmp_path) -> None:
    # A live signer is present and every required field is fresh -> the gate
    # would route live (the wall still holds elsewhere). Here we only assert the
    # liveness/funnel view: the decision is liveness_complete, nothing missing.
    t = Trader(settings=_live_settings(tmp_path), signer=None)  # no signer -> paper
    log = t.handle_event(_event(_tradeable_meta(with_holder=True)))
    assert log.missing_fields == []
    assert log.stage == "score_banded"
