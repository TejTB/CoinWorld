"""Track 0 — per-trade executor selection (the wall that refuses to lie).

``choose_executor`` is consulted at decision time, not startup. It downgrades to
paper for any reason it cannot prove a live trade is safe, and records *why*.
The one thing it must never do is silently let a stale/incomplete input reach a
live path. And even when everything lines up, the live path is still a wall:
``LiveExecutor.execute`` raises ``NotImplementedError``.
"""

from __future__ import annotations

import pytest

from coinworld.config import ExecutionMode, Settings
from coinworld.execution import (
    ExecutionChoice,
    PaperExecutor,
    build_live_executor,
    choose_executor,
)
from coinworld.liveness import REQUIRED_REAL_FIELDS, Liveness
from coinworld.models import SignalAction


class _DummySigner:
    def sign_and_send(self, serialized_swap_tx: bytes) -> str:
        return "sig"


def _paper_settings() -> Settings:
    return Settings(execution_mode=ExecutionMode.PAPER)


def _live_settings() -> Settings:
    return Settings(
        execution_mode=ExecutionMode.LIVE, trading_wallet_pubkey="WaLLetPubkey1111"
    )


def _fresh_complete_report(now: float = 100.0):
    live = Liveness()
    for f in REQUIRED_REAL_FIELDS:
        live.stamp(f, now)
    return live.report(now=now)


def test_paper_mode_always_selects_paper() -> None:
    settings = _paper_settings()
    paper = PaperExecutor(settings)
    choice = choose_executor(settings, paper=paper, live=None, report=None)
    assert isinstance(choice, ExecutionChoice)
    assert choice.executor is paper
    assert choice.mode == ExecutionMode.PAPER
    assert "paper" in choice.reason.lower()


def test_live_settings_without_signer_falls_back_to_paper() -> None:
    settings = _live_settings()
    paper = PaperExecutor(settings)
    live = build_live_executor(settings, signer=None)  # no signer
    assert live is None
    choice = choose_executor(
        settings, paper=paper, live=live, report=_fresh_complete_report()
    )
    assert choice.executor is paper
    assert choice.mode == ExecutionMode.PAPER
    assert "unavailable" in choice.reason.lower()


def test_incomplete_liveness_blocks_live_and_logs_missing() -> None:
    settings = _live_settings()
    paper = PaperExecutor(settings)
    live = build_live_executor(settings, signer=_DummySigner())
    assert live is not None  # fully live-configured

    incomplete = Liveness()
    incomplete.stamp("price_sol", 100.0)  # only one of the required fields
    choice = choose_executor(
        settings, paper=paper, live=live, report=incomplete.report(now=100.0)
    )
    assert choice.executor is paper
    assert choice.mode == ExecutionMode.PAPER
    assert "incomplete" in choice.reason.lower()
    assert "same_source_cluster_pct" in choice.reason


def test_stale_liveness_blocks_live_and_logs_stale() -> None:
    settings = _live_settings()
    paper = PaperExecutor(settings)
    live = build_live_executor(settings, signer=_DummySigner())

    stale = Liveness()
    for f in REQUIRED_REAL_FIELDS:
        stale.stamp(f, 0.0)  # all ancient relative to now
    choice = choose_executor(
        settings, paper=paper, live=live, report=stale.report(now=1000.0)
    )
    assert choice.executor is paper
    assert "stale" in choice.reason.lower()


def test_fresh_complete_live_signer_selects_live_but_wall_holds() -> None:
    settings = _live_settings()
    paper = PaperExecutor(settings)
    live = build_live_executor(settings, signer=_DummySigner())

    choice = choose_executor(
        settings, paper=paper, live=live, report=_fresh_complete_report()
    )
    # Everything lined up: the gate WOULD route live...
    assert choice.executor is live
    assert choice.mode == ExecutionMode.LIVE

    # ...and the wall still holds: live execution is not implemented.
    with pytest.raises(NotImplementedError):
        choice.executor.execute(
            "mint", SignalAction.BUY, size_sol=0.1, price_sol=1.0, slippage_bps=100
        )
