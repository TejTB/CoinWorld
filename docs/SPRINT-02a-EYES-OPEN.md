# Sprint-02a — "Eyes Open"

**Repo:** `TejTB/CoinWorld` · branch `claude/solana-crypto-transactions-j86duh` (base = First Light `d59e0ea`)
**Predecessor:** Sprint-01 "First Light" (scorecard in live path, LivenessGate, persistence, pump.fun/Raydium adapters)
**This sprint does NOT calibrate outcomes.** It proves we can *see* — that a live mid-curve token can reach liveness-complete on real enrichment, and it instruments the funnel so we know how rare that is. Outcome definitions, resolver, and calibration are Sprint-02b.

---

## Why this sprint exists (the blocker)

`engine/coinworld/liveness.py` requires five real fields before a decision is liveness-complete:

```
liquidity_sol · price_sol · lp_status · top_holder_pct · same_source_cluster_pct
```

`liquidity_sol` / `price_sol` / `lp_status` are already produced by `PumpFunAdapter` (real reserves, not virtual). **`top_holder_pct` and `same_source_cluster_pct` are not populated on the live path** — `helius.ts::enrichToken` only calls DAS `getAsset` (authorities + metadata, no holders). Until they are, `build_liveness` can never stamp them, every live decision stays incomplete/paper, and the Sprint-02b calibration population is empty. Fix the eyes before measuring what they see.

**Regime (locked, from the code):** primary cohort = **mid-curve, pre-migration** pump.fun tokens that have crossed the *real* liquidity floor (`RiskConfig.min_liquidity_sol = 5.0`) and are liveness-complete. Not t=0 (the virtual-reserve guard correctly rejects it). Graduation/post-migration is a *separately-logged comparison cohort only* — not a DoD target for this sprint.

---

## Non-goals (explicitly out of scope for 02a)

- No outcome definitions, no resolver, no calibration report (→ 02b).
- No live execution, no signer, no live money (paper only).
- No alerts, no dashboard.
- No score→probability mapping / Brier (deferred; a band is ordinal, not a probability).

---

## Diagnostic pass first (before any build)

Run read-only agents to confirm current state, feed a lead report, then human approval gate before implementation:

