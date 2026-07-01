"""Trader: the orchestration loop that ties the pieces together.

Flow for a market event:
    event -> build_score_inputs -> score_coin -> (block unless card.tradeable)
          -> size = base_size_sol * BAND_SIZE_MULTIPLIER[band] -> portfolio clamp
          -> LivenessGate selects executor -> executor.execute -> apply_fill

Flow for a price tick on a held token:
    tick  -> portfolio.mark_high_water -> strategy.manage_position
          -> executor.execute (partial/full sell) -> portfolio.apply_fill

The trader is provider-agnostic and side-effect-light: it owns no network I/O.
The listener feeds it normalized events; the API exposes its state.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .config import Settings, get_settings
from .execution import (
    PaperExecutor,
    Signer,
    build_live_executor,
    build_paper_executor,
    choose_executor,
)
from .models import (
    EventType,
    Fill,
    MarketEvent,
    Position,
    SignalAction,
)
from .funnel import compute_stage
from .liveness import LivenessReport
from .portfolio import Portfolio, RiskCapBreach
from .risk import RiskConfig
from .scorecard import BAND_SIZE_MULTIPLIER, ScoreCard, score_coin
from .score_inputs import build_liveness, build_score_inputs
from .store import Store, StoreState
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
    card: ScoreCard | None = None
    execution_mode: str | None = None
    execution_mode_reason: str | None = None
    stage: str | None = None  # furthest funnel stage reached (see funnel.py)
    missing_fields: list[str] = field(default_factory=list)


class Trader:
    def __init__(
        self,
        settings: Settings | None = None,
        config: TraderConfig | None = None,
        executor: PaperExecutor | None = None,
        portfolio: Portfolio | None = None,
        signer: Signer | None = None,
        store: Store | None = None,
    ):
        self.settings = settings or get_settings()
        self.config = config or TraderConfig()
        # The paper executor is always available; the live executor exists only
        # when fully live-configured. The per-trade LivenessGate picks between
        # them (see choose_executor) — selection is never frozen at startup.
        self.paper_executor = executor or build_paper_executor(self.settings)
        self.live_executor = build_live_executor(self.settings, signer)
        self.portfolio = portfolio or Portfolio(self.settings)
        self.strategy = Strategy(self.config.strategy)
        self.last_price: dict[str, float] = {}
        self.log: list[ActionLog] = []
        self.store = store
        if self.store is not None:
            self._rehydrate()

    # ---- Event handling ---------------------------------------------------
    def handle_event(self, event: MarketEvent) -> ActionLog:
        if event.pool and event.pool.price_sol:
            self.last_price[event.token.mint] = event.pool.price_sol

        # Price ticks are routed to position management, not entry.
        if event.type == EventType.PRICE_TICK:
            tick = self._maybe_exit(
                event.token.mint, event.pool.price_sol if event.pool else None
            )
            return tick or ActionLog("skip", event.token.mint, "price tick, no position")

        # Score, then stamp liveness + the furthest funnel stage ONCE per event so
        # every decision row records how far this launch got and why it stalled.
        card = score_coin(build_score_inputs(event, event.pool, event.meta), self.config.risk)
        now = _now_ts()
        report = build_liveness(event, event.pool, event.meta, now).report(now)
        stage = compute_stage(
            event, event.pool, event.meta, card, report, self.config.risk.min_liquidity_sol
        )
        missing = list(report.missing_fields)

        if not card.tradeable:
            reason = "; ".join(card.red_flags) or f"band {card.band.value}"
            return self._push(
                ActionLog("skip", event.token.mint, reason, card=card,
                          stage=stage, missing_fields=missing)
            )

        mult = BAND_SIZE_MULTIPLIER[card.band]
        if mult <= 0.0:
            return self._push(
                ActionLog(
                    "skip", event.token.mint,
                    f"band {card.band.value} ({card.total:.0f}/100) too uncertain to size",
                    card=card, stage=stage, missing_fields=missing,
                )
            )

        return self._execute_buy(event, card, mult, report, stage)

    def handle_price(self, mint: str, price_sol: float) -> ActionLog | None:
        self.last_price[mint] = price_sol
        return self._maybe_exit(mint, price_sol)

    # ---- Internals --------------------------------------------------------
    def _execute_buy(
        self,
        event: MarketEvent,
        card: ScoreCard,
        mult: float,
        report: LivenessReport,
        stage: str,
    ) -> ActionLog:
        mint = event.token.mint
        missing = list(report.missing_fields)

        def _log(kind: str, detail: str, **kw) -> ActionLog:
            return ActionLog(kind, mint, detail, card=card, stage=stage,
                             missing_fields=missing, **kw)

        if event.pool is None or not event.pool.price_sol:
            return self._push(_log("skip", "no price to size/enter"))

        size = self.portfolio.size_buy(self.config.strategy.base_size_sol * mult)
        ok, why = self.portfolio.can_open(mint, size)
        if not ok:
            return self._push(_log("blocked", why))

        # The LivenessGate decides, for THIS decision, whether a live path is even
        # permissible. In paper mode it always returns paper, with the reason
        # recorded so the log never lies about how live we are.
        choice = choose_executor(
            self.settings, paper=self.paper_executor, live=self.live_executor, report=report
        )

        price = event.pool.price_sol
        fill = choice.executor.execute(
            mint, SignalAction.BUY, size_sol=size, price_sol=price,
            slippage_bps=self.settings.default_slippage_bps,
        )
        try:
            self.portfolio.apply_fill(fill, symbol=event.token.symbol)
        except RiskCapBreach as e:
            return self._push(_log("blocked", str(e)))
        detail = f"{card.band.value} {card.total:.0f}/100"
        return self._push(
            _log("buy", detail, fill=fill,
                 execution_mode=choice.mode.value,
                 execution_mode_reason=choice.reason)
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
        # Exits run on the paper executor (the only functional path; the live
        # path is still a wall). A future sprint routes these through the gate.
        fill = self.paper_executor.execute(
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
        self._persist(log)
        return log

    # ---- Persistence ------------------------------------------------------
    def _rehydrate(self) -> None:
        """Reload risk state from disk so a restart cannot lose positions or
        reset the daily-loss kill switch."""
        assert self.store is not None
        state = self.store.load()
        for p in state.open_positions:
            self.portfolio.positions[p.mint] = p
        self.portfolio.closed.extend(state.closed_positions)
        self.portfolio._daily_realized.update(state.daily_realized)
        self.strategy.ladder_progress.update(state.ladder_progress)
        self.last_price.update(state.last_price)

    def _store_state(self) -> StoreState:
        return StoreState(
            open_positions=list(self.portfolio.positions.values()),
            closed_positions=list(self.portfolio.closed),
            daily_realized=dict(self.portfolio._daily_realized),
            ladder_progress=dict(self.strategy.ladder_progress),
            last_price=dict(self.last_price),
        )

    def _persist(self, log: ActionLog) -> None:
        if self.store is None:
            return
        self.store.append_decision(
            mint=log.mint,
            kind=log.kind,
            detail=log.detail,
            card=log.card.as_dict() if log.card else None,
            execution_mode=log.execution_mode,
            execution_mode_reason=log.execution_mode_reason,
            at_ts=_now_ts(),
            stage=log.stage,
            missing_fields=log.missing_fields,
        )
        if log.fill is not None:
            self.store.append_fill(log.fill)
        self.store.snapshot(self._store_state())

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
            "score": round(a.card.total, 1) if a.card else None,
            "band": a.card.band.value if a.card else None,
            "stage": a.stage,
            "execution_mode_reason": a.execution_mode_reason,
        }


def _now_ts() -> float:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).timestamp()
