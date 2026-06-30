"""Execution layer.

Two executors share one interface:

  * PaperExecutor  — simulates fills with a slippage model. Default. Never
    touches the chain. All development, backtesting, and demos use this.

  * LiveExecutor   — would submit real swaps (e.g. via Jupiter) for the single
    configured wallet. It is deliberately NOT functional out of the box: it
    requires a `Signer` implementation that this repository does not ship, and
    it refuses to run unless EXECUTION_MODE=live is set explicitly. Trading real
    funds is a decision the operator must make deliberately, with their own
    signer and their own keys, outside version control.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Protocol

from .config import ExecutionMode, Settings
from .liveness import LivenessReport
from .models import Fill, SignalAction


class Executor(ABC):
    @abstractmethod
    def execute(
        self, mint: str, action: SignalAction, *, size_sol: float = 0.0,
        qty_tokens: float = 0.0, price_sol: float, slippage_bps: int,
    ) -> Fill:
        ...


class PaperExecutor(Executor):
    """Simulates fills. Applies a simple slippage model so paper results are
    pessimistic rather than rosy: you pay up on buys and receive less on sells."""

    def __init__(self, settings: Settings):
        self.settings = settings

    def execute(
        self, mint: str, action: SignalAction, *, size_sol: float = 0.0,
        qty_tokens: float = 0.0, price_sol: float, slippage_bps: int,
    ) -> Fill:
        slip = slippage_bps / 10_000.0
        if action == SignalAction.BUY:
            fill_price = price_sol * (1 + slip)  # worse for buyer
            qty = size_sol / fill_price if fill_price > 0 else 0.0
            return Fill(
                mint=mint, action=action, qty_tokens=qty, price_sol=fill_price,
                value_sol=-size_sol, slippage_bps=slippage_bps, simulated=True,
            )
        # SELL
        fill_price = price_sol * (1 - slip)  # worse for seller
        proceeds = qty_tokens * fill_price
        return Fill(
            mint=mint, action=action, qty_tokens=qty_tokens, price_sol=fill_price,
            value_sol=proceeds, slippage_bps=slippage_bps, simulated=True,
        )


class Signer(Protocol):
    """A signer the operator supplies for live trading. Not implemented here.

    Implementations might wrap a hardware wallet, a remote KMS, or a local
    keypair the operator manages themselves. CoinWorld never stores keys.
    """

    def sign_and_send(self, serialized_swap_tx: bytes) -> str:  # returns tx signature
        ...


class LiveExecutor(Executor):
    """Real execution path. Refuses to operate without an explicit live config
    and an operator-supplied signer."""

    def __init__(self, settings: Settings, signer: Signer | None = None):
        if not settings.is_live:
            raise RuntimeError(
                "LiveExecutor requires EXECUTION_MODE=live. Default is paper."
            )
        if signer is None:
            raise RuntimeError(
                "LiveExecutor needs an operator-supplied Signer. CoinWorld ships "
                "no signer and never stores private keys. Provide your own."
            )
        if not settings.trading_wallet_pubkey:
            raise RuntimeError("TRADING_WALLET_PUBKEY must be set for live trading.")
        self.settings = settings
        self.signer = signer

    def execute(self, *args, **kwargs) -> Fill:  # pragma: no cover - not shipped
        raise NotImplementedError(
            "Live swap routing (e.g. via Jupiter) is intentionally not implemented "
            "in this repository. Wire your own router + signer to enable it."
        )


@dataclass
class ExecutionChoice:
    """The executor chosen for a single trade decision, plus why.

    ``reason`` is recorded verbatim as ``execution_mode_reason`` in the decision
    log so an auditor can see exactly why a given trade was paper or live.
    """

    executor: Executor
    mode: ExecutionMode
    reason: str
    liveness: LivenessReport | None = None


def build_paper_executor(settings: Settings) -> PaperExecutor:
    return PaperExecutor(settings)


def build_live_executor(
    settings: Settings, signer: Signer | None
) -> LiveExecutor | None:
    """Construct a LiveExecutor *only* when fully live-configured, else None.

    Returning ``None`` (rather than raising) lets the trader hold an optional
    live capability without committing to it; the per-trade gate decides whether
    to use it. The LiveExecutor itself still refuses to construct without a
    signer + wallet, and still refuses to *execute* at all (NotImplementedError).
    """
    if not settings.is_live or signer is None or not settings.trading_wallet_pubkey:
        return None
    return LiveExecutor(settings, signer)


def choose_executor(
    settings: Settings,
    *,
    paper: PaperExecutor,
    live: LiveExecutor | None,
    report: LivenessReport | None,
) -> ExecutionChoice:
    """Select the executor for one decision. Strict: any reason we cannot prove
    a live trade is safe downgrades to paper, with that reason logged. We never
    silently let stale/incomplete inputs reach a live path."""
    if not settings.is_live:
        return ExecutionChoice(
            paper, ExecutionMode.PAPER, "settings.execution_mode=paper", report
        )
    if live is None:
        return ExecutionChoice(
            paper,
            ExecutionMode.PAPER,
            "live executor unavailable: signer/router missing",
            report,
        )
    if report is None or not report.complete:
        missing = report.missing_fields if report else ["<no liveness report>"]
        return ExecutionChoice(
            paper,
            ExecutionMode.PAPER,
            f"liveness incomplete: missing {sorted(missing)}",
            report,
        )
    if not report.fresh:
        return ExecutionChoice(
            paper,
            ExecutionMode.PAPER,
            f"liveness stale: {sorted(report.stale_fields)}",
            report,
        )
    return ExecutionChoice(
        live, ExecutionMode.LIVE, "live enabled and liveness complete/fresh", report
    )


def build_executor(
    settings: Settings,
    signer: Signer | None = None,
    report: LivenessReport | None = None,
) -> Executor:
    """Spec-compatible convenience wrapper (§2). Builds the available executors
    and returns the one the gate selects. The trader uses :func:`choose_executor`
    directly so it can log the ``execution_mode_reason``; this exists for callers
    that just want an executor."""
    paper = build_paper_executor(settings)
    live = build_live_executor(settings, signer)
    return choose_executor(settings, paper=paper, live=live, report=report).executor
