import { describe, expect, it } from "vitest";
import { demoInput, largeDemo, smallDemo } from "./demo";
import { arrangementKey, chooseArrangement, detailAt, fitCamera, layoutMap, tileHeight } from "./layout";
import { buildMapModel } from "./model";
import type { Box } from "./types";

const model = (demo = smallDemo(), unfolded: string[] = []) => buildMapModel(demoInput(demo, unfolded));
const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (a: Box, b: Box) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
const pairs = <T,>(items: T[]) => items.flatMap((a, index) => items.slice(index + 1).map(b => [a, b] as const));

describe.each([[1440, 900], [1120, 760], [900, 1300]])("a window of %i x %i", (width, height) => {
  it.each([
    ["small, folded", smallDemo, false], ["small, unfolded", smallDemo, true], ["60 agents, folded", largeDemo, false], ["60 agents, unfolded", largeDemo, true],
  ] as const)("%s: every tile has its place, in its project, and nothing overlaps", (_, make, unfold) => {
    const demo = make(), map = model(demo, unfold ? demo.sessions.map(session => session.id) : []);
    const layout = layoutMap(map, chooseArrangement(map, width, height));
    expect([...layout.tiles.keys()].sort()).toEqual([...map.tiles.keys()].sort());
    expect(pairs([...layout.tiles.values()]).filter(([a, b]) => overlap(a, b))).toEqual([]);
    expect(pairs([...layout.areas.values()]).filter(([a, b]) => overlap(a, b))).toEqual([]);
    for (const [id, box] of layout.tiles) {
      expect(inside(box, layout.areas.get(map.tiles.get(id)!.session.projectName!)!)).toBe(true);
      expect(box.h).toBe(tileHeight(map.tiles.get(id)!));
    }
    const whole = { x: 0, y: 0, w: layout.width + 0.01, h: layout.height + 0.01 };
    for (const box of layout.areas.values()) expect(inside(box, whole)).toBe(true);
  });
});

it("gives the same places again, and keeps the arrangement when a manager is unfolded", () => {
  const folded = model(), unfolded = model(smallDemo(), ["k0"]);
  expect(chooseArrangement(folded, 1440, 900)).toEqual(chooseArrangement(unfolded, 1440, 900));
  const arrangement = chooseArrangement(folded, 1440, 900);
  expect(layoutMap(folded, arrangement)).toEqual(layoutMap(model(), arrangement));
});

it("asks for a new arrangement for another project or a very different window only", () => {
  const map = model(), key = arrangementKey(map, 1440, 900);
  expect(arrangementKey(map, 1430, 900)).toBe(key);
  expect(arrangementKey(map, 800, 900)).not.toBe(key);
  expect(arrangementKey({ ...map, projects: map.projects.slice(1) }, 1440, 900)).not.toBe(key);
});

it("can draw a map without projects", () => {
  const map = { ...model(), projects: [], tiles: new Map() };
  expect(layoutMap(map, chooseArrangement(map, 1440, 900))).toEqual({ areas: new Map(), tiles: new Map(), boards: new Map(), talks: new Map(), width: 0, height: 0 });
});

it("fits a box into the free part of the window", () => {
  const camera = fitCamera({ x: 100, y: 50, w: 1000, h: 400 }, { x: 20, y: 80, w: 500, h: 600 });
  expect(camera.zoom).toBe(0.5);
  expect(100 * camera.zoom + camera.x).toBe(20);
  expect(50 * camera.zoom + camera.y + 200 * camera.zoom).toBe(380);
  expect([1, 0.6, 0.4, 0.2].map(detailAt)).toEqual(["all", "large", "short", "name"]);
});
