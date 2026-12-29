import type { MapBoard, MapDigest, MapGlance, MapTalk } from "./types";

/* What of a project's board and discussion stands on the map. All texts are other people's: shown as text only. */

/** Longer ago, a project has only its icons. */
export const ACTIVE_MS = 3 * 60 * 60_000;
const MOST_COLUMNS = 6;
const lately = (at: string | undefined, now: number) => !!at && now - Date.parse(at) < ACTIVE_MS;

/** The board, when a ticket changed lately. `placeOf` names the tile that stands for an agent, if it is in this project. */
export function boardOf({ board, projectId }: MapDigest, { boards, now }: MapGlance, placeOf: (sessionId: string) => string | undefined): MapBoard | undefined {
  if (!boards || !board || !lately(board.changedAt, now)) return undefined;
  const tickets = board.tickets.filter(ticket => lately(ticket.changedAt, now)), held = new Set(tickets.map(ticket => ticket.column));
  // Those with a ticket come first when there is no room for all; the order stays the board's.
  let room = MOST_COLUMNS - board.columns.filter(column => held.has(column.id)).length;
  const shown = board.columns.filter(column => held.has(column.id) || room-- > 0), more = board.columns.length - shown.length + (board.moreColumns ?? 0);
  return { ...(projectId && { projectId }), count: board.ticketCount, ...(more > 0 && { more }),
    columns: shown.map(({ id, label, count }) => ({ id, label, count, tickets: tickets.filter(ticket => ticket.column === id).map(ticket => ({ id: ticket.id, title: ticket.title, at: ticket.changedAt, agents: [...new Set(ticket.sessionIds.flatMap(agent => placeOf(agent) ?? []))] })) })) };
}

/** The thread with the newest post, when somebody wrote lately or answered the person and that was not read yet. */
export function talkOf({ thread, answered, projectId }: MapDigest, { talks, now, read }: MapGlance): MapTalk | undefined {
  const news = answered && !read.has(answered.postId) ? answered : undefined;
  if (!talks || !thread || !(news || lately(thread.posts.at(-1)?.createdAt, now))) return undefined;
  return { ...(projectId && { projectId }), threadId: thread.id, channelId: thread.channelId, title: thread.title, ...(news && { answered: { threadId: news.threadId, postId: news.postId } }),
    posts: thread.posts.map(({ id, text, author, createdAt }) => ({ id, text, name: author.name, at: createdAt })) };
}

/** Left edge and width of each column of a board: those with tickets are wider. The lines to the agents count on it. */
export function columnsOf({ columns }: MapBoard, width: number): Array<{ x: number; w: number }> {
  const parts = columns.map(column => column.tickets.length ? 2.1 : 1), all = parts.reduce((sum, part) => sum + part, 0);
  let x = 0;
  return parts.map(part => { const w = width * part / all, at = { x, w }; x += w; return at; });
}
export const clock = (at: string) => { const day = new Date(at); return Number.isNaN(day.getTime()) ? "" : day.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }); };
