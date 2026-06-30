# Strategy spec → code mapping

The "A+ Meme Coin Fast Trade System" maps directly onto the engine. This doc is
the bridge between the playbook and the modules that implement it.

## The 7 gates → modules

| Framework layer | Where it lives | Status |
|-----------------|----------------|--------|
| 1. Safety gate (hard NO-TRADE) | `risk.py` → `evaluate_token` (hard gates) | ✅ |
| 2. Liquidity gate | `scorecard.py` liquidity category + risk floor | ✅ |
| 3. Holder/wallet gate | `risk.py` concentration + `scorecard.py` wallet behaviour | ✅ |
| 4. Volume quality gate | `scorecard.py` volume category | ✅ (needs listener feed) |
| 5. Narrative/social gate | `scorecard.py` narrative + social | ⚠️ inputs supplied externally |
| 6. Chart/entry trigger | `scorecard.py` chart + `strategy.py` entries | ⚠️ entry models partial |
| 7. Exit/risk system | `strategy.py` + `portfolio.py` caps | ✅ |

## The 100-point scorecard

Implemented in `scorecard.py::score_coin`. Weights match the framework's table:

```
contract safety 15 | liquidity 15 | holder distribution 15 | wallet behaviour 10
volume quality 10 | chart structure 10 | narrative/meme 15 | social 5 | timing 5
```

Bands and actions:

| Score | Band | Size multiplier (`BAND_SIZE_MULTIPLIER`) |
|------:|------|------|
| 85–100 | `A+` | 1.0 |
| 75–84 | `good` | 0.6 |
| 65–74 | `small` | 0.3 |
| 50–64 | `avoid` | 0.0 |
| <50 / any red flag | `no_trade` | 0.0 |

**Hard rule honored in code:** any red flag (active mint/freeze authority,
removable LP, deployer selling, whale concentration, sub-floor liquidity) forces
`band = NO_TRADE` regardless of total — exactly "any hard red flag: no trade".

**Conservative-by-default:** unknown narrative/social score 0, so the bot cannot
reach the A+ band on automated on-chain data alone. It will not size up on a coin
it cannot fully assess. Narrative/social/chart inputs are supplied by an operator
(or a future social-signal module).

## Exit system → `strategy.py`

The framework's tiered exit is the strategy's exit logic:

| Framework | Code |
|-----------|------|
| Trim +30–50% | `take_profit_ladder` rung 1 |
| Trim +75–120% | rung 2 |
| Moonbag with trailing stop | `trailing_stop_pct` after `trailing_arm_multiple` |
| Invalidation / max loss | `stop_loss_pct` (hard) + `max_hold_seconds` (time stop) |
| "Don't round-trip" | trailing stop banks gains once armed |

**Moonbag is intentional, not a bug.** The take-profit ladder sells 25% + 25% +
25% = **75% of the position across its three rungs, deliberately leaving a 25%
"moonbag" to ride.** Memecoin returns are fat-tailed: most of the total return
comes from the rare coin that runs 10–100x, so we bank the bulk on the way up
(de-risking to house money) while keeping a slice exposed to the tail, managed by
the trailing stop. Selling 100% on the ladder would cap the exact outcome the
whole asymmetric-risk design exists to capture. Do not "fix" the ladder to sum to
100%.

## Position sizing → `portfolio.py` + bands

`Position size = amount willing to lose / invalidation %` is honored by combining
the per-position cap with the band multiplier, then clamped by `portfolio.size_buy`
and the concurrent-position + daily-loss kill switches.

## Still to wire (good next tasks)

- **Listener → volume/holder feeds:** compute unique buyers, repeat-wallet ratio,
  holder trend, and same-source clusters from Helius tx streams and put them on
  `ScoreInputs`. (Per-DEX pool adapters give real liquidity/price/LP-burn.)
- **Entry models B/C in `strategy.py`:** higher-low reclaim and consolidation
  breakout as explicit triggers (currently the scorecard's `chart` field scores
  structure; the trigger logic that fires the buy is partial).
- **Wire scorecard into the trader:** use `score_coin` + `BAND_SIZE_MULTIPLIER`
  to scale entry size, replacing the risk-score-only sizing in `strategy.py`.
- **Daily discipline rules:** max trades/session, stop after 2 losses, no revenge
  trades — enforce in the trader loop.
