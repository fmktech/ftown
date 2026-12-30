import { loadedLater } from "./loaded-later";
import { withStyles } from "./late-styles";

/* The way to the board of a project. A part of its own, because it brings styles: only the board waits for them. */

export type Board = typeof import("@/components/ProjectBoardPanel");
export const { load: loadBoard, here: boardHere } = loadedLater<Board>(withStyles(() => import(/* webpackFetchPriority: "low" */ "@/components/ProjectBoardPanel")));
