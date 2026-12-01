import { describe, expect, it } from "vitest";
import { applyPixelUpdate, canvasPoint } from "./game";

describe("canvas mechanics", () => {
  it("maps pointer coordinates to scaled canvas cells", () => {
    expect(
      canvasPoint(
        118,
        118,
        { left: 10, top: 10, width: 292, height: 292 },
        { width: 128, height: 128 },
        1,
        { x: 0, y: 0 },
      ),
    ).toEqual({ x: 45, y: 45 });
    expect(
      canvasPoint(
        0,
        0,
        { left: 10, top: 10, width: 292, height: 292 },
        { width: 128, height: 128 },
        1,
        { x: 0, y: 0 },
      ).x,
    ).toBeLessThan(0);
  });

  it("applies new pixel versions and ignores stale or duplicate events", () => {
    const first = new Map<
      string,
      { x: number; y: number; color: string; version: number }
    >();
    const second = applyPixelUpdate(first, {
      x: 4,
      y: 9,
      color: "#ffffff",
      version: 3,
    });
    expect(second.get("4,9")?.version).toBe(3);
    expect(
      applyPixelUpdate(second, { x: 4, y: 9, color: "#000000", version: 2 }),
    ).toBe(second);
    expect(
      applyPixelUpdate(second, { x: 4, y: 9, color: "#000000", version: 3 }),
    ).toBe(second);
    expect(
      applyPixelUpdate(second, {
        x: 4,
        y: 9,
        color: "#000000",
        version: 4,
      }).get("4,9")?.color,
    ).toBe("#000000");
  });
});
