import type { Box, Camera } from "./types";

export const ZOOM = { least: 0.12, most: 1.5 } as const;
type Point = { x: number; y: number };

/** Nearer or farther, with the point under the finger staying where it is. */
export function zoomAt(camera: Camera, factor: number, point: Point): Camera {
  const zoom = Math.max(ZOOM.least, Math.min(ZOOM.most, camera.zoom * factor)), ratio = zoom / camera.zoom;
  return { zoom, x: point.x - (point.x - camera.x) * ratio, y: point.y - (point.y - camera.y) * ratio };
}
export const seenBox = (box: Box, { x, y, zoom }: Camera): Box => ({ x: box.x * zoom + x, y: box.y * zoom + y, w: box.w * zoom, h: box.h * zoom });

/** Brings a box into the free part of the window, and moves only if it must. Goes farther away for a large box, but not below `least`. */
export function bringIntoView(camera: Camera, box: Box, free: Box, least = 0.56): Camera {
  const seen = seenBox(box, camera);
  if (seen.x >= free.x && seen.y >= free.y && seen.x + seen.w <= free.x + free.w && seen.y + seen.h <= free.y + free.h) return camera;
  const fits = Math.min(free.w / (box.w + 30), free.h / (box.h + 30)), zoom = Math.min(camera.zoom, Math.max(Math.min(camera.zoom, least), fits));
  // What is larger than the window shows its beginning.
  const place = (now: number, from: number, size: number, start: number, room: number) => size * zoom > room ? start - from * zoom
    : zoom === camera.zoom ? Math.min(Math.max(now, start - from * zoom), start + room - (from + size) * zoom) : start + (room - size * zoom) / 2 - from * zoom;
  return { zoom, x: place(camera.x, box.x, box.w, free.x, free.w), y: place(camera.y, box.y, box.h, free.y, free.h) };
}

/** The next agent in the direction of an arrow key: straight ahead first. */
export function nextTile(tiles: ReadonlyMap<string, Box>, from: string, direction: Point): string | undefined {
  const start = tiles.get(from);
  if (!start) return undefined;
  let best: string | undefined, least = Infinity;
  for (const [id, box] of tiles) {
    const x = box.x - start.x, y = box.y - start.y, ahead = x * direction.x + y * direction.y, aside = Math.abs(x * direction.y) + Math.abs(y * direction.x);
    if (id !== from && ahead > 10 && ahead + aside * 2.2 < least) { least = ahead + aside * 2.2; best = id; }
  }
  return best;
}

/** The agent nearest to the middle of the free part of the window. */
export function middleTile(tiles: ReadonlyMap<string, Box>, camera: Camera, free: Box): string | undefined {
  let best: string | undefined, least = Infinity;
  for (const [id, box] of tiles) {
    const seen = seenBox(box, camera), far = Math.hypot(seen.x + seen.w / 2 - free.x - free.w / 2, seen.y + seen.h / 2 - free.y - free.h / 2);
    if (far < least) { least = far; best = id; }
  }
  return best;
}
