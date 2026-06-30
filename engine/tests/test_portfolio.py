import pytest

from coinworld.config import Settings
from coinworld.models import Fill, SignalAction
from coinworld.portfolio import Portfolio, RiskCapBreach


def _settings(**kw) -> Settings:
    base = dict(
        max_position_sol=1.0,
        max_concurrent_positions=2,
        max_daily_loss_sol=5.0,
        paper_starting_sol=10.0,
    )
    base.update(kw)
    return Settings(**base)


def _buy_fill(mint: str, size_sol: float, price: float) -> Fill:
    qty = size_sol / price
    return Fill(
        mint=mint, action=SignalAction.BUY, qty_tokens=qty,
        price_sol=price, value_sol=-size_sol,
    )


def _sell_fill(mint: str, qty: float, price: float) -> Fill:
    return Fill(
        mint=mint, action=SignalAction.SELL, qty_tokens=qty,
        price_sol=price, value_sol=qty * price,
    )


def test_buy_then_profitable_sell_updates_cash_and_pnl():
    pf = Portfolio(_settings())
    pf.apply_fill(_buy_fill("A", 1.0, 1.0))  # 1 token
    assert pf.cash_sol == pytest.approx(9.0)
    pf.apply_fill(_sell_fill("A", 1.0, 2.0))  # sell at 2x
    assert pf.cash_sol == pytest.approx(11.0)
    assert pf.realized_pnl_total() == pytest.approx(1.0)


def test_size_buy_respects_per_position_cap():
    pf = Portfolio(_settings(max_position_sol=0.5))
    assert pf.size_buy(2.0) == pytest.approx(0.5)


def test_cannot_exceed_max_concurrent_positions():
    pf = Portfolio(_settings(max_concurrent_positions=1))
    pf.apply_fill(_buy_fill("A", 1.0, 1.0))
    ok, why = pf.can_open("B", 1.0)
    assert not ok
    assert "concurrent" in why


def test_double_open_same_token_blocked():
    pf = Portfolio(_settings())
    pf.apply_fill(_buy_fill("A", 1.0, 1.0))
    ok, _ = pf.can_open("A", 1.0)
    assert not ok


def test_partial_sell_keeps_position_open():
    pf = Portfolio(_settings())
    pf.apply_fill(_buy_fill("A", 1.0, 1.0))  # 1 token
    pf.apply_fill(_sell_fill("A", 0.5, 2.0))  # sell half
    assert "A" in pf.positions
    assert pf.positions["A"].qty_tokens == pytest.approx(0.5)


def test_daily_loss_kill_switch():
    pf = Portfolio(_settings(max_daily_loss_sol=0.5))
    pf.apply_fill(_buy_fill("A", 1.0, 1.0))
    pf.apply_fill(_sell_fill("A", 1.0, 0.2))  # realize -0.8 SOL loss
    ok, why = pf.can_open("B", 1.0)
    assert not ok
    assert "kill" in why.lower()


def test_sell_without_position_raises():
    pf = Portfolio(_settings())
    with pytest.raises(RiskCapBreach):
        pf.apply_fill(_sell_fill("ghost", 1.0, 1.0))
