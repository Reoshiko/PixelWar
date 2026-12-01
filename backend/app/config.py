from functools import lru_cache
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    app_host: str = "127.0.0.1"
    app_port: int = Field(default=8000, ge=1, le=65535)
    app_env: Literal["development", "test", "production"] = "development"
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] = "INFO"
    database_url: SecretStr
    redis_url: SecretStr
    session_secret: SecretStr
    session_ttl_seconds: int = Field(default=2592000, gt=0)
    cookie_secure: bool = False
    canvas_width: int = Field(default=128, ge=1, le=4096)
    canvas_height: int = Field(default=128, ge=1, le=4096)
    pixel_cooldown_seconds: int = Field(default=5, gt=0)
    cors_origins: list[str] = []


@lru_cache
def get_settings() -> Settings:
    return Settings()
