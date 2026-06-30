"""Portfolio: position sizing, hard risk caps, and PnL bookkeeping.

This is the circuit breaker. Even if the strategy goes haywire, the portfolio
refuses any order that would breach the caps in `Settings`:
  * per-position notional cap
  * max concurrent open positions
  * daily realized-loss kill switch
"""

from __future__ import annotations

from datetime import datetime, timezone

from .config import Settings
from .models import Fill, Position, PositionStatus, SignalAction


class RiskCapBreach(Exception):
    """Raised when an order would violate a hard cap."""


class Portfolio:
    def __init__(self, settings: Settings, starting_sol: float | None = None):
        self.settings = settings
        self.cash_sol: float = (
            starting_sol if starting_sol is not None else settings.paper_starting_sol
        )
        self.positions: dict[str, Position] = {}
        self.closed: list[Position] = []
        self._daily_realized: dict[str, float] = {}  # YYYY-MM-DD -> realized pnl

    # ---- Sizing -----------------------------------------------------------
    def size_buy(self, requested_sol: float) -> float:
        """Clamp a requested buy notional to the per-position cap and to cash."""
        size = min(requested_sol, self.settings.max_position_sol, self.cash_sol)
        return max(0.0, round(size, 6))

    # ---- Guards -----------------------------------------------------------
    def can_open(self, mint: str, size_sol: float) -> tuple[bool, str]:
        open_count = sum(
            1 for p in self.positions.values() if p.status == PositionStatus.OPEN
        )
        if mint in self.positions and self.positions[mint].status == PositionStatus.OPEN:
            return False, "already holding this token"
        if open_count >= self.settings.max_concurrent_positions:
            return False, "max concurrent positions reached"
        if size_sol <= 0:
            return False, "size clamped to zero (insufficient cash or cap)"
        if size_sol > self.cash_sol:
            return False, "insufficient cash"
        if self._tripped_daily_kill_switch():
            return False, "daily loss kill-switch active"
        return True, "ok"

    def _tripped_daily_kill_switch(self) -> bool:
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        return self._daily_realized.get(today, 0.0) <= -abs(
            self.settings.max_daily_loss_sol
        )

    # ---- Apply fills ------------------------------------------------------
    def apply_fill(self, fill: Fill, symbol: str | None = None) -> Position:
        if fill.action == SignalAction.BUY:
            return self._apply_buy(fill, symbol)
        return self._apply_sell(fill)

    def _apply_buy(self, fill: Fill, symbol: str | None) -> Position:
        spend = -fill.value_sol  # value_sol is negative on a buy
        ok, why = self.can_open(fill.mint, spend)
        if not ok:
            raise RiskCapBreach(why)
        self.cash_sol -= spend
        pos = Position(
            mint=fill.mint,
            symbol=symbol,
            qty_tokens=fill.qty_tokens,
            entry_price_sol=fill.price_sol,
            cost_sol=spend,
            high_water_price_sol=fill.price_sol,
        )
        self.positions[fill.mint] = pos
        return pos

    def _apply_sell(self, fill: Fill) -> Position:
        pos = self.positions.get(fill.mint)
        if pos is None or pos.status != PositionStatus.OPEN:
            raise RiskCapBreach("no open position to sell")
        proceeds = fill.value_sol  # positive on a sell
        self.cash_sol += proceeds

        sold_qty = min(fill.qty_tokens, pos.qty_tokens)
        frac_closed = sold_qty / pos.qty_tokens if pos.qty_tokens else 1.0
        cost_basis_sold = pos.cost_sol * frac_closed
        realized = proceeds - cost_basis_sold

        pos.qty_tokens -= sold_qty
        pos.cost_sol -= cost_basis_sold
        self._record_realized(realized)

        if pos.qty_tokens <= 1e-12:
            pos.status = PositionStatus.CLOSED
            pos.closed_at = fill.at
            pos.exit_price_sol = fill.price_sol
            pos.proceeds_sol = (pos.proceeds_sol or 0.0) + proceeds
            pos.realized_pnl_sol = (pos.realized_pnl_sol or 0.0) + realized
            self.closed.append(pos)
            del self.positions[fill.mint]
        else:
            pos.realized_pnl_sol = (pos.realized_pnl_sol or 0.0) + realized
            pos.proceeds_sol = (pos.proceeds_sol or 0.0) + proceeds
        return pos

    def _record_realized(self, pnl: float) -> None:
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        self._daily_realized[today] = self._daily_realized.get(today, 0.0) + pnl

    # ---- Reporting --------------------------------------------------------
    def mark_high_water(self, mint: str, price_sol: float) -> None:
        pos = self.positions.get(mint)
        if pos and price_sol > pos.high_water_price_sol:
            pos.high_water_price_sol = price_sol

    def equity_sol(self, prices: dict[str, float] | None = None) -> float:
        prices = prices or {}
        unrealized = 0.0
        for mint, pos in self.positions.items():
            px = prices.get(mint, pos.entry_price_sol)
            unrealized += pos.qty_tokens * px
        return round(self.cash_sol + unrealized, 6)

    def realized_pnl_total(self) -> float:
        return round(sum(p.realized_pnl_sol or 0.0 for p in self.closed), 6)

    def snapshot(self) -> dict:
        return {
            "cash_sol": round(self.cash_sol, 6),
            "open_positions": len(self.positions),
            "closed_positions": len(self.closed),
            "realized_pnl_sol": self.realized_pnl_total(),
            "daily_realized": {k: round(v, 6) for k, v in self._daily_realized.items()},
        }
