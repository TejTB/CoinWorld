"""Trader: the orchestration loop that ties the pieces together.

Flow for a market event:
    event -> risk.evaluate -> strategy.evaluate_entry -> portfolio.size/guard
          -> executor.execute -> portfolio.apply_fill

Flow for a price tick on a held token:
    tick  -> portfolio.mark_high_water -> strategy.manage_position
          -> executor.execute (partial/full sell) -> portfolio.apply_fill

The trader is provider-agnostic and side-effect-light: it owns no network I/O.
The listener feeds it normalized events; the API exposes its state.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .config import Settings, get_settings
from .execution import Executor, build_executor
from .models import (
    EventType,
    Fill,
    MarketEvent,
    Position,
    RiskReport,
    Signal,
    SignalAction,
)
from .portfolio import Portfolio, RiskCapBreach
from .risk import RiskConfig, evaluate_token
from .strategy import Strategy, StrategyConfig


@dataclass
class TraderConfig:
    risk: RiskConfig = field(default_factory=RiskConfig)
    strategy: StrategyConfig = field(default_factory=StrategyConfig)


@dataclass
class ActionLog:
    """A single decision the trader made, for the dashboard / audit trail."""

    kind: str  # "skip" | "buy" | "sell" | "blocked"
    mint: str
    detail: str
    fill: Fill | None = None
    risk: RiskReport | None = None


class Trader:
    def __init__(
        self,
        settings: Settings | None = None,
        config: TraderConfig | None = None,
        executor: Executor | None = None,
        portfolio: Portfolio | None = None,
    ):
        self.settings = settings or get_settings()
        self.config = config or TraderConfig()
        self.executor = executor or build_executor(self.settings)
        self.portfolio = portfolio or Portfolio(self.settings)
        self.strategy = Strategy(self.config.strategy)
        self.last_price: dict[str, float] = {}
        self.log: list[ActionLog] = []

    # ---- Event handling ---------------------------------------------------
    def handle_event(self, event: MarketEvent) -> ActionLog:
        if event.pool and event.pool.price_sol:
            self.last_price[event.token.mint] = event.pool.price_sol

        # Price ticks are routed to position management, not entry.
        if event.type == EventType.PRICE_TICK:
            return self._maybe_exit(event.token.mint, event.pool.price_sol if event.pool else None)

        risk = evaluate_token(event.token, event.pool, self.config.risk)
        if not risk.passed:
            log = ActionLog("skip", event.token.mint, "; ".join(risk.reasons), risk=risk)
            return self._push(log)

        signal = self.strategy.evaluate_entry(event, risk)
        if signal is None or signal.action != SignalAction.BUY:
            detail = signal.reason if signal else "no entry signal"
            return self._push(ActionLog("skip", event.token.mint, detail, risk=risk))

        return self._execute_buy(signal, event, risk)

    def handle_price(self, mint: str, price_sol: float) -> ActionLog | None:
        self.last_price[mint] = price_sol
        return self._maybe_exit(mint, price_sol)

    # ---- Internals --------------------------------------------------------
    def _execute_buy(self, signal: Signal, event: MarketEvent, risk: RiskReport) -> ActionLog:
        size = self.portfolio.size_buy(signal.size_sol)
        ok, why = self.portfolio.can_open(signal.mint, size)
        if not ok:
            return self._push(ActionLog("blocked", signal.mint, why, risk=risk))

        price = event.pool.price_sol
        fill = self.executor.execute(
            signal.mint, SignalAction.BUY, size_sol=size, price_sol=price,
            slippage_bps=self.settings.default_slippage_bps,
        )
        try:
            self.portfolio.apply_fill(fill, symbol=event.token.symbol)
        except RiskCapBreach as e:
            return self._push(ActionLog("blocked", signal.mint, str(e), risk=risk))
        return self._push(
            ActionLog("buy", signal.mint, signal.reason, fill=fill, risk=risk)
        )

    def _maybe_exit(self, mint: str, price_sol: float | None) -> ActionLog | None:
        if price_sol is None:
            return None
        pos = self.portfolio.positions.get(mint)
        if pos is None:
            return None
        self.portfolio.mark_high_water(mint, price_sol)
        now_ts = _now_ts()
        sell = self.strategy.manage_position(pos, price_sol, now_ts)
        if sell is None or sell.action != SignalAction.SELL:
            return None

        sell_frac = max(0.0, min(1.0, sell.confidence or 1.0))
        qty = pos.qty_tokens * sell_frac
        fill = self.executor.execute(
            mint, SignalAction.SELL, qty_tokens=qty, price_sol=price_sol,
            slippage_bps=self.settings.default_slippage_bps,
        )
        pos = self.portfolio.apply_fill(fill)
        if pos.status.value == "closed":
            pos.exit_reason = sell.reason
            self.strategy.on_close(mint)
        return self._push(ActionLog("sell", mint, sell.reason, fill=fill))

    def _push(self, log: ActionLog) -> ActionLog:
        self.log.append(log)
        if len(self.log) > 1000:
            self.log = self.log[-1000:]
        return log

    # ---- Reporting --------------------------------------------------------
    def state(self) -> dict:
        return {
            "mode": self.settings.execution_mode.value,
            "portfolio": self.portfolio.snapshot(),
            "equity_sol": self.portfolio.equity_sol(self.last_price),
            "open_positions": [self._pos_view(p) for p in self.portfolio.positions.values()],
            "recent_actions": [self._log_view(a) for a in self.log[-25:]],
        }

    def _pos_view(self, p: Position) -> dict:
        px = self.last_price.get(p.mint, p.entry_price_sol)
        mult = px / p.entry_price_sol if p.entry_price_sol else 0.0
        return {
            "mint": p.mint, "symbol": p.symbol, "qty": round(p.qty_tokens, 4),
            "entry": p.entry_price_sol, "price": px, "mult": round(mult, 3),
            "cost_sol": round(p.cost_sol, 6),
        }

    @staticmethod
    def _log_view(a: ActionLog) -> dict:
        return {
            "kind": a.kind, "mint": a.mint, "detail": a.detail,
            "risk_score": a.risk.score if a.risk else None,
        }


def _now_ts() -> float:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).timestamp()
