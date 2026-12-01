import { expect, test, type Page } from "@playwright/test";

test("login, multiplayer placement, cooldown, persistence, and responsive board", async ({
  browser,
  page,
}) => {
  const consoleErrors: string[] = [];
  let websocketConnections = 0;
  let websocketCloses = 0;
  page.on("websocket", (socket) => {
    websocketConnections++;
    socket.on("close", () => websocketCloses++);
  });
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Общее полотно." }),
  ).toBeVisible();
  const firstName = `e2e_${Date.now()}`;
  await page.getByLabel("ТВОЙ НИКНЕЙМ").fill(firstName);
  await page.getByRole("button", { name: "Начать рисовать" }).click();
  await expect(
    page.getByText(firstName, { exact: true }).first(),
  ).toBeVisible();

  const peer = await browser.newPage();
  await peer.goto("/");
  await peer.getByLabel("ТВОЙ НИКНЕЙМ").fill(firstName);
  await peer.getByRole("button", { name: "Начать рисовать" }).click();
  await expect(
    peer.getByText(firstName, { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText("LIVE")).toBeVisible();
  await expect(peer.getByText("LIVE")).toBeVisible();

  await page.getByRole("button", { name: "Цвет #e50000" }).click();
  const canvas = page.getByLabel("Игровое полотно");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("Canvas is not visible");
  const placement = page.waitForResponse((response) =>
    response.url().endsWith("/api/v1/pixels"),
  );
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  const placed = await placement;
  expect(placed.status()).toBe(200);
  const pixel = (await placed.json()) as { x: number; y: number };
  await expect(page.getByText("5с")).toBeVisible();

  const readPixel = (target: Page) =>
    target.evaluate(({ x, y }) => {
      const el = document.querySelector("canvas")!;
      const rect = el.getBoundingClientRect();
      const cell = Math.max(
        2,
        Math.min((rect.width - 36) / 128, (rect.height - 36) / 128),
      );
      const px = Math.floor(
        (((rect.width - 128 * cell) / 2 + (x + 0.5) * cell) * el.width) /
          rect.width,
      );
      const py = Math.floor(
        (((rect.height - 128 * cell) / 2 + (y + 0.5) * cell) * el.height) /
          rect.height,
      );
      return Array.from(
        el.getContext("2d")!.getImageData(px, py, 1, 1).data,
      ).slice(0, 3);
    }, pixel);
  await expect.poll(() => readPixel(page)).toEqual([229, 0, 0]);
  await expect.poll(() => readPixel(peer)).toEqual([229, 0, 0]);

  const cooldownResponse = page.waitForResponse((response) =>
    response.url().endsWith("/api/v1/pixels"),
  );
  await canvas.click({
    position: { x: box.width / 2 + 20, y: box.height / 2 },
  });
  expect((await cooldownResponse).status()).toBe(429);
  const peerCooldown = peer.waitForResponse((response) =>
    response.url().endsWith("/api/v1/pixels"),
  );
  const peerCanvas = peer.getByLabel("Игровое полотно");
  const peerBox = await peerCanvas.boundingBox();
  if (!peerBox) throw new Error("Peer canvas is not visible");
  await peerCanvas.click({
    position: { x: peerBox.width / 2 + 20, y: peerBox.height / 2 },
  });
  expect((await peerCooldown).status()).toBe(429);

  await expect(page.getByText(firstName, { exact: true }).last()).toBeVisible();
  await page.reload();
  await expect(
    page.getByText(firstName, { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText("LIVE")).toBeVisible();
  await expect(page.locator(".board-stats strong").first()).not.toHaveText("0");
  await expect.poll(() => readPixel(page)).toEqual([229, 0, 0]);
  const connectionsBeforeRestart = websocketConnections;
  const closesBeforeRestart = websocketCloses;
  const restarted = await fetch("http://127.0.0.1:5174/restart-backend", {
    method: "POST",
  });
  expect(restarted.ok).toBe(true);
  expect((await page.request.get("/readyz")).status()).toBe(200);
  await expect
    .poll(() => websocketCloses, { timeout: 20_000 })
    .toBeGreaterThan(closesBeforeRestart);
  await expect
    .poll(() => websocketConnections, { timeout: 20_000 })
    .toBeGreaterThan(connectionsBeforeRestart);
  await expect(page.getByText("LIVE")).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => readPixel(page)).toEqual([229, 0, 0]);
  await page.screenshot({
    path: "test-results/pixelwar-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByLabel("Игровое полотно")).toBeVisible();
  await expect.poll(() => readPixel(page)).toEqual([229, 0, 0]);
  await page.screenshot({
    path: "test-results/pixelwar-mobile.png",
    fullPage: true,
  });
  expect(
    consoleErrors.filter((message) => !/(401|429|500)/.test(message)),
  ).toEqual([]);
});
