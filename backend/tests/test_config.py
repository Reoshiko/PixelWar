import pytest
from pydantic import ValidationError

from app.config import Settings


def settings(**overrides):
    values = {
        "database_url": "postgresql+asyncpg://localhost/test",
        "redis_url": "redis://localhost/0",
        "session_secret": "test-secret",
    }
    values.update(overrides)
    return Settings(**values)


def test_defaults():
    config = settings()
    assert (config.canvas_width, config.canvas_height) == (128, 128)
    assert config.pixel_cooldown_seconds == 5


@pytest.mark.parametrize("field", ["canvas_width", "canvas_height", "pixel_cooldown_seconds"])
def test_invalid_positive_settings(field):
    with pytest.raises(ValidationError):
        settings(**{field: 0})


def test_secrets_are_redacted():
    assert "test-secret" not in repr(settings())


def test_production_requires_long_session_secret():
    with pytest.raises(ValidationError, match="at least 32 characters"):
        settings(app_env="production", session_secret="short")
