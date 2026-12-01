import asyncio
import hashlib
import hmac
import json
import logging
import secrets
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timezone

from fastapi import Cookie, FastAPI, HTTPException, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from sqlalchemy import (
    BigInteger,
    DateTime,
    ForeignKey,
    Integer,
    Index,
    String,
    UniqueConstraint,
    func,
    select,
    text,
)
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.exc import IntegrityError
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.pool import NullPool
from redis.asyncio import Redis

from app.config import get_settings

settings = get_settings()
logging.basicConfig(
    level=settings.log_level, format="%(asctime)s %(levelname)s %(name)s %(message)s"
)
log = logging.getLogger("pixelwar")


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"
    __table_args__ = (Index("uq_users_nickname_lower", text("lower(nickname)"), unique=True),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    nickname: Mapped[str] = mapped_column(String(24))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )


class SessionRow(Base):
    __tablename__ = "sessions"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


class Pixel(Base):
    __tablename__ = "pixels"
    __table_args__ = (UniqueConstraint("x", "y", name="uq_pixels_coordinates"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    x: Mapped[int] = mapped_column(Integer)
    y: Mapped[int] = mapped_column(Integer)
    color: Mapped[str] = mapped_column(String(7))
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    version: Mapped[int] = mapped_column(Integer, default=1)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )


class PixelHistory(Base):
    __tablename__ = "pixel_history"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    x: Mapped[int] = mapped_column(Integer, index=True)
    y: Mapped[int] = mapped_column(Integer, index=True)
    color: Mapped[str] = mapped_column(String(7))
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    version: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(timezone.utc)
    )


engine = create_async_engine(
    settings.database_url.get_secret_value(), pool_pre_ping=True, poolclass=NullPool
)
DbSession = async_sessionmaker(engine, expire_on_commit=False)
redis: Redis = Redis.from_url(
    settings.redis_url.get_secret_value(),
    decode_responses=True,
    socket_connect_timeout=2,
    socket_timeout=2,
)
subscriber_redis: Redis = Redis.from_url(
    settings.redis_url.get_secret_value(),
    decode_responses=True,
    socket_connect_timeout=2,
)
PALETTE = [
    "#ffffff",
    "#e4e4e4",
    "#888888",
    "#222222",
    "#ffa7d1",
    "#e50000",
    "#e59500",
    "#a06a42",
    "#e5d900",
    "#94e044",
    "#02be01",
    "#00d3dd",
    "#0083c7",
    "#0000ea",
    "#cf6ee4",
    "#820080",
]
COOKIE = "pixelwar_session"


def token_hash(token: str) -> str:
    return hmac.new(
        settings.session_secret.get_secret_value().encode(), token.encode(), hashlib.sha256
    ).hexdigest()


class Login(BaseModel):
    nickname: str = Field(min_length=2, max_length=24, pattern=r"^[\w-]+$")


class Place(BaseModel):
    x: int
    y: int
    color: str


class Hub:
    def __init__(self):
        self.sockets: set[WebSocket] = set()
        self.task: asyncio.Task | None = None

    async def connect(self, socket: WebSocket):
        await socket.accept()
        self.sockets.add(socket)

    def disconnect(self, socket: WebSocket):
        self.sockets.discard(socket)

    async def broadcast(self, data: dict):
        for socket in list(self.sockets):
            try:
                await socket.send_json(data)
            except Exception:
                self.disconnect(socket)


hub = Hub()


async def subscriber():
    while True:
        try:
            async with subscriber_redis.pubsub() as pubsub:
                await pubsub.subscribe("pixelwar:events")
                async for message in pubsub.listen():
                    if message["type"] == "message":
                        await hub.broadcast(json.loads(message["data"]))
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("Redis subscriber disconnected; retrying")
            await asyncio.sleep(2)


@asynccontextmanager
async def lifespan(_: FastAPI):
    hub.task = asyncio.create_task(subscriber())
    yield
    hub.task.cancel()
    with suppress(asyncio.CancelledError):
        await hub.task
    await redis.aclose()
    await subscriber_redis.aclose()
    await engine.dispose()


