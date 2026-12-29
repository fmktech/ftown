import type { Box, Camera, Detail, MapLayout, MapModel, MapProject, MapTile } from "./types";

/* Sizes on the map, before zoom. `tiles.css` uses the same. */
export const TILE = { width: 340, height: 248 } as const;
export const BOARD = { width: 714, height: 300 } as const;
export const NOTE = { height: 82, step: 92, shown: 3, more: 34 } as const;
const GAP = { x: 34, y: 40 } as const, PAD = 36, HEAD = 88, TEAM = 76, STEP = TILE.width + GAP.x;

/** Columns of each project, and where a new row (or column) of projects begins. Chosen once, so that tiles do not jump. */
export interface Arrangement { key: string; upright: boolean; columns: number[]; breaks: boolean[] }
type Point = [x: number, y: number];
interface Part { w: number; h: number; places: Array<[id: string, box: Box]> }
interface Area extends Part { filled: number; board?: Box; talk?: Box }

export function tileHeight({ notes }: Pick<MapTile, "notes">): number {
  const extra = notes.length > NOTE.shown;
  return TILE.height + (notes.length ? Math.min(notes.length, NOTE.shown) * NOTE.step - (NOTE.step - NOTE.height) + (extra ? NOTE.more : 0) : 0);
}
const moved = (part: Part, x: number, y: number): Part["places"] => part.places.map(([id, box]) => [id, { ...box, x: box.x + x, y: box.y + y }]);

/** The notes of the workers hang below their manager again once they are folded away. */
function notesWhenFolded(model: MapModel, tile: MapTile): MapTile["notes"] {
  return tile.unfolded ? [...tile.notes, ...tile.children.flatMap(child => notesWhenFolded(model, model.tiles.get(child)!))] : tile.notes;
}

/** One tile, or a manager with its team at its right: first single workers in rows, then unfolded managers below each other. */
function block(model: MapModel, id: string, folded: boolean, most = 3): Part {
  const tile = model.tiles.get(id)!, h = tileHeight(folded ? { notes: notesWhenFolded(model, tile) } : tile), places: Part["places"] = [[id, { x: 0, y: 0, w: TILE.width, h }]];
  if (folded || !tile.unfolded) return { w: TILE.width, h, places };
  const single = tile.children.filter(child => !model.tiles.get(child)!.unfolded), teams = tile.children.filter(child => model.tiles.get(child)!.unfolded);
  const columns = Math.min(most, single.length > 4 ? 3 : 2), left = TILE.width + TEAM;
  let y = 26, w = 0; // Room above the first row for the lines to the workers.
  for (let from = 0; from < single.length; from += columns) {
    const row = single.slice(from, from + columns).map(child => block(model, child, true));
    row.forEach((part, column) => places.push(...moved(part, left + column * STEP, y)));
    y += Math.max(...row.map(part => part.h)) + GAP.y;
    w = Math.max(w, row.length * STEP - GAP.x);
  }
  for (const child of teams) {
    const part = block(model, child, false, 2);
    places.push(...moved(part, left, y));
    y += part.h + GAP.y; w = Math.max(w, part.w);
  }
  return { w: left + w, h: Math.max(h, y - GAP.y), places };
}

/** A project: everything goes where the columns are shortest, so that little stays empty. */
function area(model: MapModel, { roots, board, talk }: MapProject, wanted: number, folded: boolean): Area {
  const parts = roots.map(id => { const part = block(model, id, folded); return { part, span: Math.ceil((part.w + GAP.x) / STEP) }; });
  parts.sort((a, b) => Number(a.span > 1) - Number(b.span > 1));
  const tops = Array<number>(Math.max(wanted, 1, ...parts.map(item => item.span))).fill(HEAD), places: Part["places"] = [];
  let used = 1, filled = 0;
  const put = (part: Pick<Part, "w" | "h">, span: number): Point => {
    let column = 0, top = Infinity;
    for (let from = 0; from + span <= tops.length; from++) {
      const y = Math.max(...tops.slice(from, from + span));
      if (y < top) { top = y; column = from; }
    }
    tops.fill(top + part.h + GAP.y, column, column + span);
    used = Math.max(used, column + span); filled += part.w * part.h;
    return [PAD + column * STEP, top];
  };
  for (const { part, span } of parts) places.push(...moved(part, ...put(part, span)));
  // After the agents: a board that comes or goes moves none of them.
  const more: Pick<Area, "board" | "talk"> = {}, extra = (name: "board" | "talk", w: number, h: number, span: number) => {
    while (tops.length < span) tops.push(HEAD);
    const [x, y] = put({ w, h }, span);
    more[name] = { x, y, w, h };
  };
  if (talk) extra("talk", TILE.width, TILE.height, 1);
  if (board) extra("board", BOARD.width, BOARD.height, 2);
  const bottom = parts.length || board || talk ? Math.max(...tops) - GAP.y : HEAD + TILE.height / 2;
  return { w: Math.max(used * STEP - GAP.x + 2 * PAD, 2 * TILE.width), h: bottom + PAD, places, filled, ...more };
}

