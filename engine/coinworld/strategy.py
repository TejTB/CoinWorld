"""Entry / exit strategy.

Design principles:
  * Asymmetric risk: cap the downside per trade hard, let winners run with a
    trailing stop. Memecoin returns are fat-tailed; survival comes from many
    small controlled losses and a few large wins.
  * Only act on tokens that already cleared the risk filter.
  * Every exit reason is explicit and logged, so behavior is auditable.

The strategy is pure: it reads state and returns Signals. It never executes —
that is the executor's job — which keeps it deterministic and backtestable.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .models import (
    Position,
    Signal,
    SignalAction,
)


@dataclass(frozen=True)
class StrategyConfig:
    # --- Entry sizing base ---
    # The scorecard band (see scorecard.BAND_SIZE_MULTIPLIER) scales this base
    # notional; entry decisioning itself now lives in the scorecard, not here.
    base_size_sol: float = 0.1

    # --- Exit: take-profit ladder (multiple_of_entry, fraction_to_sell) ---
    # Sums to 75% sold across the three rungs ON PURPOSE: the remaining 25% is a
    # "moonbag" left to ride the fat tail, managed by the trailing stop. This is
    # the asymmetric-risk design (bank the bulk, keep a slice exposed to the rare
    # 10-100x). Do NOT "fix" this to sum to 100% — see docs/STRATEGY.md.
    take_profit_ladder: tuple[tuple[float, float], ...] = (
        (1.5, 0.25),  # +50% -> sell 25%
        (2.0, 0.25),  # +100% -> sell another 25%
        (4.0, 0.25),  # +300% -> sell another 25% (25% moonbag rides on)
    )
    # --- Exit: stops ---
    stop_loss_pct: float = 0.35  # exit if down 35% from entry
    trailing_stop_pct: float = 0.30  # after a runup, exit 30% off the high
    trailing_arm_multiple: float = 1.5  # only arm trailing stop after +50%
    max_hold_seconds: int = 6 * 60 * 60  # time-stop: don't baghold forever

    # Track how much of each position has already been scaled out, by ladder rung.
    _ladder_state: dict = field(default_factory=dict, compare=False)


class Strategy:
    """Stateless-ish strategy. Per-position ladder progress is tracked in
    `ladder_progress` keyed by mint so we don't re-fire the same rung."""

    def __init__(self, cfg: StrategyConfig | None = None):
        self.cfg = cfg or StrategyConfig()
        self.ladder_progress: dict[str, int] = {}

    # ---- Exits ------------------------------------------------------------
    def manage_position(
        self, pos: Position, current_price_sol: float, now_ts: float
    ) -> Signal | None:
        """Return a SELL signal (full or partial) if an exit rule triggers."""
        if pos.entry_price_sol <= 0 or current_price_sol <= 0:
            return None

        mult = current_price_sol / pos.entry_price_sol
        cfg = self.cfg

        # --- Hard stop-loss ---
        if mult <= (1 - cfg.stop_loss_pct):
            return self._sell(pos, 1.0, f"stop-loss hit ({(mult-1)*100:.0f}%)")

        # --- Time stop ---
        held = now_ts - pos.opened_at.timestamp()
        if held >= cfg.max_hold_seconds:
            return self._sell(pos, 1.0, f"max hold {cfg.max_hold_seconds}s reached")

        # --- Trailing stop (only after it has run up) ---
        if pos.high_water_price_sol >= pos.entry_price_sol * cfg.trailing_arm_multiple:
            trail_trigger = pos.high_water_price_sol * (1 - cfg.trailing_stop_pct)
            if current_price_sol <= trail_trigger:
                return self._sell(
                    pos, 1.0, f"trailing stop ({(mult-1)*100:.0f}% from entry)"
                )

        # --- Take-profit ladder ---
        rung = self.ladder_progress.get(pos.mint, 0)
        if rung < len(cfg.take_profit_ladder):
            target_mult, sell_frac = cfg.take_profit_ladder[rung]
            if mult >= target_mult:
                self.ladder_progress[pos.mint] = rung + 1
                return self._sell(
                    pos, sell_frac, f"take-profit rung {rung+1} at {mult:.2f}x"
                )

        return None

    def on_close(self, mint: str) -> None:
        self.ladder_progress.pop(mint, None)

    @staticmethod
    def _sell(pos: Position, frac: float, reason: str) -> Signal:
        return Signal(
            action=SignalAction.SELL,
            mint=pos.mint,
            confidence=frac,  # reuse confidence field to carry sell fraction
            reason=reason,
        )
