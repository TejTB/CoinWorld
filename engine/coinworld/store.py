"""SQLite persistence so the trader survives a restart.

Two kinds of tables:

  * **Snapshot** tables (positions, ladder progress, daily-realized PnL,
    last-known prices) hold the *current* risk state. They are rewritten wholesale
    on every change — small and always consistent — and rehydrated on boot. This
    is what makes the daily-loss kill switch un-resettable by bouncing the process.

  * **Append-only log** tables (fills, decisions) are the audit trail. Decisions
    carry the full scorecard breakdown, red flags, and the execution-mode reason.

Datetimes are stored as epoch-second floats: SQLite has no real timezone support,
and the time-stop logic relies on a correct UTC ``opened_at.timestamp()`` after a
restart, so we round-trip through epoch rather than a naive datetime.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import datetime, timezone

from sqlalchemy import Float, Integer, String, Text, create_engine, delete, select
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column

from .funnel import FUNNEL_STAGES
from .models import Fill, Position, PositionStatus


class Base(DeclarativeBase):
    pass


class PositionRow(Base):
    __tablename__ = "positions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    mint: Mapped[str] = mapped_column(String, index=True)
    symbol: Mapped[str | None] = mapped_column(String, nullable=True)
    status: Mapped[str] = mapped_column(String)
    qty_tokens: Mapped[float] = mapped_column(Float)
    entry_price_sol: Mapped[float] = mapped_column(Float)
    cost_sol: Mapped[float] = mapped_column(Float)
    high_water_price_sol: Mapped[float] = mapped_column(Float)
    opened_at_ts: Mapped[float] = mapped_column(Float)
    closed_at_ts: Mapped[float | None] = mapped_column(Float, nullable=True)
    exit_price_sol: Mapped[float | None] = mapped_column(Float, nullable=True)
    proceeds_sol: Mapped[float | None] = mapped_column(Float, nullable=True)
    realized_pnl_sol: Mapped[float | None] = mapped_column(Float, nullable=True)
    exit_reason: Mapped[str | None] = mapped_column(String, nullable=True)


class LadderRow(Base):
    __tablename__ = "ladder_progress"
    mint: Mapped[str] = mapped_column(String, primary_key=True)
    rung: Mapped[int] = mapped_column(Integer)


class DailyRealizedRow(Base):
    __tablename__ = "daily_realized"
    day: Mapped[str] = mapped_column(String, primary_key=True)  # YYYY-MM-DD
    pnl_sol: Mapped[float] = mapped_column(Float)


class LastPriceRow(Base):
    __tablename__ = "last_price"
    mint: Mapped[str] = mapped_column(String, primary_key=True)
    price_sol: Mapped[float] = mapped_column(Float)


class FillRow(Base):
    __tablename__ = "fills"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    mint: Mapped[str] = mapped_column(String, index=True)
    action: Mapped[str] = mapped_column(String)
    qty_tokens: Mapped[float] = mapped_column(Float)
    price_sol: Mapped[float] = mapped_column(Float)
    value_sol: Mapped[float] = mapped_column(Float)
    slippage_bps: Mapped[int] = mapped_column(Integer)
    simulated: Mapped[int] = mapped_column(Integer)  # 0/1
    at_ts: Mapped[float] = mapped_column(Float)


class DecisionRow(Base):
    __tablename__ = "decisions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    mint: Mapped[str] = mapped_column(String, index=True)
    kind: Mapped[str] = mapped_column(String)
    detail: Mapped[str] = mapped_column(Text)
    band: Mapped[str | None] = mapped_column(String, nullable=True)
    total: Mapped[float | None] = mapped_column(Float, nullable=True)
    hard_fail: Mapped[int | None] = mapped_column(Integer, nullable=True)
    red_flags_json: Mapped[str] = mapped_column(Text, default="[]")
    breakdown_json: Mapped[str] = mapped_column(Text, default="{}")
    execution_mode: Mapped[str | None] = mapped_column(String, nullable=True)
    execution_mode_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    stage: Mapped[str | None] = mapped_column(String, nullable=True, index=True)
    missing_fields_json: Mapped[str] = mapped_column(Text, default="[]")
    at_ts: Mapped[float] = mapped_column(Float)


class YieldRow(Base):
    """Curve-yield observation (Sprint 02b-pre): one row per tracked launch,
    appended when its tracking window reaches a terminal state. Deliberately
    its own table — the decisions/funnel audit trail is untouched."""

    __tablename__ = "yield_observations"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    mint: Mapped[str] = mapped_column(String, index=True)
    bonding_curve: Mapped[str] = mapped_column(String)
    detected_at_ts: Mapped[float] = mapped_column(Float)
    polls: Mapped[int] = mapped_column(Integer)
    max_liquidity_sol: Mapped[float] = mapped_column(Float)
    crossed: Mapped[int] = mapped_column(Integer)  # 0/1
    age_at_cross_s: Mapped[float | None] = mapped_column(Float, nullable=True)
    migrated: Mapped[int] = mapped_column(Integer)  # 0/1
    terminal_reason: Mapped[str] = mapped_column(String, index=True)
    samples_json: Mapped[str] = mapped_column(Text, default="[]")


# Terminal reasons whose windows never completed — kept OUT of yield denominators.
_CENSORED_REASONS = ("evicted", "shutdown")


@dataclass
class StoreState:
    open_positions: list[Position]
    closed_positions: list[Position]
    daily_realized: dict[str, float]
    ladder_progress: dict[str, int]
    last_price: dict[str, float]


def _to_ts(dt: datetime | None) -> float | None:
    return dt.timestamp() if dt is not None else None


def _from_ts(ts: float | None) -> datetime | None:
    return datetime.fromtimestamp(ts, timezone.utc) if ts is not None else None


def _row_to_position(r: PositionRow) -> Position:
    return Position(
        mint=r.mint,
        symbol=r.symbol,
        status=PositionStatus(r.status),
        qty_tokens=r.qty_tokens,
        entry_price_sol=r.entry_price_sol,
        cost_sol=r.cost_sol,
        high_water_price_sol=r.high_water_price_sol,
        opened_at=_from_ts(r.opened_at_ts),
        closed_at=_from_ts(r.closed_at_ts),
        exit_price_sol=r.exit_price_sol,
        proceeds_sol=r.proceeds_sol,
        realized_pnl_sol=r.realized_pnl_sol,
        exit_reason=r.exit_reason,
    )


def _position_to_row(p: Position) -> PositionRow:
    opened = _to_ts(p.opened_at)
    return PositionRow(
        mint=p.mint,
        symbol=p.symbol,
        status=p.status.value,
        qty_tokens=p.qty_tokens,
        entry_price_sol=p.entry_price_sol,
        cost_sol=p.cost_sol,
        high_water_price_sol=p.high_water_price_sol,
        opened_at_ts=opened if opened is not None else 0.0,
        closed_at_ts=_to_ts(p.closed_at),
        exit_price_sol=p.exit_price_sol,
        proceeds_sol=p.proceeds_sol,
        realized_pnl_sol=p.realized_pnl_sol,
        exit_reason=p.exit_reason,
    )


class Store:
    def __init__(self, database_url: str):
        _ensure_sqlite_dir(database_url)
        self.engine = create_engine(database_url)
        Base.metadata.create_all(self.engine)

    # ---- Snapshot (current state, rewritten wholesale) --------------------
    def snapshot(self, state: StoreState) -> None:
        with Session(self.engine) as s:
            s.execute(delete(PositionRow))
            s.execute(delete(LadderRow))
            s.execute(delete(DailyRealizedRow))
            s.execute(delete(LastPriceRow))
            for p in (*state.open_positions, *state.closed_positions):
                s.add(_position_to_row(p))
            for mint, rung in state.ladder_progress.items():
                s.add(LadderRow(mint=mint, rung=rung))
            for day, pnl in state.daily_realized.items():
                s.add(DailyRealizedRow(day=day, pnl_sol=pnl))
            for mint, px in state.last_price.items():
                s.add(LastPriceRow(mint=mint, price_sol=px))
            s.commit()

    def load(self) -> StoreState:
        with Session(self.engine) as s:
            rows = list(s.scalars(select(PositionRow)))
            open_pos = [
                _row_to_position(r) for r in rows if r.status == PositionStatus.OPEN.value
            ]
            closed_pos = [
                _row_to_position(r)
                for r in rows
                if r.status == PositionStatus.CLOSED.value
            ]
            ladder = {r.mint: r.rung for r in s.scalars(select(LadderRow))}
            daily = {r.day: r.pnl_sol for r in s.scalars(select(DailyRealizedRow))}
            last_price = {r.mint: r.price_sol for r in s.scalars(select(LastPriceRow))}
        return StoreState(open_pos, closed_pos, daily, ladder, last_price)

    # ---- Append-only audit log --------------------------------------------
    def append_fill(self, fill: Fill) -> None:
        with Session(self.engine) as s:
            s.add(
                FillRow(
                    mint=fill.mint,
                    action=fill.action.value,
                    qty_tokens=fill.qty_tokens,
                    price_sol=fill.price_sol,
                    value_sol=fill.value_sol,
                    slippage_bps=fill.slippage_bps,
                    simulated=1 if fill.simulated else 0,
                    at_ts=_to_ts(fill.at) or 0.0,
                )
            )
            s.commit()

    def append_decision(
        self,
        *,
        mint: str,
        kind: str,
        detail: str,
        card: dict | None,
        execution_mode: str | None,
        execution_mode_reason: str | None,
        at_ts: float,
        stage: str | None = None,
        missing_fields: list[str] | None = None,
    ) -> None:
        card = card or {}
        with Session(self.engine) as s:
            s.add(
                DecisionRow(
                    mint=mint,
                    kind=kind,
                    detail=detail,
                    band=card.get("band"),
                    total=card.get("total"),
                    hard_fail=(
                        None if card.get("hard_fail") is None
                        else int(bool(card.get("hard_fail")))
                    ),
                    red_flags_json=json.dumps(card.get("red_flags", [])),
                    breakdown_json=json.dumps(card.get("breakdown", {})),
                    execution_mode=execution_mode,
                    execution_mode_reason=execution_mode_reason,
                    stage=stage,
                    missing_fields_json=json.dumps(missing_fields or []),
                    at_ts=at_ts,
                )
            )
            s.commit()

    def funnel_report(self) -> dict[str, int]:
        """Cumulative "reached at least this stage" counts across all decisions.

        Every launch increments each stage up to and including the furthest it
        reached, so ``report[stage]`` is the count of launches that got at least
        that far — a strictly non-increasing funnel from ``detected`` onward.
        """
        counts = {s: 0 for s in FUNNEL_STAGES}
        index = {s: i for i, s in enumerate(FUNNEL_STAGES)}
        with Session(self.engine) as s:
            for r in s.scalars(select(DecisionRow)):
                if r.stage is None or r.stage not in index:
                    continue
                for i in range(index[r.stage] + 1):
                    counts[FUNNEL_STAGES[i]] += 1
        return counts

    # ---- Curve-yield observations (append-only, own table) -----------------
    def record_yield(
        self,
        *,
        mint: str,
        bonding_curve: str,
        detected_at: float,
        polls: int,
        max_liquidity_sol: float,
        crossed: bool,
        age_at_cross_s: float | None,
        migrated: bool,
        terminal_reason: str,
        samples: list[dict] | None = None,
    ) -> None:
        with Session(self.engine) as s:
            s.add(
                YieldRow(
                    mint=mint,
                    bonding_curve=bonding_curve,
                    detected_at_ts=detected_at,
                    polls=polls,
                    max_liquidity_sol=max_liquidity_sol,
                    crossed=int(bool(crossed)),
                    age_at_cross_s=age_at_cross_s,
                    migrated=int(bool(migrated)),
                    terminal_reason=terminal_reason,
                    samples_json=json.dumps(samples or []),
                )
            )
            s.commit()

    def yield_report(self) -> dict:
        """The Sprint 02b-pre number: of tracked launches whose window ran to a
        true terminal, what fraction crossed the floor and how fast. Censored
        observations (evicted/shutdown) are counted but excluded from every
        denominator — a window that never finished can't vote."""
        with Session(self.engine) as s:
            rows = list(s.scalars(select(YieldRow)))

        n = len(rows)
        censored = [r for r in rows if r.terminal_reason in _CENSORED_REASONS]
        completed = [r for r in rows if r.terminal_reason not in _CENSORED_REASONS]
        crossed = [r for r in completed if r.crossed]
        ages = sorted(
            r.age_at_cross_s for r in crossed if r.age_at_cross_s is not None
        )

        def _pct(part: int) -> float | None:
            return round(100.0 * part / len(completed), 2) if completed else None

        def _nearest_rank(p: float) -> float:
            # nearest-rank percentile over the sorted ages (ages is non-empty here)
            import math

            idx = max(0, math.ceil(p * len(ages)) - 1)
            return ages[idx]

        return {
            "n_tracked": n,
            "n_censored": len(censored),
            "n_completed": len(completed),
            "crossed_n": len(crossed),
            "crossed_pct_of_completed": _pct(len(crossed)),
            "age_at_cross_s": (
                {
                    "p25": _nearest_rank(0.25),
                    "p50": _nearest_rank(0.50),
                    "p75": _nearest_rank(0.75),
                }
                if ages
                else None
            ),
            "migrated_n": sum(1 for r in completed if r.terminal_reason == "migrated"),
            "closed_n": sum(1 for r in completed if r.terminal_reason == "closed"),
            "window_expired_n": sum(
                1 for r in completed if r.terminal_reason == "window_expired"
            ),
        }

    def load_yield_observations(self) -> list[dict]:
        with Session(self.engine) as s:
            return [
                {
                    "mint": r.mint,
                    "bonding_curve": r.bonding_curve,
                    "detected_at": r.detected_at_ts,
                    "polls": r.polls,
                    "max_liquidity_sol": r.max_liquidity_sol,
                    "crossed": bool(r.crossed),
                    "age_at_cross_s": r.age_at_cross_s,
                    "migrated": bool(r.migrated),
                    "terminal_reason": r.terminal_reason,
                    "samples": json.loads(r.samples_json),
                }
                for r in s.scalars(select(YieldRow).order_by(YieldRow.id))
            ]

    def load_decisions(self) -> list[dict]:
        with Session(self.engine) as s:
            out = []
            for r in s.scalars(select(DecisionRow).order_by(DecisionRow.id)):
                out.append(
                    {
                        "mint": r.mint,
                        "kind": r.kind,
                        "detail": r.detail,
                        "band": r.band,
                        "total": r.total,
                        "hard_fail": None if r.hard_fail is None else bool(r.hard_fail),
                        "red_flags": json.loads(r.red_flags_json),
                        "breakdown": json.loads(r.breakdown_json),
                        "execution_mode": r.execution_mode,
                        "execution_mode_reason": r.execution_mode_reason,
                        "stage": r.stage,
                        "missing_fields": json.loads(r.missing_fields_json),
                    }
                )
            return out


def _ensure_sqlite_dir(database_url: str) -> None:
    prefix = "sqlite:///"
    if not database_url.startswith(prefix):
        return
    path = database_url[len(prefix):]
    if path and path != ":memory:":
        directory = os.path.dirname(path)
        if directory:
            os.makedirs(directory, exist_ok=True)
