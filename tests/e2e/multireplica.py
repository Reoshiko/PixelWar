"""Run real multi-backend and dependency-failure checks against isolated local services."""
import asyncio
import json
import os
import subprocess
import time
from contextlib import suppress

import httpx
import websockets

DB = os.getenv("DATABASE_URL", "postgresql+asyncpg://pixelwar:pixelwar@127.0.0.1:55439/pixelwar")
REDIS = os.getenv("REDIS_URL", "redis://127.0.0.1:56389/0")
SECRET = os.getenv("SESSION_SECRET", "multireplica-secret-value-over-32-characters")
ENV = {**os.environ, "DATABASE_URL": DB, "REDIS_URL": REDIS, "SESSION_SECRET": SECRET, "PIXEL_COOLDOWN_SECONDS": "5"}
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
BACKEND = os.path.join(ROOT, "backend")


def start(port):
    return subprocess.Popen(
        ["uv", "run", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(port)],
        cwd=BACKEND,
        env=ENV,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


async def ready(port, timeout=20):
    deadline = time.monotonic() + timeout
    async with httpx.AsyncClient() as client:
        while time.monotonic() < deadline:
            try:
                response = await client.get(f"http://127.0.0.1:{port}/readyz", timeout=1)
                if response.status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            await asyncio.sleep(0.2)
    raise RuntimeError(f"backend on port {port} did not become ready")


async def expect_json(socket):
    return json.loads(await asyncio.wait_for(socket.recv(), timeout=6))


async def main():
    subprocess.run(["uv", "run", "alembic", "upgrade", "head"], cwd=BACKEND, env=ENV, check=True)
    a, b = start(58000), start(58001)
    try:
        await asyncio.gather(ready(58000), ready(58001))
        async with httpx.AsyncClient() as player_a, httpx.AsyncClient() as player_b:
            session_a = (await player_a.post("http://127.0.0.1:58000/api/v1/session", json={"nickname": f"scale_{int(time.time())}"})).json()
            nick = session_a["nickname"]
            await player_b.post("http://127.0.0.1:58001/api/v1/session", json={"nickname": nick})
            cookie_a = player_a.cookies.get("pixelwar_session")
            cookie_b = player_b.cookies.get("pixelwar_session")
            async with websockets.connect("ws://127.0.0.1:58000/ws", additional_headers={"Cookie": f"pixelwar_session={cookie_a}"}, proxy=None) as ws_a, websockets.connect("ws://127.0.0.1:58001/ws", additional_headers={"Cookie": f"pixelwar_session={cookie_b}"}, proxy=None) as ws_b:
                assert (await expect_json(ws_a))["type"] == "snapshot"
                assert (await expect_json(ws_b))["type"] == "snapshot"
                placed = await player_a.post("http://127.0.0.1:58000/api/v1/pixels", json={"x": 45, "y": 46, "color": "#e50000"})
                assert placed.status_code == 200
                assert (await expect_json(ws_b))["version"] == 1
                denied = await player_b.post("http://127.0.0.1:58001/api/v1/pixels", json={"x": 46, "y": 46, "color": "#ffffff"})
                assert denied.status_code == 429
                print("PASS: Redis Pub/Sub delivered A's event to B; distributed cooldown rejected B")

                a.terminate()
                a.wait(timeout=10)
                a = start(58000)
                await ready(58000)
                async with websockets.connect("ws://127.0.0.1:58000/ws", additional_headers={"Cookie": f"pixelwar_session={cookie_a}"}, proxy=None) as recovered:
                    snapshot = await expect_json(recovered)
                    assert snapshot["type"] == "snapshot" and any(p["x"] == 45 and p["y"] == 46 for p in snapshot["pixels"])
                print("PASS: backend A restart recovered the persisted canvas through WebSocket snapshot")

            async with httpx.AsyncClient() as user_c, httpx.AsyncClient() as user_d:
                await user_c.post("http://127.0.0.1:58000/api/v1/session", json={"nickname": f"racec_{int(time.time())}"})
                await user_d.post("http://127.0.0.1:58001/api/v1/session", json={"nickname": f"raced_{int(time.time())}"})
                requests = await asyncio.gather(
                    user_c.post("http://127.0.0.1:58000/api/v1/pixels", json={"x": 51, "y": 52, "color": "#02be01"}),
                    user_d.post("http://127.0.0.1:58001/api/v1/pixels", json={"x": 51, "y": 52, "color": "#0000ea"}),
                )
                assert [r.status_code for r in requests] == [200, 200]
                assert sorted(r.json()["version"] for r in requests) == [1, 2]
            print("PASS: concurrent writes to the same pixel received monotonic versions")

            subprocess.run(["docker", "restart", "pixelwar-redis-test"], check=True, stdout=subprocess.DEVNULL)
            await asyncio.sleep(1)
            await ready(58000)
            board = (await player_a.get("http://127.0.0.1:58000/api/v1/canvas")).json()
            assert any(p["x"] == 45 and p["y"] == 46 for p in board["pixels"])
            print("PASS: Redis restart did not affect PostgreSQL canvas data")

            subprocess.run(["docker", "stop", "pixelwar-pg-test"], check=True, stdout=subprocess.DEVNULL)
            await asyncio.sleep(0.3)
            assert (await player_a.get("http://127.0.0.1:58000/healthz")).status_code == 200
            assert (await player_a.get("http://127.0.0.1:58000/readyz")).status_code == 503
            subprocess.run(["docker", "start", "pixelwar-pg-test"], check=True, stdout=subprocess.DEVNULL)
            await ready(58000, timeout=30)
            print("PASS: health stayed live and readiness failed/recovered with PostgreSQL")

            subprocess.run(["docker", "stop", "pixelwar-redis-test"], check=True, stdout=subprocess.DEVNULL)
            await asyncio.sleep(0.3)
            assert (await player_a.get("http://127.0.0.1:58000/readyz")).status_code == 503
            denied_on_failure = await player_a.post("http://127.0.0.1:58000/api/v1/pixels", json={"x": 54, "y": 55, "color": "#ffa7d1"})
            assert denied_on_failure.status_code == 503
            subprocess.run(["docker", "start", "pixelwar-redis-test"], check=True, stdout=subprocess.DEVNULL)
            await ready(58000, timeout=30)
            print("PASS: Redis outage failed readiness and pixel placement closed safely; service recovered")
    finally:
        for process in (a, b):
            if process.poll() is None:
                process.terminate()
                with suppress(subprocess.TimeoutExpired):
                    process.wait(timeout=10)


if __name__ == "__main__":
    asyncio.run(main())
