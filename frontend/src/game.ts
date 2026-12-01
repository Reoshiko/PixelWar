export type Pixel = { x: number; y: number; color: string; version: number };

export function applyPixelUpdate(
  current: Map<string, Pixel>,
  incoming: Pixel,
): Map<string, Pixel> {
  const key = `${incoming.x},${incoming.y}`;
  const previous = current.get(key);
  if (previous && previous.version >= incoming.version) return current;
  const next = new Map(current);
  next.set(key, incoming);
  return next;
}

export function canvasPoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  board: { width: number; height: number },
  zoom: number,
  offset: { x: number; y: number },
) {
  const cell = Math.max(
    2,
    Math.min(
      (rect.width - 36) / board.width,
      (rect.height - 36) / board.height,
    ) * zoom,
  );
  const originX = (rect.width - board.width * cell) / 2 + offset.x;
  const originY = (rect.height - board.height * cell) / 2 + offset.y;
  return {
    x: Math.floor((clientX - rect.left - originX) / cell),
    y: Math.floor((clientY - rect.top - originY) / cell),
  };
}
