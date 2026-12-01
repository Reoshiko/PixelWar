from functools import lru_cache
from typing import Literal

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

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
    cors_origins: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_production_secret(self):
        if self.app_env == "production" and len(self.session_secret.get_secret_value()) < 32:
            raise ValueError("SESSION_SECRET must contain at least 32 characters in production")
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