/** Changes only when a project comes or goes, or the window changes a lot. */
export function arrangementKey(model: MapModel, width: number, height: number): string {
  return JSON.stringify([Math.round(Math.log2(width / height) * 4), model.projects.map(project => project.name)]);
}

/** Finds rows or columns of projects in which everything is seen as large as possible. Always with folded managers: unfolding only pushes neighbours. */
export function chooseArrangement(model: MapModel, width: number, height: number): Arrangement {
  const { projects } = model, known = new Map<number, Area>();
  const at = (index: number, columns: number) => {
    const key = index * 10 + columns;
    if (!known.has(key)) known.set(key, area(model, projects[index], columns, true));
    return known.get(key)!;
  };
  const value = ({ upright, columns, breaks }: Omit<Arrangement, "key">) => {
    let long = 0, across = 0, filled = 0, line = 0, thick = 0;
    projects.forEach((_, index) => {
      const part = at(index, columns[index]), [length, depth] = upright ? [part.h, part.w] : [part.w, part.h];
      if (index && breaks[index]) { long = Math.max(long, line - GAP.x); across += thick + GAP.x; line = 0; thick = 0; }
      line += length + GAP.x; thick = Math.max(thick, depth); filled += part.filled;
    });
    long = Math.max(long, line - GAP.x); across += thick;
    const [w, h] = upright ? [across, long] : [long, across];
    return Math.min(1, width / w, height / h) * (0.8 + 0.2 * filled / (w * h));
  };
  let best: Omit<Arrangement, "key"> = { upright: false, columns: projects.map(() => 1), breaks: projects.map(() => false) }, most = projects.length ? value(best) : 0;
  for (const upright of [false, true]) for (let per = 1; per <= projects.length; per++) for (const start of [1, 3]) {
    const now = { upright, columns: projects.map(() => start), breaks: projects.map((_, index) => index % per === 0) };
    let reached = value(now);
    for (let better = true; better;) {
      better = false;
      projects.forEach((_, index) => {
        for (const columns of [1, 2, 3, 4, 5, 6]) {
          const before = now.columns[index];
          now.columns[index] = columns;
          const next = value(now);
          if (next > reached + 1e-6) { reached = next; better = true; } else now.columns[index] = before;
        }
        if (!index) return;
        now.breaks[index] = !now.breaks[index];
        const next = value(now);
        if (next > reached + 1e-6) { reached = next; better = true; } else now.breaks[index] = !now.breaks[index];
      });
    }
    if (reached > most + 1e-4) { most = reached; best = now; }
  }
  return { key: arrangementKey(model, width, height), ...best };
}

/** Places of all areas and tiles. The same input always gives the same places. */
export function layoutMap(model: MapModel, { upright, columns, breaks }: Arrangement): MapLayout {
  const areas = new Map<string, Box>(), tiles = new Map<string, Box>(), boards = new Map<string, Box>(), talks = new Map<string, Box>(), lines: Array<Array<{ name: string; part: Area }>> = [];
  model.projects.forEach((project, index) => {
    if (!index || breaks[index]) lines.push([]);
    lines.at(-1)!.push({ name: project.name, part: area(model, project, columns[index] ?? 2, false) });
  });
  const length = (part: Area) => upright ? part.h : part.w, depth = (part: Area) => upright ? part.w : part.h;
  const long = Math.max(0, ...lines.map(line => line.reduce((sum, { part }) => sum + length(part) + GAP.x, -GAP.x)));
  let across = 0;
  for (const line of lines) {
    // Areas of a short line grow to its end, unless they would become mostly empty.
    const rest = (long - line.reduce((sum, { part }) => sum + length(part) + GAP.x, -GAP.x)) / line.length, grow = rest < 900 ? rest : 0;
    const thick = Math.max(...line.map(({ part }) => depth(part)));
    let along = 0;
    for (const { name, part } of line) {
      const size = length(part) + grow, [x, y] = upright ? [across, along] : [along, across];
      areas.set(name, upright ? { x, y, w: thick, h: size } : { x, y, w: size, h: thick });
      for (const [id, box] of moved(part, x, y)) tiles.set(id, box);
      if (part.board) boards.set(name, { ...part.board, x: part.board.x + x, y: part.board.y + y });
      if (part.talk) talks.set(name, { ...part.talk, x: part.talk.x + x, y: part.talk.y + y });
      along += size + GAP.x;
    }
    across += thick + GAP.x;
  }
  const deep = Math.max(0, across - GAP.x);
  return { areas, tiles, boards, talks, width: upright ? deep : long, height: upright ? long : deep };
}

/** The camera that shows a box as large as possible in the free part of the window. */
export function fitCamera(box: Box, free: Box, most = 1.05): Camera {
  const zoom = Math.max(0.1, Math.min(most, free.w / Math.max(1, box.w), free.h / Math.max(1, box.h)));
  return { zoom, x: free.x + (free.w - box.w * zoom) / 2 - box.x * zoom, y: free.y + (free.h - box.h * zoom) / 2 - box.y * zoom };
}
export const detailAt = (zoom: number): Detail => zoom >= 0.72 ? "all" : zoom >= 0.545 ? "large" : zoom >= 0.37 ? "short" : "name";
