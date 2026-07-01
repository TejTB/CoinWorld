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
  Helius ──▶ Listener (Node/TS) ──▶ Engine (Python) ──────▶ Paper executor ──▶ SQLite
            real pool decode +     scorecard → band-size     (live gated by      positions,
            cluster analytics      → LivenessGate → caps      LivenessGate)       fills, decisions
```

- **Risk filter** (`engine/coinworld/risk.py`) — rejects likely rugs *before*
  entry: active mint/freeze authority, thin liquidity, un-burned/un-locked LP,
  whale concentration, too few holders. Missing data counts **against** a token.
  It is the non-negotiable hard gate inside the scorecard.
- **Scorecard** (`scorecard.py` + `score_inputs.py`) — a 100-point ranking with
  hard red-flag gates. A coin must clear every gate, then its band (A+/good/small)
  drives position size. Unknown narrative/social score 0, so automated-only data
  can never reach A+ — the bot won't size up on a coin it can't fully assess.
- **LivenessGate** (`liveness.py`) — every input carries a `received_at`; a live
  trade is only permitted when all required real fields are present and fresh,
  else the path falls back to paper with the reason logged. The architecture
  refuses to lie about how live it is.
- **Strategy** (`strategy.py`) — asymmetric exits: hard stop-loss + time-stop cap
  the downside; a take-profit ladder scales out 75% (keeping a 25% moonbag); a
  trailing stop lets winners run.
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
pytest -q                         # 77 tests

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

## Observe mode (live enrichment, paper only)

"Observe mode" runs the full pipeline against real pump.fun flow in **paper**
mode to measure how often a live mid-curve token reaches liveness-complete. It
requires a Helius key and makes real (paid) RPC calls, so it is **off by
default** — nothing calls Helius unless you opt in.

```bash
# 1. Provide your key (NEVER commit .env; only .env.example is tracked)
cp .env.example .env
#   set HELIUS_API_KEY=<your key>   (leave EXECUTION_MODE=paper)

# 2. Start the engine API (serves /state and the funnel report)
cd engine && uvicorn coinworld.api:app --port 8000

# 3. Start the listener with the live launch feed + enrichment enabled.
#    The listener reads process.env directly (no dotenv), so EXPORT the .env
#    into the shell first — this is the operator's env-loading step:
cd services/listener
set -a; . ../../.env; set +a          # export HELIUS_API_KEY etc. into the env
LIVE_FEED=1 LIVE_ENRICH=1 npm run dev
```

Two independent flags, both **OFF by default** and both requiring a Helius key:

- **`LIVE_FEED=1`** — subscribe to real pump.fun launches over a Helius
  WebSocket and push each one through the *same* intake path as an inbound
  webhook. This is what makes the funnel's `detected` stage populate from live
  flow. With it unset the listener is a pure receiver (HTTP intake only), exactly
  as before. The feed logs its active subscription mode at startup (`logs` by
  default, or `transactions` via `LAUNCH_FEED_MODE=transactions` on a paid plan)
  and rate-limits outbound RPC to `LAUNCH_FEED_RPS` admissions/sec (default 5).
- **`LIVE_ENRICH=1`** — spend paid RPC to compute holder/cluster fields, but only
  for **floor-crossing** candidates (real liquidity ≥ `RiskConfig.min_liquidity_sol`),
  which is what keeps Helius credit usage bounded.
- **`TRACK_YIELD=1`** — (needs `LIVE_FEED=1`) re-poll each detected launch's
  bonding curve for a bounded window (`TRACK_WINDOW_MIN`, default 30m; cadence
  `TRACK_POLL_S`, default 20s; cap `MAX_TRACKED`, default 300, oldest evicted)
  to measure what fraction of launches ever cross the floor and how fast.
  Polls are batched (≤100 curves per RPC call), terminal records land in the
  engine's own append-only table, and `GET /yield` serves the report.

For each floor-crossing mint the listener actively fetches the bonding-curve
account and largest holders, applies the **non-holder exclusion filter** (so the
bonding-curve reserve isn't mistaken for a 90% whale), runs the funder-cluster
walk (behind the confidence gate), and forwards a fully-stamped event. A launch
feed that detects launches but finds **zero floor-crossers is a correct result**,
not a failure — most fresh launches sit far below the liquidity floor, and the
gates are never loosened to force one through.

The **funnel report** — how many observed launches reached each stage
(`detected → … → liveness_complete → score_banded`) — is produced by
`store.funnel_report()` and surfaced on the engine API. This is the honest
denominator for any later calibration: "applies to X% of observed launches."

> **Note:** the deferred 2–6h live-observe smoke run needs a Helius key. Without
> one the full path is exercised by fixtures/mocks (all tests green); with a key,
> the run above populates the funnel with real counts. Gates are never loosened to
> force a candidate through — a low yield is a throughput finding, not a pass.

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
- [x] 100-point scorecard with hard red-flag gates → band-driven sizing
- [x] LivenessGate — refuses any live path on stale/stubbed/null data
- [x] Real pump.fun + Raydium pool decode (real depth/price/LP from chain data)
- [x] Funding-cluster detector v0 (same-source / fresh-wallet / repeat ratios)
- [x] SQLite persistence — positions, fills, decisions, ladder, kill-switch
      survive a restart
- [ ] Live swap routing (still `NotImplementedError` — bring your own signer)
- [ ] Dashboard (positions, PnL, recent decisions, scorecards)
- [ ] **Prediction-markets module** — second adapter into the same engine
- [ ] Telegram/Discord alerts
