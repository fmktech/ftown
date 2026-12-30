import { loadBoard } from "./board-loader";
import { loadedLater } from "./loaded-later";

/* The way to the Skills page and the model routing. Nothing of them is imported here: the first terminal must not wait for them. */

export type Management = typeof import("@/components/management");
/** The low priority leaves the line to the terminal. It brings no styles, so that none can hold it up: scripts/page-weight.mjs looks. */
export const { load: loadManagement, here: managementHere } = loadedLater<Management>(() => import(/* webpackFetchPriority: "low" */ "@/components/management"));
/** Each time a terminal is drawn, or when a computer is ready and none is open: so they are here before the net is needed for them. The board too. */
export function managementSoon(): void { for (const load of [loadManagement, loadBoard]) load().catch(() => {}); }
