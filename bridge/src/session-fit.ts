import type { Session } from './types.js';

/** Bytes of JSON that a page gets as a list. It must fit into one message even where nothing in it can be compressed, and a slow line has to carry it. */
export const SESSION_LIST_BYTES = 180_000;
/** What a list in its shortest form may have: ids and folders can be compressed, and one message carries no more. */
export const SESSION_LIST_MOST_BYTES = 330_000;
/** A page shows the beginning of a first prompt: as a name, in one line and as a tooltip. */
export const PROMPT_CHARS = 300;

/** At most `max` characters, with a mark where something is missing. No character is cut in two. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 2);
  return text.slice(0, last >= 0xd800 && last < 0xdc00 ? max - 2 : max - 1) + '…';
}

const NO_PREVIEW = -1;
/** Finished sessions lose their words before those that run. 0 is the shortest form; only a list that is too large even then goes on without previews. */
const STEPS: ReadonlyArray<[finished: boolean, max: number]> =
  [[true, 300], [false, 300], [true, 100], [true, 40], [false, 100], [false, 40], [true, 0], [false, 0], [true, NO_PREVIEW], [false, NO_PREVIEW]];
const SHORTEST = 40;

/** Texts get shorter; the shortest form also goes without brief and usage. What somebody acts on (ids, folder, state, links, accounts, preview) stays as it is. */
function shorten<T extends Partial<Session>>(session: T, max: number): T {
  if (max === NO_PREVIEW) { const { preview: _preview, ...rest } = session; return rest as T; }
  const row: Partial<Session> = { ...session }, chars = max || SHORTEST;
  if (row.command !== undefined) row.command = cutText(row.command, chars);
  if (row.card) {
    const { next, blockedOn, ...card } = row.card;
    row.card = { ...card, headline: cutText(card.headline, chars), ...(next !== undefined && max && { next: cutText(next, chars) }),
      ...(blockedOn && { blockedOn: { ...blockedOn, text: cutText(blockedOn.text, chars) } }) };
  }
  if (row.block) row.block = { ...row.block, screenTail: max ? cutText(row.block.screenTail, chars) : '' };
  if (max <= 100) delete row.plan;
  if (!max) {
    if (row.name !== undefined) row.name = cutText(row.name, 100);
    for (const key of ['prompt', 'lastError', 'errorReason', 'brief', 'usage'] as const) delete row[key];
    return row as T;
  }
  for (const key of ['prompt', 'lastError', 'errorReason'] as const) if (row[key] !== undefined) row[key] = cutText(row[key], chars);
  if (row.brief) row.brief = { ...row.brief, ...(row.brief.text !== undefined && { text: cutText(row.brief.text, chars) }), notes: row.brief.notes.slice(-Math.ceil(chars / 50)) };
  return row as T;
}

/**
 * All sessions, in at most `limit` bytes of JSON: when they do not fit, their texts get shorter, the largest session first. None is left
 * out, because who reads a list takes a missing session for a removed one. In the shortest form they may have `most` bytes; with more there
 * is no list.
 */
export function fitSessions<T extends Partial<Session>>(rows: readonly T[], limit: number, most = limit): { sessions: T[]; shortened: boolean } {
  const sessions = [...rows], bytes = (row: T) => Buffer.byteLength(JSON.stringify(row)) + 1, sizes = sessions.map(bytes);
  let total = sizes.reduce((sum, size) => sum + size, 2), shortened = false;
  for (const [finished, max] of STEPS) {
    const goal = max === NO_PREVIEW ? most : limit;
    if (total <= goal) break;
    const largestFirst = sessions.map((_, i) => i).filter(i => finished === (sessions[i]!.status !== 'running' && sessions[i]!.status !== 'pending')).sort((a, b) => sizes[b]! - sizes[a]!);
    for (const i of largestFirst) {
      if (total <= goal) break;
      sessions[i] = shorten(sessions[i]!, max); shortened = true;
      const size = bytes(sessions[i]!); total += size - sizes[i]!; sizes[i] = size;
    }
  }
  if (total > most) throw new Error(`The list of ${rows.length} sessions is too large, even in its shortest form`);
  return { sessions, shortened };
}
