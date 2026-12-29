import type { ProjectDigest } from "../../../../bridge/src/project-digest-protocol";

/* Asking the computers for a glance at boards and discussions: only when nothing else needs the line, and one question at a time for each computer. */

export interface Home { bridgeId: string; /** Which connection to it this is. */ connection: number; /** In the order of the list. */ projects: readonly string[] }
export interface Kept { mark: string; digest: ProjectDigest }
interface Deps {
  ask: (bridgeId: string, projects: Array<{ projectId: string; mark?: string }>) => Promise<{ success: boolean; data?: unknown }>;
  /** Says when all terminals stand and nobody types there, or that it gave up. */
  quiet: (signal: AbortSignal) => Promise<string>;
  /** Looked at again right before each question: the homes and projects that may be asked about now. */
  homes: () => readonly Home[];
  changed: (kept: ReadonlyMap<string, Kept>) => void;
}
/** As many as a computer takes in one question. */
const MOST = 50;

const text = (value: unknown): value is string => typeof value === "string";
const number = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown, most: number, good: (item: Record<string, unknown>) => boolean) => Array.isArray(value) && value.length <= most && value.every(item => record(item) && good(item));

/** A computer's answer, or what is kept on this device, may be anything. */
export function isDigest(value: unknown): value is ProjectDigest {
  if (!record(value)) return false;
  const { board, thread, answered } = value;
  return (board === undefined || record(board) && number(board.ticketCount) && (board.changedAt === undefined || text(board.changedAt)) && (board.moreColumns === undefined || number(board.moreColumns))
      && list(board.columns, 200, column => text(column.id) && text(column.label) && number(column.count))
      && list(board.tickets, 3, ticket => [ticket.id, ticket.title, ticket.column, ticket.changedAt].every(text) && Array.isArray(ticket.sessionIds) && ticket.sessionIds.length <= 20 && ticket.sessionIds.every(text)))
    && (thread === undefined || record(thread) && [thread.id, thread.channelId, thread.title].every(text)
      && list(thread.posts, 2, post => [post.id, post.text, post.createdAt].every(text) && record(post.author) && text(post.author.name)))
    && (answered === undefined || record(answered) && [answered.threadId, answered.postId, answered.createdAt].every(text));
}
export function readKept(raw: string | null): Map<string, Kept> {
  try {
    const stored: unknown = JSON.parse(raw ?? "{}");
    return new Map(record(stored) ? Object.entries(stored).filter((entry): entry is [string, Kept] => record(entry[1]) && text(entry[1].mark) && isDigest(entry[1].digest)) : []);
  } catch { return new Map(); }
}

export function createDigests({ ask, quiet, homes, changed }: Deps, start: ReadonlyMap<string, Kept> = new Map()) {
  let kept = start;
  const busy = new Set<string>(), refused = new Map<string, number>(), left = new Map<string, readonly string[]>();

  function take(asked: readonly string[], data: unknown): string[] | undefined {
    if (!record(data) || !Array.isArray(data.projects)) return undefined;
    const next = new Map(kept);
    for (const row of data.projects) {
      if (!record(row) || !text(row.projectId) || !asked.includes(row.projectId)) continue;
      if (row.error !== undefined) next.delete(row.projectId);
      else if (text(row.mark) && isDigest(row.digest)) next.set(row.projectId, { mark: row.mark, digest: row.digest });
    }
    if (next.size !== kept.size || [...next].some(([id, item]) => kept.get(id) !== item)) changed(kept = next);
    return Array.isArray(data.left) ? asked.filter(id => (data.left as unknown[]).includes(id)) : [];
  }

  /** True when the computer answered. */
  async function one(bridgeId: string, signal: AbortSignal): Promise<boolean> {
    if (busy.has(bridgeId)) return false;
    let answered = false;
    busy.add(bridgeId);
    try {
      let rest: readonly string[] | undefined;
      while (!rest || rest.length) {
        // Still opening or somebody types for half a minute: the next turn is soon enough.
        if (await quiet(signal) !== "quiet" || signal.aborted) break;
        const home = homes().find(item => item.bridgeId === bridgeId);
        if (!home || refused.get(bridgeId) === home.connection) break;
        // Those left over from the last answer first, or on a slow computer the last ones would never have their turn.
        const late = left.get(bridgeId) ?? [], open: readonly string[] = rest ? rest.filter(id => home.projects.includes(id)) : [...home.projects.filter(id => late.includes(id)), ...home.projects.filter(id => !late.includes(id))];
        const asked = open.slice(0, MOST);
        if (!asked.length) break;
        const reply = await ask(bridgeId, asked.map(projectId => { const mark = kept.get(projectId)?.mark; return { projectId, ...(mark !== undefined && { mark }) }; }));
        // An older ftown does not know the question. A new one comes only with a new connection.
        if (!reply.success) { refused.set(bridgeId, home.connection); break; }
        const over = take(asked, reply.data);
        if (!over) break;
        answered = true;
        rest = [...over, ...open.slice(MOST)];
        left.set(bridgeId, rest);
        if (over.length === asked.length) break; // Nothing at all: no second question for the same.
      }
    } catch (error) {
      // Refused, not lost on the way: an older ftown. Everything else gets another try with the next turn.
      if ((error as { code?: unknown } | null)?.code === "permission_denied") { const home = homes().find(item => item.bridgeId === bridgeId); if (home) refused.set(bridgeId, home.connection); }
    } finally { busy.delete(bridgeId); }
    return answered;
  }
  /** Whether any computer answered. */
  return { turn: async (signal: AbortSignal) => (await Promise.all(homes().map(home => one(home.bridgeId, signal)))).includes(true) };
}
