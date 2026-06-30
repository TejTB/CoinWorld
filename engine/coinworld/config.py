"""Configuration and hard risk caps.

Everything that controls how much money can move lives here so it is auditable
in one place. The strategy may choose to risk *less* than these caps, never more.
"""

from __future__ import annotations

from enum import Enum
from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class ExecutionMode(str, Enum):
    PAPER = "paper"  # simulate fills; never touches chain (default)
    LIVE = "live"  # submit real swaps; requires a configured signer


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore"
    )

    # --- Data provider ---
    helius_api_key: str = ""
    helius_rpc_url: str = "https://mainnet.helius-rpc.com/"

    # --- Engine server ---
    engine_host: str = "127.0.0.1"
    engine_port: int = 8000
    database_url: str = "sqlite:///./data/coinworld.sqlite"

    # --- Execution ---
    execution_mode: ExecutionMode = ExecutionMode.PAPER
    trading_wallet_pubkey: str = ""
    default_slippage_bps: int = 100  # 1.00%

    # --- Hard risk caps (the strategy may never exceed these) ---
    max_position_sol: float = Field(0.5, gt=0)
    max_concurrent_positions: int = Field(5, gt=0)
    max_daily_loss_sol: float = Field(2.0, gt=0)

    # Starting paper balance for simulation / backtests.
    paper_starting_sol: float = Field(10.0, gt=0)

    @property
    def is_live(self) -> bool:
        return self.execution_mode == ExecutionMode.LIVE


@lru_cache
def get_settings() -> Settings:
    return Settings()
