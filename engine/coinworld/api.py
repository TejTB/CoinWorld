"""FastAPI surface for the engine.

Endpoints:
  GET  /health        -> liveness + mode
  GET  /state         -> portfolio, open positions, recent decisions
  GET  /funnel        -> observation-funnel counts per stage
  POST /events        -> listener pushes a normalized MarketEvent here
  POST /price         -> push a price tick for a held token (drives exits)
  GET  /config        -> effective risk/strategy/caps (no secrets)

Run:  uvicorn coinworld.api:app --host 127.0.0.1 --port 8000
"""

from __future__ import annotations

from fastapi import FastAPI
from pydantic import BaseModel

from .config import get_settings
from .models import MarketEvent
from .store import Store
from .trader import Trader

app = FastAPI(title="CoinWorld Engine", version="0.1.0")
# Persist decisions/positions so /funnel and restart-survival work out of the box.
_store = Store(get_settings().database_url)
_trader = Trader(store=_store)


@app.get("/health")
def health() -> dict:
    return {"ok": True, "mode": _trader.settings.execution_mode.value}


@app.get("/state")
def state() -> dict:
    return _trader.state()


@app.get("/funnel")
def funnel() -> dict:
    """How many observed launches reached each pipeline stage (the honest
    denominator for any later calibration)."""
    return {"stages": _store.funnel_report()}


@app.post("/events")
def ingest_event(event: MarketEvent) -> dict:
    log = _trader.handle_event(event)
    return {"kind": log.kind, "mint": log.mint, "detail": log.detail}


class PriceTick(BaseModel):
    mint: str
    price_sol: float


@app.post("/price")
def ingest_price(tick: PriceTick) -> dict:
    log = _trader.handle_price(tick.mint, tick.price_sol)
    if log is None:
        return {"kind": "noop", "mint": tick.mint}
    return {"kind": log.kind, "mint": log.mint, "detail": log.detail}


@app.get("/config")
def config() -> dict:
    s = get_settings()
    return {
        "execution_mode": s.execution_mode.value,
        "caps": {
            "max_position_sol": s.max_position_sol,
            "max_concurrent_positions": s.max_concurrent_positions,
            "max_daily_loss_sol": s.max_daily_loss_sol,
            "default_slippage_bps": s.default_slippage_bps,
        },
        "risk": _trader.config.risk.__dict__,
        "strategy": {
            k: v for k, v in _trader.config.strategy.__dict__.items()
            if not k.startswith("_")
        },
    }
