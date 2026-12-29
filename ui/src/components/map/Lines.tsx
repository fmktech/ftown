import { memo } from "react";
import { columnsOf } from "./digest-lines";
import { BOARD, TILE } from "./layout";
import type { MapLayout, MapModel } from "./types";

type Point = [x: number, y: number];
/** A line around corners, each a little rounded. */
function path(points: Point[]): string {
  return points.map((point, index) => {
    if (!index) return `M${point}`;
    const next = points[index + 1];
    if (!next) return `L${point}`;
    const towards = (to: Point): Point => {
      const length = Math.hypot(to[0] - point[0], to[1] - point[1]) || 1, part = Math.min(16, length / 2) / length;
      return [point[0] + (to[0] - point[0]) * part, point[1] + (to[1] - point[1]) * part];
    };
    return `L${towards(points[index - 1])}Q${point} ${towards(next)}`;
  }).join("");
}

/** From an unfolded manager to each of its workers. */
export const Lines = memo(function Lines({ model, layout }: { model: MapModel; layout: MapLayout }) {
  return <svg className="m2-lines" aria-hidden="true">{[...model.tiles.values()].filter(tile => tile.unfolded).flatMap(tile => {
    const from = layout.tiles.get(tile.session.id)!, side = from.x + TILE.width, many = tile.children.length;
    return tile.children.flatMap((id, index) => {
      const to = layout.tiles.get(id), worker = model.tiles.get(id);
      if (!to || !worker) return [];
      const column = Math.round((to.x - side) / (TILE.width + 34)), above = to.y - 10 - column * 7, turn = side + 62 - index * Math.min(9, 46 / many), start = from.y + TILE.height / 2 + (index - many / 2) * Math.min(8, 160 / many);
      return <g key={id} className={`m2-line m2-line-${worker.state}`}>
        <path d={path([[side, start], [turn, start], [turn, above], [to.x + 44, above], [to.x + 44, to.y]])} /><circle cx={to.x + 44} cy={to.y - 3} r="7" />
      </g>;
    });
  })}</svg>;
});

/** Dashed, from a ticket on a board to the agents that work on it. It lies below the tiles and runs in the gaps between them. */
export const Ties = memo(function Ties({ model, layout }: { model: MapModel; layout: MapLayout }) {
  return <svg className="m2-ties" aria-hidden="true">{model.projects.flatMap(({ name, board }) => {
    const from = layout.boards.get(name);
    if (!board || !from) return [];
    const places = columnsOf(board, BOARD.width - 8);
    return board.columns.flatMap((column, index) => [...new Set(column.tickets.flatMap(ticket => ticket.agents))].flatMap(id => {
      const to = layout.tiles.get(id);
      if (!to) return [];
      const x = from.x + 4 + places[index].x + places[index].w / 2, end = to.x + to.w - 54, below = to.y + to.h, above = from.y - 18;
      // Right below it there is only one gap; otherwise along the gap beside it.
      const near = above - below < 40 && above > below, beside = to.x + to.w + 17;
      return <g key={`${name} ${column.id} ${id}`}><path d={path(near ? [[x, from.y], [x, above], [end, above], [end, below]] : [[x, from.y], [x, above], [beside, above], [beside, below + 20], [end, below + 20], [end, below]])} /><circle cx={end} cy={below + 3} r="7" /></g>;
    }));
  })}</svg>;
});