1. Confirm `top_holder_pct` / `top10_holder_pct` / `holder_count` are genuinely unset on the live path today (grep listener + `_present_required_fields` in `score_inputs.py`).
2. Confirm whether the cluster walk (`analytics/collectClusterReport.ts`) runs live or is behind a default-off flag, and what it needs (Helius key, RPC).
3. Confirm the pump.fun bonding-curve reserve account and the PumpSwap/Raydium vaults are NOT already excluded anywhere from a top-holder calc (they aren't — this is the trap in Task 1).

No code until this report is reviewed.

---

## Tasks

### Task 0 — Enablement & runbook
- Wire `HELIUS_API_KEY` via `.env` only (never committed; secret scan must stay clean).
- Enable the live cluster walk for observe mode behind the key + confidence gating (`MIN_CLUSTER_CONFIDENCE = 0.4`).
- Add a short **operator runbook** to `README.md`: how to set the key, start listener + engine, launch observe mode, and where the funnel report lands.

### Task 1 — Live holder enrichment ⚠️ HIGHEST-RISK TASK
Populate on the live path and stamp `received_at.top_holder_pct`:
- `top_holder_pct` — largest single **owner** share (see owner-vs-account note below).
- `top10_holder_pct` — top-N bounded (honest label: this is "top-N from `getTokenLargestAccounts`", which returns ≤20 accounts, not a full holder scan).
- `holder_count` — **only** if a paginated owner scan is implemented; otherwise leave `None`. **Do not fabricate a holder count.**

**⚠️ The trap that will silently kill the sprint — exclude non-holder accounts before computing concentration:**
- Pre-migration, the **bonding-curve PDA's associated token account holds all unsold supply** — `getTokenLargestAccounts` will return it as the #1 "holder" at ~80–95%. Naively taken, every mid-curve token looks maximally concentrated and hard-fails the concentration gate. You would reject the entire population for an artifact and it would look like "no candidates," not a bug.
- Post-migration, the **PumpSwap / Raydium LP vault** is the same trap.
- Implement an explicit **known-non-holder filter** (bonding-curve PDA + its ATA, AMM pool vaults, mint/freeze authority accounts, burn address) applied *before* concentration is computed.
- **Owner vs token-account:** concentration must be by owning wallet, not raw token account (one owner can split across accounts). Resolve token accounts → owners where feasible; if not fully resolvable, label the metric honestly as account-level and note the limitation.

**Acceptance Test C (mirror the style of `test_virtual_reserve_liquidity_guard.py`):** on a pre-migration fixture, prove that including the bonding-curve reserve account yields a false ~90% top-holder (which would hard-fail), and that the exclusion filter yields the true post-exclusion concentration. Make the distinction load-bearing, not cosmetic.

### Task 2 — Live cluster walk
Behind `HELIUS_API_KEY`, output and stamp `received_at.same_source_cluster_pct`:
- `same_source_cluster_pct`, `fresh_top_wallet_ratio`, `repeat_wallet_ratio`, `confidence`, `hops`, `sampled_holders`.
- Honor the existing confidence gate: below `MIN_CLUSTER_CONFIDENCE`, pass fields as **unknown (None)** and leave liveness incomplete — do **not** report a clean cluster from sparse/rate-limited data.
- Bound the walk (cap `sampled_holders`, cap `hops`, exponential backoff on 429) — this + Task 1 is the Helius rate-limit / cost center.

### Task 3 — Funnel instrumentation (the honesty mechanism)
Record how many launches reach each stage, append-only, queryable:

```
detected → decoded → real-liquidity known → crossed real-liquidity floor →
holder-enriched → cluster-confident → liveness-complete → risk-gate-passed → score-banded
```

- Prefer extending the existing decision logging in `store.py` (every event gets a row with the stage it reached and, on stop, the `LivenessReport.missing_fields` reason) rather than new infra.
- Add a `funnel_report()` that aggregates counts per stage. This is what lets 02b say "calibration applies to X% of observed launches," instead of pretending the number generalizes.

### Task 4 — Tests
- **Positive liveness test:** a normalized live-style event with all five required fields present + real `received_at` → `Liveness.report().complete is True and .fresh is True`.
- **Negative liveness test:** same event missing holder OR cluster fields → stays incomplete → decision stays paper (`execution_mode_reason` records the missing fields).
- **Acceptance Test C** (curve-account exclusion, above).
- Cluster confidence test: below-threshold report → fields None, liveness incomplete.

### Task 5 — Observe smoke run (2–6h)
- Run listener + engine live in **paper** mode against real pump.fun flow.
- Success = **at least one real mid-curve token reaches liveness-complete** AND the funnel report populates every stage with counts.
- Capture the funnel snapshot in the sprint notes. If nothing reaches liveness-complete within Helius rate limits at launch cadence, **that is the finding** — report it honestly (it means enrichment throughput, not the score, is the current blocker). Do not loosen gates to force a pass.

---

## Definition of Done

**Spine (one sentence):** a live mid-curve token became liveness-complete on real enrichment, and the funnel report shows how many of N observed launches got there.

- [ ] `HELIUS_API_KEY` via env only; secret scan clean.
- [ ] `top_holder_pct` (+ `top10_holder_pct`, `holder_count` where honestly possible) populated live with the **non-holder-account exclusion filter**.
- [ ] Live cluster walk populates cluster fields behind the key + confidence gate.
- [ ] Funnel counts recorded at every stage; `funnel_report()` returns them.
- [ ] Positive + negative liveness tests, cluster-confidence test, and **Acceptance Test C** all present and green.
- [ ] One 2–6h observe smoke run completed; funnel snapshot captured.
- [ ] Impeccable green: engine `ruff` + `mypy` + `pytest`; listener `tsc` + `vitest`; secret scan.
- [ ] No outcomes/resolver/calibration, no live execution, no alerts, no dashboard.

---

## Checkpoint gate → Sprint-02b

02a answers one question: **can we reach liveness-complete on live mid-curve tokens, and how often?**
- If yes and the funnel yield is workable → proceed to 02b (outcome definitions, resolver, calibration; conclusion gated on **N resolved tokens (~150–200 provisional floor), not calendar days**).
- If enrichment can't reach liveness-complete within rate limits → 02b is blocked; the next sprint is an enrichment/throughput fix, not calibration. Surface this rather than papering over it.

## Deferred to Sprint-02b (do not start here)
Outcome definitions (`rug/dead/slow_bleed/graduated/survived_N`) with immutability guard · append-only `outcomes` table + resolver with leakage guards · calibration report behind `calibration_sufficient` · lift/separation metrics · multi-day sample to N · graduation cohort comparison.
