import asyncio
import os
import pytest

os.environ.setdefault(
    "DATABASE_URL", "postgresql+asyncpg://pixelwar:pixelwar@127.0.0.1:55439/pixelwar"
)
os.environ.setdefault("REDIS_URL", "redis://127.0.0.1:56389/0")
os.environ.setdefault("SESSION_SECRET", "test-secret-for-pixelwar-tests")
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from app.main import DbSession, app, redis

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
async def reset_database():
    if os.getenv("PIXELWAR_INTEGRATION") != "1":
        pytest.skip("Set PIXELWAR_INTEGRATION=1 with PostgreSQL and Redis running")
    await redis.flushdb()
    async with DbSession() as db:
        await db.execute(
            text("TRUNCATE pixel_history, pixels, sessions, users RESTART IDENTITY CASCADE")
        )
        await db.commit()
    yield


@pytest.fixture
async def client():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        yield http


async def login(client, nickname="painter"):
    response = await client.post("/api/v1/session", json={"nickname": nickname})
    assert response.status_code == 200
    return response.json()


async def test_health_config_and_session(client):
    assert (await client.get("/healthz")).json() == {"status": "ok"}
    assert (await client.get("/readyz")).status_code == 200
    assert (await client.get("/api/v1/config")).json()["width"] == 128
    player = await login(client)
    assert (await client.get("/api/v1/session")).json() == player


async def test_place_canvas_history_leaderboard_and_cooldown(client):
    await login(client)
    response = await client.post("/api/v1/pixels", json={"x": 3, "y": 5, "color": "#e50000"})
    assert response.status_code == 200, response.text
    assert response.json()["version"] == 1
    assert (
        await client.post("/api/v1/pixels", json={"x": 3, "y": 5, "color": "#ffffff"})
    ).status_code == 429
    board = await client.get("/api/v1/canvas")
    assert board.json()["pixels"] == [{"x": 3, "y": 5, "color": "#e50000", "version": 1}]
    stats = (await client.get("/api/v1/stats")).json()
    assert (stats["total_pixels"], stats["unique_pixels"]) == (1, 1)
    assert (await client.get("/api/v1/leaderboard")).json()[0]["pixels"] == 1


async def test_pixel_validation(client):
    await login(client)
    assert (
        await client.post("/api/v1/pixels", json={"x": 128, "y": 0, "color": "#ffffff"})
    ).status_code == 422
    assert (
        await client.post("/api/v1/pixels", json={"x": 0, "y": 0, "color": "#010101"})
    ).status_code == 422


async def test_session_delete(client):
    await login(client)
    assert (await client.delete("/api/v1/session")).status_code == 204
    assert (await client.get("/api/v1/session")).status_code == 401


async def test_concurrent_users_update_pixel_with_monotonic_history(client):
    first_client = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    second_client = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    first = await login(first_client, "first_artist")
    second = await login(second_client, "second_artist")
    responses = await asyncio.gather(
        first_client.post("/api/v1/pixels", json={"x": 9, "y": 9, "color": "#e50000"}),
        second_client.post("/api/v1/pixels", json={"x": 9, "y": 9, "color": "#0000ea"}),
    )
    await first_client.aclose()
    await second_client.aclose()
    assert [response.status_code for response in responses] == [200, 200]
    async with DbSession() as db:
        history = (
            (
                await db.execute(
                    text("SELECT version FROM pixel_history WHERE x=9 AND y=9 ORDER BY version")
                )
            )
            .scalars()
            .all()
        )
    assert history == [1, 2]
    assert first["nickname"] != second["nickname"]


async def test_pubsub_publish_and_postgres_survives_redis_flush(client):
    await login(client, "pubsub_artist")
    async with redis.pubsub() as subscriber:
        await subscriber.subscribe("pixelwar:events")
        await subscriber.get_message(ignore_subscribe_messages=True, timeout=1)
        response = await client.post("/api/v1/pixels", json={"x": 14, "y": 17, "color": "#02be01"})
        assert response.status_code == 200
        message = await subscriber.get_message(ignore_subscribe_messages=True, timeout=2)
        assert message is not None
        import json

        assert json.loads(message["data"])["version"] == 1
    await redis.flushdb()
    board = await client.get("/api/v1/canvas")
    assert any(pixel["x"] == 14 and pixel["y"] == 17 for pixel in board.json()["pixels"])


async def test_nickname_is_case_insensitive(client):
    first = await login(client, "CasePilot")
    second = await login(client, "casepilot")
    assert first["id"] == second["id"]
