from coinworld.backtest import Episode, run_backtest
from coinworld.config import Settings
from coinworld.models import PoolInfo, TokenInfo


# A simulated launch worth entering: clean on-chain, plus the narrative/social/
# chart/cluster analytics a real listener would supply. Without these the
# scorecard correctly parks a coin in AVOID (multiplier 0) and never enters.
_TRADEABLE_META = {
    "market_cap_sol": 400.0,
    "unique_buyers": 80,
    "buy_count": 50,
    "sell_count": 50,
    "chart": "higher_low",
    "meme_strength": 0.8,
    "social_organic": 0.7,
    "market_risk_on": True,
    "cluster": {
        "same_source_cluster_pct": 0.0,
        "fresh_top_wallet_ratio": 0.0,
        "repeat_wallet_ratio": 0.0,
        "confidence": 0.9,
    },
}


def _episode(mint: str, entry_px: float, path: list[float]) -> Episode:
    return Episode(
        token=TokenInfo(
            mint=mint, symbol=mint[:4], mint_authority=None, freeze_authority=None,
            metadata_mutable=False, holder_count=300, top_holder_pct=0.05,
            top10_holder_pct=0.25,
        ),
        pool=PoolInfo(
            pool_address=f"pool-{mint}", base_mint=mint, liquidity_sol=80.0,
            lp_burned_pct=1.0, price_sol=entry_px,
        ),
        price_path=path,
        meta=dict(_TRADEABLE_META),
    )


def _settings() -> Settings:
    return Settings(
        max_position_sol=1.0, max_concurrent_positions=10, max_daily_loss_sol=100.0,
        paper_starting_sol=10.0, default_slippage_bps=100,
    )


def test_winner_takes_profit_on_the_way_up():
    # Price ramps to 5x then comes back; ladder + trailing stop should bank gains.
    path = [1.0, 1.6, 2.1, 3.0, 4.5, 5.0, 3.0, 2.0]
    res = run_backtest([_episode("WIN1", 1.0, path)], _settings())
    assert res.trades == 1
    assert res.realized_pnl_sol > 0
    assert res.return_pct > 0


def test_loser_is_stopped_out():
    # Straight down; stop-loss should cap the loss well above a total wipeout.
    path = [1.0, 0.9, 0.7, 0.6, 0.5, 0.4]
    res = run_backtest([_episode("LOSE1", 1.0, path)], _settings())
    assert res.trades == 1
    # Loss is bounded by the ~35% stop (plus slippage), not -60%.
    assert res.realized_pnl_sol < 0
    assert res.realized_pnl_sol > -0.45  # on a ~1 SOL position


def test_mixed_book_runs_clean():
    eps = [
        _episode("WIN1", 1.0, [1.0, 2.0, 4.0, 6.0, 4.0]),
        _episode("LOSE1", 1.0, [1.0, 0.8, 0.6, 0.5]),
        # Ramps to 2.5x (scaling out on the ladder), then drops through the
        # trailing stop at 1.75 to fully close the remainder.
        _episode("WIN2", 1.0, [1.0, 1.5, 2.0, 2.5, 1.7]),
    ]
    res = run_backtest(eps, _settings())
    assert res.trades == 3
    assert 0.0 <= res.win_rate <= 1.0
    assert res.max_drawdown_pct >= 0.0
