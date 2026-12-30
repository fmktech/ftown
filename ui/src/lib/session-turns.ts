import { buildSessionTree, treeMembers, type SessionTreeNode } from "@/lib/session-tree";
import type { Session } from "@/types";

/** What the person wants last. `presses` tells a later press from an earlier one that wants the same. */
interface Turn<T> { wanted: T; presses: number; done: Promise<void> }

/**
 * Commands may overtake each other on the way. So what concerns the same thing has one command on the way at a time, and after its answer only the
 * person's last wish is sent. `oneAtATime`: the wishes of different keys wait for each other too.
 */
export function createTurns<T>({ oneAtATime = false, changed = () => {} }: { oneAtATime?: boolean; changed?: () => void } = {}) {
  const open = new Map<string, Turn<T>>(), same = (a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);
  let last: Promise<void> | undefined;
  const run = async (key: string, turn: Turn<T>, before: Promise<void> | undefined, send: (wanted: T, still: () => boolean) => Promise<void>, ended?: () => void) => {
    try {
      if (before) await before.catch(() => {});
      for (;;) {
        const { wanted, presses } = turn, still = () => same(turn.wanted, wanted);
        try { await send(wanted, still); if (still()) return; }
        // Without an answer nobody knows what the computer has kept, so a later press is sent even if it wants the same.
        catch (error) { if (turn.presses === presses) throw error; }
      }
    } finally { open.delete(key); ended?.(); changed(); }
  };
  return {
    /** Fails only for the last press: nobody waits for what an earlier one wanted. `send` is asked what to send only when it goes out. */
    ask(key: string, wanted: T, send: (wanted: T, still: () => boolean) => Promise<void>, ended?: () => void): Promise<void> {
      let turn = open.get(key);
      if (turn) { turn.wanted = wanted; turn.presses++; }
      else {
        turn = { wanted, presses: 1, done: Promise.resolve() }; open.set(key, turn);
        const done = turn.done = run(key, turn, oneAtATime ? last : undefined, send, ended);
        if (oneAtATime) { last = done; const free = () => { if (last === done) last = undefined; }; done.then(free, free); }
      }
      const mine = turn, press = turn.presses; changed();
      return mine.done.catch(error => { if (mine.presses === press) throw error; });
    },
    wanted: (): ReadonlyMap<string, T> => new Map([...open].map(([key, { wanted }]) => [key, wanted])),
  };
}

/** Where an agent shall be: under a manager (null: under nobody), or with all its agents in a project. */
export type Place = { under: { id: string; bridgeId: string } | null } | { project: string; projectId?: string; detach: boolean };

function treeOf(rows: Session[], id: string): Session[] {
  const find = (nodes: SessionTreeNode[]): SessionTreeNode | undefined => { for (const node of nodes) { const found = node.session.id === id ? node : find(node.children); if (found) return found; } };
  const node = find(buildSessionTree(rows)); return node ? treeMembers(node) : [];
}

/** The computers' rows with the person's last wishes on them. A refused or unanswered wish leaves the computer's row by itself. */
export function withWishes(rows: Session[], names: ReadonlyMap<string, string>, places: ReadonlyMap<string, Place>): Session[] {
  if (!names.size && !places.size) return rows;
  let shown = rows;
  for (const [id, place] of places) {
    if ("under" in place) {
      const manager = place.under && shown.find(row => row.id === place.under!.id);
      shown = shown.map(row => row.id !== id ? row : { ...row, parentSessionId: place.under?.id, parentBridgeId: place.under?.bridgeId, ...(manager && { projectName: manager.projectName, projectId: manager.projectId }) });
    } else {
      const members = new Set(treeOf(shown, id).map(row => row.id));
      shown = shown.map(row => !members.has(row.id) ? row : { ...row, projectName: place.project || undefined, projectId: place.projectId, ...(row.id === id && place.detach && { parentSessionId: undefined, parentBridgeId: undefined }) });
    }
  }
  return shown.map(row => { const name = names.get(row.id); return name === undefined || name === row.name ? row : { ...row, name }; });
}

/** What the queue needs from the list of agents. The rows are the computers' own, without wishes; each command fails if its computer refuses it. */
interface Places {
  rows: () => Session[];
  under: (agent: Session, manager: { id: string; bridgeId: string } | null) => Promise<void>;
  toProject: (agent: Session, place: Extract<Place, { project: string }>, detach: boolean) => Promise<void>;
  changed: () => void;
}

/** The page's one queue for changes of place. Trees overlap, so it makes one move at a time. */
export function createPlaces({ rows, under, toProject, changed }: Places) {
  const turns = createTurns<Place>({ oneAtATime: true, changed });
  /** Whose last command had no answer: what their rows say may be old. */
  const unsure = new Set<string>();
  const move = async (id: string, place: Extract<Place, { project: string }>, still: () => boolean) => {
    const asked = new Set<string>();
    // The tree is read anew for each command: agents may join or leave it meanwhile. The manager goes last, so that the tree changes its place at the end.
    const there = (row: Session) => (row.projectName || "") === place.project && (place.projectId === undefined || row.projectId === place.projectId) && !(row.id === id && place.detach) && !unsure.has(row.id);
    while (still()) {
      const members = treeOf(rows(), id), next = members.find(row => !asked.has(row.id) && !there(row));
      if (!next) return;
      asked.add(next.id); unsure.add(next.id);
      try { await toProject(next, place, next.id === id && place.detach); unsure.delete(next.id); }
      catch (error) {
        const moved = treeOf(rows(), id).filter(there).length, why = error instanceof Error ? error.message : String(error);
        throw members.length === 1 ? error : new Error(`${moved} of ${members.length} agents ${moved === 1 ? "was" : "were"} moved to ${place.project || "no project"}. ${why}`);
      }
    }
  };
  return {
    wanted: turns.wanted,
    ask: (id: string, wanted: Place): Promise<void> => {
      // The list already shows it without its manager, but the wish that took it out may never have been carried out: the new one has to do that too.
      const before = turns.wanted().get(id), out = !!before && ("under" in before ? !before.under : before.detach);
      return turns.ask(id, "under" in wanted || !out ? wanted : { ...wanted, detach: true }, async (place, still) => {
        if (!("under" in place)) return move(id, place, still);
        const agent = rows().find(row => row.id === id);
        if (agent) await under(agent, place.under);
      });
    },
  };
}
