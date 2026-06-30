# Architecture

CoinWorld is split into a **Node listener** (I/O with the chain via Helius) and
a **Python engine** (all decision logic). The split is deliberate: Node has the
best Solana data tooling, while Python is better for the risk/strategy/backtest
math — and keeping the engine free of network I/O makes it fully deterministic
and unit-testable.

```
┌──────────────┐   normalized     ┌─────────────────────────────────────────┐
│  Listener    │   MarketEvent    │                Engine                    │
│  (Node/TS)   │ ───────────────▶ │  risk → strategy → portfolio → executor  │
│              │   POST /events   │                                          │
│  Helius DAS  │   POST /price    │  state: positions, PnL, decision log     │
└──────────────┘                  └─────────────────────────────────────────┘
        ▲                                          │
        │ webhook                                  │ GET /state
   Helius enhanced tx                         Dashboard (planned)
```

## Why these boundaries

- **The engine never makes network calls.** Everything it needs arrives as a
  `MarketEvent`. That means the entire decision path is reproducible from a
  recorded event stream — which is exactly what the backtester replays.
- **The wire contract is the engine's Pydantic models.** `services/listener/
  src/types.ts` mirrors `engine/coinworld/models.py`. The engine validates every
  inbound payload, so a malformed event is rejected, not acted on.
- **Risk is a pure function.** `evaluate_token(token, pool, cfg)` has no
  hidden state, so every rejection is explained and testable.

## Decision flow

1. **Event in.** Listener normalizes a Helius enhanced transaction into a
   `MarketEvent` and POSTs it to `/events`. Unknown fields are left `null`.
2. **Risk gate.** `evaluate_token` applies hard gates (mint/freeze authority,
   liquidity floor, LP burned/locked, whale concentration). Fail → skip.
3. **Strategy.** `evaluate_entry` sizes a BUY by risk-driven confidence.
4. **Portfolio guard.** Clamp to per-position cap & cash; check concurrent-
   position limit and the daily-loss kill switch. Breach → blocked.
5. **Execute.** Paper executor simulates the fill with a pessimistic slippage
   model; portfolio books it.
6. **Manage.** Each price tick runs `manage_position`: stop-loss, time-stop,
   trailing stop, and a take-profit ladder, in that priority.

## Conservative-by-default risk posture

The filter assumes the worst when data is missing. A token with unknown holder
distribution or undecoded pool depth **does not pass**. This costs some real
opportunities but avoids the failure mode that actually drains accounts —
buying a trap because a field was empty.

## Extending to prediction markets

The engine is market-agnostic: it consumes `MarketEvent`/price ticks and emits
`Signal`s. A prediction-markets adapter (e.g. a Solana market venue) would:

- map market/outcome state into the same event shapes,
- swap the memecoin `RiskConfig` for a market-quality filter (resolution
  source, liquidity, time-to-resolution, oracle trust),
- reuse the identical portfolio caps and executor.

See `engine/coinworld/prediction_markets.py` for the placeholder adapter.

## What's intentionally NOT here

- No private keys, no signer, no live swap router.
- No multi-wallet orchestration or volume generation.
- These omissions are the design, not a TODO. CoinWorld trades **one** wallet.
