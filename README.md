# CoinWorld

A **single-wallet, risk-managed execution bot** for Solana — starting with
memecoins, with a prediction-markets module to follow. It is built around one
principle: **survival first**. Most of the edge in memecoin trading is *not
buying the obvious traps* and *capping the downside on every position*.

> **Paper-trading is the default and there are no keys in this repo.** Live
> execution is intentionally gated and ships without a signer or router — you
> must wire your own. See [Safety & scope](#safety--scope).

## What it does

```
  Helius ──▶ Listener (Node/TS) ──▶ Engine (Python) ──▶ Paper executor ──▶ Dashboard
            new pools / tokens     risk → strategy →     (live = opt-in,      (later)
            first trades, ticks    portfolio caps        bring your own signer)
```

- **Risk filter** (`engine/coinworld/risk.py`) — rejects likely rugs *before*
  entry: active mint/freeze authority, thin liquidity, un-burned/un-locked LP,
  whale concentration, too few holders. Missing data counts **against** a token.
- **Strategy** (`strategy.py`) — asymmetric: hard stop-loss + time-stop cap the
  downside; a take-profit ladder scales out; a trailing stop lets winners run.
- **Portfolio** (`portfolio.py`) — the circuit breaker. Per-position cap, max
  concurrent positions, and a **daily-loss kill switch** that the strategy can
  never override.
- **Backtester** (`backtest.py`) — replay token price paths through the whole
  stack to validate any change before risking real funds.

## Quickstart (paper, no network, no keys)

```bash
# Engine
cd engine
python3 -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"
python -m coinworld.demo          # see the risk filter + strategy in action
pytest -q                         # 18 tests

# Run the engine API
uvicorn coinworld.api:app --port 8000

# Listener (separate terminal, from repo root)
cd services/listener && npm install && npm run dev
```

Then point a Helius enhanced-transactions webhook at
`POST http://<host>:8787/helius/webhook`, or push events manually:

```bash
curl -X POST localhost:8787/event -H 'content-type: application/json' \
  -d '{"type":"pool_created","token":{"mint":"...","mint_authority":null,
       "freeze_authority":null,"holder_count":300,"top_holder_pct":0.05},
       "pool":{"pool_address":"...","base_mint":"...","liquidity_sol":60,
       "lp_burned_pct":1.0,"price_sol":0.0000001}}'
```

## Safety & scope

This is a **trading tool for one wallet you control**, not a multi-wallet
system. By design it will **not**:

- store private keys (it never has them),
- coordinate multiple wallets, or
- generate wash-trade / fake-volume activity.

Live trading requires `EXECUTION_MODE=live` **and** an operator-supplied
`Signer` + swap router, neither of which is included. Until you add them, every
"fill" is simulated. **Nothing here predicts profit** — memecoins are
overwhelmingly negative-EV; the demo runs on synthetic data.

## Layout

| Path | What |
|------|------|
| `engine/` | Python brain: risk, strategy, portfolio, executor, backtest, API |
| `services/listener/` | Node/TS Helius ingestion → normalized events |
| `dashboard/` | (planned) read-only view of engine state |
| `docs/architecture.md` | deeper design notes |

## Roadmap

- [x] Risk filter, strategy, portfolio caps, paper executor, backtester
- [x] Helius listener + engine API
- [ ] Dashboard (positions, PnL, recent decisions, risk scores)
- [ ] Per-DEX pool adapters (Raydium/Orca/Meteora/pump.fun) for real depth & price
- [ ] **Prediction-markets module** — second adapter into the same engine
- [ ] Telegram/Discord alerts
