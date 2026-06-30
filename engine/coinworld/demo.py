"""Self-contained demo: `python -m coinworld.demo`

Builds a synthetic batch of token launches — clean winners, clean losers, and
obvious rugs — and runs them through the full stack so you can see the risk
filter reject traps and the strategy manage the survivors. No network, no keys.
"""

from __future__ import annotations

from .backtest import Episode, run_backtest
from .config import Settings
from .models import PoolInfo, TokenInfo
from .risk import evaluate_token


def _tok(mint: str, **kw) -> TokenInfo:
    base = dict(
        symbol=mint[:5], mint_authority=None, freeze_authority=None,
        metadata_mutable=False, holder_count=300, top_holder_pct=0.05,
        top10_holder_pct=0.25,
    )
    base.update(kw)
    return TokenInfo(mint=mint, **base)


def _pool(mint: str, px: float, **kw) -> PoolInfo:
    base = dict(liquidity_sol=80.0, lp_burned_pct=1.0)
    base.update(kw)
    return PoolInfo(pool_address=f"pool-{mint}", base_mint=mint, price_sol=px, **base)


def build_episodes() -> list[Episode]:
    return [
        # Clean winner: 6x runup then fade — ladder + trailing stop bank gains.
        Episode(_tok("MOON1"), _pool("MOON1", 1.0), [1, 1.6, 2.2, 3.5, 5, 6, 4, 2.5]),
        # Clean winner, modest.
        Episode(_tok("RISE1"), _pool("RISE1", 1.0), [1, 1.3, 1.6, 2.0, 1.5, 1.7]),
        # Loser: stop-loss caps the bleed.
        Episode(_tok("DUMP1"), _pool("DUMP1", 1.0), [1, 0.85, 0.7, 0.55, 0.4]),
        # RUG: mint authority still active -> risk filter rejects, never entered.
        Episode(
            _tok("RUG01", mint_authority="Auth1111111111111111111111111111111111111111"),
            _pool("RUG01", 1.0),
            [1, 0.9, 0.01],
        ),
        # RUG: thin liquidity -> rejected.
        Episode(_tok("RUG02"), _pool("RUG02", 1.0, liquidity_sol=1.0), [1, 0.5, 0.01]),
        # RUG: whale holds 60% -> rejected.
        Episode(_tok("RUG03", top_holder_pct=0.6), _pool("RUG03", 1.0), [1, 0.3, 0.01]),
    ]


def main() -> None:
    settings = Settings(
        max_position_sol=1.0, max_concurrent_positions=10, max_daily_loss_sol=100.0,
        paper_starting_sol=10.0, default_slippage_bps=100,
    )
    episodes = build_episodes()

    print("=" * 64)
    print("  CoinWorld — risk filter + strategy demo (PAPER, no network)")
    print("=" * 64)
    print("\nRisk screening:")
    for ep in episodes:
        r = evaluate_token(ep.token, ep.pool)
        verdict = "ENTER " if r.passed else "REJECT"
        print(f"  [{verdict}] {ep.token.mint:7s} score={r.score:.2f} :: {r.reasons[0]}")

    res = run_backtest(episodes, settings)
    print("\nBacktest result (paper):")
    for k, v in res.as_dict().items():
        print(f"  {k:22s} {v}")
    print("\nNote: rugs were filtered pre-entry, so their -99% paths never hit the book.")
    print("This is a demo on synthetic data — not a prediction of live performance.\n")


if __name__ == "__main__":
    main()
