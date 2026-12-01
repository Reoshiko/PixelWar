import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const frontend = resolve(here, "../..");
const backend = resolve(frontend, "../backend");
const env = {
  ...process.env,
  DATABASE_URL:
    process.env.DATABASE_URL ||
    "postgresql+asyncpg://pixelwar:pixelwar@127.0.0.1:55439/pixelwar",
  REDIS_URL: process.env.REDIS_URL || "redis://127.0.0.1:56389/0",
  SESSION_SECRET:
    process.env.SESSION_SECRET ||
    "e2e-secret-value-at-least-32-characters-long",
  PIXEL_COOLDOWN_SECONDS: "5",
};
const migration = spawnSync("uv", ["run", "alembic", "upgrade", "head"], {
  cwd: backend,
  env,
  stdio: "inherit",
});
if (migration.status !== 0) process.exit(migration.status || 1);
function startApi() {
  return spawn(
    "uv",
    ["run", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8000"],
    {
      cwd: backend,
      env,
      stdio: "ignore",
      detached: true,
    },
  );
}
let api = startApi();
const web = spawn(
  "npm",
  ["run", "dev", "--", "--host", "127.0.0.1", "--port", "5173"],
  { cwd: frontend, env, stdio: "inherit", detached: true },
);
let stopping = false;
function signalGroup(child) {
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
}
function stop() {
  if (stopping) return;
  stopping = true;
  signalGroup(api);
  signalGroup(web);
  control.close();
}
function handleSignal() {
  stop();
  const exitTimer = setTimeout(() => process.exit(0), 300);
  exitTimer.unref();
}
process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);
process.on("exit", stop);
async function waitApi(timeout = 80) {
  for (let i = 0; i < timeout; i++) {
    if (api.exitCode !== null) throw new Error("Backend server exited");
    try {
      const response = await fetch("http://127.0.0.1:8000/readyz");
      if (response.ok) return;
    } catch {
      /* Retry while the backend starts. */
    }
    await delay(250);
  }
  throw new Error("Backend server did not become ready");
}
async function waitAll() {
  for (let i = 0; i < 80; i++) {
    if (api.exitCode !== null || web.exitCode !== null)
      throw new Error("Application server exited");
    try {
      const response = await fetch("http://127.0.0.1:5173");
      if (response.ok) {
        await waitApi();
        return;
      }
    } catch {
      /* Retry while the frontend starts. */
    }
    await delay(250);
  }
  throw new Error("Application servers did not become ready");
}
const control = createServer(async (request, response) => {
  if (request.url !== "/restart-backend" || request.method !== "POST") {
    response.writeHead(404).end();
    return;
  }
  try {
    signalGroup(api);
    await new Promise((resolveExit) => api.once("exit", resolveExit));
    api = startApi();
    await waitApi();
    response
      .writeHead(200, { "content-type": "application/json" })
      .end('{"status":"restarted"}');
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
});
control.listen(5174, "127.0.0.1");
await waitAll();
await new Promise((resolveWait) => web.once("exit", resolveWait));
stop();