app = FastAPI(title="PixelWar API", version="1.0.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins or ["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


async def current_user(token: str | None):
    if not token:
        raise HTTPException(401, "Session required")
    async with DbSession() as db:
        row = await db.scalar(
            select(SessionRow).where(
                SessionRow.token_hash == token_hash(token),
                SessionRow.expires_at > datetime.now(timezone.utc),
            )
        )
        if row is None:
            raise HTTPException(401, "Session expired")
        user = await db.get(User, row.user_id)
        if user is None:
            raise HTTPException(401, "Session expired")
        return user


def set_cookie(response: Response, token: str):
    response.set_cookie(
        COOKIE,
        token,
        httponly=True,
        secure=settings.cookie_secure or settings.app_env == "production",
        samesite="lax",
        max_age=settings.session_ttl_seconds,
        path="/",
    )


@app.get("/healthz")
async def health():
    return {"status": "ok"}


@app.get("/readyz")
async def ready():
    try:
        async with asyncio.timeout(2):
            async with engine.connect() as conn:
                await conn.execute(text("SELECT 1 FROM alembic_version LIMIT 1"))
            await redis.ping()
        return {"status": "ready"}
    except Exception:
        raise HTTPException(503, "Dependencies unavailable") from None


@app.get("/api/v1/config")
async def config():
    return {
        "width": settings.canvas_width,
        "height": settings.canvas_height,
        "cooldown_seconds": settings.pixel_cooldown_seconds,
        "palette": PALETTE,
    }


@app.post("/api/v1/session")
async def create_session(body: Login, response: Response):
    async with DbSession() as db:
        nickname = body.nickname.strip()
        user = await db.scalar(select(User).where(func.lower(User.nickname) == nickname.lower()))
        if user is None:
            user = User(nickname=nickname)
            db.add(user)
            try:
                await db.flush()
            except IntegrityError:
                await db.rollback()
                user = await db.scalar(
                    select(User).where(func.lower(User.nickname) == nickname.lower())
                )
                if user is None:
                    raise HTTPException(409, "Nickname is already in use") from None
        token = secrets.token_urlsafe(32)
        expires = datetime.now(timezone.utc).replace(microsecond=0)
        from datetime import timedelta

        db.add(
            SessionRow(
                token_hash=token_hash(token),
                user_id=user.id,
                expires_at=expires + timedelta(seconds=settings.session_ttl_seconds),
            )
        )
        await db.commit()
        set_cookie(response, token)
        return {"id": user.id, "nickname": user.nickname}


@app.get("/api/v1/session")
async def get_session(pixelwar_session: str | None = Cookie(default=None)):
    user = await current_user(pixelwar_session)
    return {"id": user.id, "nickname": user.nickname}


@app.delete("/api/v1/session", status_code=204)
async def delete_session(response: Response, pixelwar_session: str | None = Cookie(default=None)):
    if pixelwar_session:
        async with DbSession() as db:
            await db.execute(
                text("DELETE FROM sessions WHERE token_hash = :hash"),
                {"hash": token_hash(pixelwar_session)},
            )
            await db.commit()
    response.delete_cookie(COOKIE, path="/")


@app.get("/api/v1/canvas")
async def canvas():
    async with DbSession() as db:
        rows = (await db.scalars(select(Pixel))).all()
    return {
        "width": settings.canvas_width,
        "height": settings.canvas_height,
        "pixels": [{"x": p.x, "y": p.y, "color": p.color, "version": p.version} for p in rows],
    }


@app.post("/api/v1/pixels")
async def place_pixel(body: Place, pixelwar_session: str | None = Cookie(default=None)):
    user = await current_user(pixelwar_session)
    if not (0 <= body.x < settings.canvas_width and 0 <= body.y < settings.canvas_height):
        raise HTTPException(422, "Coordinates outside canvas")
    color = body.color.lower()
    if color not in PALETTE:
        raise HTTPException(422, "Color is not in palette")
    key = f"pixelwar:cooldown:{user.id}"
    value = secrets.token_urlsafe(12)
    try:
        reserved = await redis.set(key, value, nx=True, ex=settings.pixel_cooldown_seconds)
        if not reserved:
            ttl = max(1, await redis.ttl(key))
            raise HTTPException(
                429,
                headers={"Retry-After": str(ttl)},
                detail={"message": "Pixel cooldown", "retry_after": ttl},
            )
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "Cooldown service unavailable") from None
    try:
        async with DbSession() as db, db.begin():
            now = datetime.now(timezone.utc)
            statement = insert(Pixel).values(
                x=body.x, y=body.y, color=color, user_id=user.id, version=1, updated_at=now
            )
            statement = statement.on_conflict_do_update(
                constraint="uq_pixels_coordinates",
                set_={
                    "color": statement.excluded.color,
                    "user_id": statement.excluded.user_id,
                    "version": Pixel.version + 1,
                    "updated_at": now,
                },
            ).returning(Pixel.version)
            version = (await db.execute(statement)).scalar_one()
            db.add(PixelHistory(x=body.x, y=body.y, color=color, user_id=user.id, version=version))
            await db.flush()
        event = {
            "type": "pixel",
            "x": body.x,
            "y": body.y,
            "color": color,
            "version": version,
            "nickname": user.nickname,
        }
        try:
            await redis.publish("pixelwar:events", json.dumps(event))
        except Exception:
            log.exception("Pixel committed but event publish failed; clients will reconcile")
        return event
    except Exception:
        with suppress(Exception):
            await redis.eval(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                1,
                key,
                value,
            )
        raise


@app.get("/api/v1/leaderboard")
async def leaderboard():
    async with DbSession() as db:
        rows = (
            await db.execute(
                select(User.nickname, func.count(PixelHistory.id).label("score"))
                .join(PixelHistory, PixelHistory.user_id == User.id)
                .group_by(User.id)
                .order_by(func.count(PixelHistory.id).desc())
                .limit(10)
            )
        ).all()
    return [{"nickname": row.nickname, "pixels": row.score} for row in rows]


@app.get("/api/v1/stats")
async def stats():
    async with DbSession() as db:
        total = await db.scalar(select(func.count(PixelHistory.id))) or 0
        unique = await db.scalar(select(func.count(Pixel.id))) or 0
    try:
        online = len([key async for key in redis.scan_iter(match="pixelwar:online:*", count=100)])
    except Exception:
        log.warning("Redis unavailable while counting online players")
        online = 0
    return {"total_pixels": total, "unique_pixels": unique, "online": online}


async def heartbeat(user_id: int):
    key = f"pixelwar:online:{user_id}"
    await redis.set(key, "1", ex=45)


@app.websocket("/ws")
async def websocket(socket: WebSocket, pixelwar_session: str | None = Cookie(default=None)):
    try:
        user = await current_user(pixelwar_session)
    except HTTPException:
        await socket.close(code=4401)
        return
    await hub.connect(socket)
    user_key = f"pixelwar:online:{user.id}"
    try:
        await heartbeat(user.id)
        await socket.send_json({"type": "snapshot", "pixels": (await canvas())["pixels"]})

        async def pulse():
            while True:
                await heartbeat(user.id)
                await asyncio.sleep(15)

        task = asyncio.create_task(pulse())
        while True:
            await socket.receive_text()
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("WebSocket session failed")
    finally:
        if "task" in locals():
            task.cancel()
        hub.disconnect(socket)
        # Per-user online state expires naturally; concurrent tabs remain represented once.
