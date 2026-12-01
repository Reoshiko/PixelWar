import { useCallback, useEffect, useRef, useState } from "react";
import { applyPixelUpdate, canvasPoint, type Pixel } from "./game";

type Player = { id: number; nickname: string };
const fallbackPalette = [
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
];

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...init?.headers },
    ...init,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const detail = body.detail;
    const message =
      typeof detail === "string"
        ? detail
        : detail?.message ||
          (Array.isArray(detail)
            ? detail.map((item) => item.msg).join(", ")
            : "") ||
          "Не удалось выполнить запрос";
    const error = new Error(message) as Error & { retryAfter?: number };
    error.retryAfter = body.detail?.retry_after;
    throw error;
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [player, setPlayer] = useState<Player | null>(null);
  const [nickname, setNickname] = useState("");
  const [pixels, setPixels] = useState<Map<string, Pixel>>(new Map());
  const [size, setSize] = useState({ width: 128, height: 128 });
  const [palette, setPalette] = useState(fallbackPalette);
  const [cooldownSeconds, setCooldownSeconds] = useState(5);
  const [color, setColor] = useState(fallbackPalette[5]);
  const [cooldown, setCooldown] = useState(0);
  const [loading, setLoading] = useState(true);
  const [online, setOnline] = useState(0);
  const [total, setTotal] = useState(0);
  const [leaders, setLeaders] = useState<
    { nickname: string; pixels: number }[]
  >([]);
  const [connection, setConnection] = useState<
    "connecting" | "online" | "offline"
  >("connecting");
  const [error, setError] = useState("");
  const [zoom, setZoom] = useState(1);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [canvasBounds, setCanvasBounds] = useState({ width: 0, height: 0 });
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(
    null,
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [conf, board] = await Promise.all([
        api<{
          width: number;
          height: number;
          palette: string[];
          cooldown_seconds: number;
        }>("/api/v1/config"),
        api<{ pixels: Pixel[] }>("/api/v1/canvas"),
      ]);
      setSize({ width: conf.width, height: conf.height });
      setPalette(conf.palette);
      setCooldownSeconds(conf.cooldown_seconds);
      setPixels((previous) => {
        const next = new Map(previous);
        for (const pixel of board.pixels) {
          const key = `${pixel.x},${pixel.y}`;
          if (!next.has(key) || next.get(key)!.version < pixel.version)
            next.set(key, pixel);
        }
        return next;
      });
      const [stats, top] = await Promise.allSettled([
        api<{ online: number; total_pixels: number }>("/api/v1/stats"),
        api<{ nickname: string; pixels: number }[]>("/api/v1/leaderboard"),
      ]);
      if (stats.status === "fulfilled") {
        setOnline(stats.value.online);
        setTotal(stats.value.total_pixels);
      }
      if (top.status === "fulfilled") setLeaders(top.value);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    api<Player>("/api/v1/session")
      .then(setPlayer)
      .catch(() => {});
    loadData().catch((e) => setError(e.message));
  }, [loadData]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = window.setTimeout(
      () => setCooldown((v) => Math.max(0, v - 1000)),
      1000,
    );
    return () => window.clearTimeout(t);
  }, [cooldown]);

  useEffect(() => {
    if (!player) return;
    let ws: WebSocket;
    let retry = 500;
    let timer: number | undefined;
    let alive = true;
    const scheduleReconnect = (source: WebSocket) => {
      if (ws !== source) return;
      setConnection("offline");
      if (!alive || timer !== undefined) return;
      loadData().catch(() => {});
      timer = window.setTimeout(() => {
        timer = undefined;
        connect();
      }, retry);
      retry = Math.min(retry * 2, 10000);
    };
    const connect = () => {
      setConnection("connecting");
      const socket = new WebSocket(
        `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`,
      );
      ws = socket;
      socket.onopen = () => {
        if (ws !== socket) return;
        retry = 500;
        setConnection("online");
      };
      socket.onerror = () => {
        scheduleReconnect(socket);
        socket.close();
      };
      socket.onmessage = (event) => {
        const data = JSON.parse(event.data) as {
          type: string;
          pixels?: Pixel[];
          x?: number;
          y?: number;
          color?: string;
          version?: number;
        };
        if (data.type === "snapshot" && data.pixels)
          setPixels((previous) => {
            const next = new Map(previous);
            for (const pixel of data.pixels!) {
              const key = `${pixel.x},${pixel.y}`;
              if (!next.has(key) || next.get(key)!.version < pixel.version)
                next.set(key, pixel);
            }
            return next;
          });
        if (
          data.type === "pixel" &&
          data.x !== undefined &&
          data.y !== undefined
        )
          setPixels((prev) =>
            applyPixelUpdate(prev, {
              x: data.x!,
              y: data.y!,
              color: data.color!,
              version: data.version || 1,
            }),
          );
      };
      socket.onclose = () => scheduleReconnect(socket);
    };
    connect();
    const refresh = window.setInterval(() => {
      loadData().catch(() => {});
    }, 30000);
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
      window.clearInterval(refresh);
      ws?.close();
    };
  }, [player, loadData]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const observer = new ResizeObserver(() =>
      setCanvasBounds({ width: wrap.clientWidth, height: wrap.clientHeight }),
    );
    observer.observe(wrap);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = wrap.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#151619";
    ctx.fillRect(0, 0, rect.width, rect.height);
    const cell = Math.max(
      2,
      Math.min(
        (rect.width - 36) / size.width,
        (rect.height - 36) / size.height,
      ) * zoom,
    );
    const ox = (rect.width - size.width * cell) / 2 + offset.x;
    const oy = (rect.height - size.height * cell) / 2 + offset.y;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = "#202125";
    ctx.fillRect(ox, oy, size.width * cell, size.height * cell);
    for (const p of pixels.values()) {
      ctx.fillStyle = p.color;
      ctx.fillRect(
        Math.floor(ox + p.x * cell),
        Math.floor(oy + p.y * cell),
        Math.ceil(cell),
        Math.ceil(cell),
      );
    }
    if (cell >= 5) {
      ctx.strokeStyle = "rgba(255,255,255,.035)";
      ctx.lineWidth = 0.5;
      for (let x = 0; x <= size.width; x++) {
        ctx.beginPath();
        ctx.moveTo(ox + x * cell, oy);
        ctx.lineTo(ox + x * cell, oy + size.height * cell);
        ctx.stroke();
      }
      for (let y = 0; y <= size.height; y++) {
        ctx.beginPath();
        ctx.moveTo(ox, oy + y * cell);
        ctx.lineTo(ox + size.width * cell, oy + y * cell);
        ctx.stroke();
      }
    }
  }, [pixels, size, zoom, offset, canvasBounds]);

  const point = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return canvasPoint(e.clientX, e.clientY, r, size, zoom, offset);
  };
  const paint = async (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!player || drag.current) return;
    const p = point(e);
    if (p.x < 0 || p.y < 0 || p.x >= size.width || p.y >= size.height) return;
    try {
      const event = await api<{
        x: number;
        y: number;
        color: string;
        version: number;
      }>("/api/v1/pixels", {
        method: "POST",
        body: JSON.stringify({ ...p, color }),
      });
      setPixels((prev) => new Map(prev).set(`${event.x},${event.y}`, event));
      setCooldown(cooldownSeconds * 1000);
      setError("");
      void loadData();
    } catch (err) {
      const ex = err as Error & { retryAfter?: number };
      setError(ex.message);
      if (ex.retryAfter) setCooldown(ex.retryAfter * 1000);
    }
  };
  const login = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setPlayer(
        await api<Player>("/api/v1/session", {
          method: "POST",
          body: JSON.stringify({ nickname }),
        }),
      );
      setError("");
    } catch (ex) {
      setError((ex as Error).message);
    }
  };
  const logout = async () => {
    await api("/api/v1/session", { method: "DELETE" });
    setPlayer(null);
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#">
          <span className="brand-mark">▦</span>
          <span>
            PIXEL<span className="brand-muted">WAR</span>
          </span>
        </a>
        <div className="live">
          <i className={connection === "online" ? "dot" : "dot dim"} />
          <span>{connection === "online" ? "LIVE" : "ПОДКЛЮЧЕНИЕ"}</span>
          <b>{online.toLocaleString("ru-RU")} онлайн</b>
        </div>
        <div className="top-actions">
          <button className="icon-btn" aria-label="Справка">
            ?
          </button>
          {player ? (
            <button className="user-chip" onClick={logout}>
              <span className="avatar">{player.nickname[0].toUpperCase()}</span>
              {player.nickname}
              <span className="logout">↗</span>
            </button>
          ) : (
            <button
              className="join-top"
              onClick={() => document.getElementById("nickname")?.focus()}
            >
              Войти в игру <span>↗</span>
            </button>
          )}
        </div>
      </header>
      <section className="workspace">
        <div className="game-area">
          <div className="board-head">
            <div>
              <div className="eyebrow">СООБЩЕСТВО РИСУЕТ ВМЕСТЕ</div>
              <h1>
                Общее полотно<span className="accent">.</span>
              </h1>
            </div>
            <div className="board-stats">
              <div>
                <strong>{total.toLocaleString("ru-RU")}</strong>
                <small>ПИКСЕЛЕЙ ПОСТАВЛЕНО</small>
              </div>
              <span className="stat-sep" />
              <div>
                <strong>
                  {size.width}
                  <span>×</span>
                  {size.height}
                </strong>
                <small>РАЗМЕР ХОЛСТА</small>
              </div>
            </div>
          </div>
          <div className="canvas-frame">
            <div className="canvas-label">
              <span>
                <i className="tiny-dot" /> CANVAS_01
              </span>
              <span>{cursor ? `${cursor.x}, ${cursor.y}` : "—, —"}</span>
            </div>
            <div className="canvas-wrap" ref={wrapRef}>
              <canvas
                ref={canvasRef}
                aria-label="Игровое полотно"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  drag.current = {
                    x: e.clientX,
                    y: e.clientY,
                    ox: offset.x,
                    oy: offset.y,
                  };
                }}
                onPointerMove={(e) => {
                  const p = point(e);
                  setCursor(p);
                  if (drag.current && e.buttons === 1 && player) {
                    const dx = e.clientX - drag.current.x,
                      dy = e.clientY - drag.current.y;
                    if (Math.abs(dx) + Math.abs(dy) > 4)
                      setOffset({
                        x: drag.current.ox + dx,
                        y: drag.current.oy + dy,
                      });
                  }
                }}
                onPointerUp={(e) => {
                  const d = drag.current;
                  drag.current = null;
                  if (
                    d &&
                    Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) < 5
                  )
                    void paint(e);
                }}
                onPointerCancel={() => {
                  drag.current = null;
                }}
                onWheel={(e) => {
                  if (e.deltaY) {
                    setZoom((z) =>
                      Math.max(
                        0.5,
                        Math.min(4, z + (e.deltaY < 0 ? 0.12 : -0.12)),
                      ),
                    );
                  }
                }}
              />
              {loading && pixels.size === 0 && (
                <div className="canvas-loading" role="status">
                  Синхронизация полотна…
                </div>
              )}
              <div className="canvas-corner">PW / 01</div>
            </div>
            <div className="canvas-controls">
              <span>
                КОЛЁСИКОМ — МАСШТАБ <b>·</b> ПЕРЕТАЩИТЕ — ПЕРЕМЕЩЕНИЕ
              </span>
              <div>
                <button
                  onClick={() => setZoom((z) => Math.max(0.5, z - 0.15))}
                  aria-label="Уменьшить"
                >
                  −
                </button>
                <span>{Math.round(zoom * 100)}%</span>
                <button
                  onClick={() => setZoom((z) => Math.min(4, z + 0.15))}
                  aria-label="Увеличить"
                >
                  +
                </button>
                <button
                  onClick={() => {
                    setZoom(1);
                    setOffset({ x: 0, y: 0 });
                  }}
                  aria-label="Сбросить масштаб"
                >
                  ↺
                </button>
              </div>
            </div>
          </div>
          <div className="tool-panel">
            <div className="palette-block">
              <div className="section-label">
                ПАЛИТРА <span>16 ЦВЕТОВ</span>
              </div>
              <div className="swatches">
                {palette.map((c) => (
                  <button
                    key={c}
                    title={c}
                    aria-label={`Цвет ${c}`}
                    className={`swatch ${color === c ? "selected" : ""}`}
                    style={{ background: c }}
                    onClick={() => setColor(c)}
                  />
                ))}
              </div>
            </div>
            <div className="tool-divider" />
            <div className="cooldown-block">
              <div className="section-label">СЛЕДУЮЩИЙ ПИКСЕЛЬ</div>
              <div className="cooldown-value">
                <span className={`cooldown-icon ${cooldown ? "waiting" : ""}`}>
                  ◷
                </span>
                <strong>
                  {cooldown ? `${Math.ceil(cooldown / 1000)}с` : "ГОТОВ"}
                </strong>
              </div>
              <div className="cooldown-track">
                <i
                  style={{
                    width: cooldown
                      ? `${Math.max(0, 100 - cooldown / 50)}%`
                      : "100%",
                  }}
                />
              </div>
            </div>
          </div>
          {error && (
            <div className="notice" role="alert">
              {error}
              <button onClick={() => setError("")}>×</button>
            </div>
          )}
        </div>
        <aside className="sidebar">
          <div className="side-card player-card">
            <div className="card-kicker">
              ТВОЙ ПРОФИЛЬ <span className="tiny-live" />
            </div>
            {player ? (
              <>
                <div className="profile">
                  <div className="profile-avatar">
                    {player.nickname[0].toUpperCase()}
                  </div>
                  <div>
                    <strong>{player.nickname}</strong>
                    <small>УЧАСТНИК PIXELWAR</small>
                  </div>
                </div>
                <div className="profile-meta">
                  <span>Сессия сохранена</span>
                  <span className="check">✓</span>
                </div>
              </>
            ) : (
              <>
                <h2>Войди в игру</h2>
                <p>Выбери никнейм и оставь свой след на общем полотне.</p>
                <form className="login-form" onSubmit={login}>
                  <label htmlFor="nickname">ТВОЙ НИКНЕЙМ</label>
                  <input
                    id="nickname"
                    value={nickname}
                    onChange={(e) => setNickname(e.target.value)}
                    placeholder="Например, pixel_fox"
                    minLength={2}
                    maxLength={24}
                  />
                  <button type="submit">
                    Начать рисовать <span>→</span>
                  </button>
                </form>
              </>
            )}
          </div>
          <div className="side-card leaderboard">
            <div className="card-kicker">
              ТАБЛИЦА ЛИДЕРОВ <span>ТОП 10</span>
            </div>
            <h2>Самые активные</h2>
            <div className="leader-list">
              {leaders.length ? (
                leaders.map((p, i) => (
                  <div className="leader" key={p.nickname}>
                    <span className={`rank rank-${i + 1}`}>
                      {String(i + 1).padStart(2, "0")}
                    </span>
                    <span className="leader-name">{p.nickname}</span>
                    <b>{p.pixels.toLocaleString("ru-RU")}</b>
                  </div>
                ))
              ) : (
                <div className="empty-leaders">
                  Таблица пока пуста.
                  <br />
                  Стань первым!
                </div>
              )}
            </div>
          </div>
          <div className="side-note">
            <span className="note-icon">✳</span>
            <div>
              <strong>Каждый пиксель важен</strong>
              <p>Полотно общее. Создавайте его вместе.</p>
            </div>
          </div>
          <footer>
            PIXELWAR <span>·</span> COMMUNITY CANVAS
            <br />
            <small>ПИКСЕЛЬ ЗА ПИКСЕЛЕМ</small>
          </footer>
        </aside>
      </section>
    </main>
  );
}
