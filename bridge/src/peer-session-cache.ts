import { createHash } from 'node:crypto';
import { readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { CARD_STATES, BLOCKED_ON_KINDS } from './coordination/contract.js';
import { PROJECT_DIRECTORY, projectDirectoryEntry } from './project-directory-protocol.js';
import type { ApplicationJson } from './security/protocol.js';
import type { PeerControl } from './peer-control.js';

// Store only the fields needed to draw the project tree.
const row = z.object({
  id: z.string(), bridgeId: z.string(), name: z.string(), projectName: z.string().optional(), projectId: z.string().optional(),
  parentBridgeId: z.string().optional(), parentSessionId: z.string().optional(),
  status: z.enum(['pending', 'running', 'completed', 'error', 'disconnected']),
  card: z.object({
    state: z.enum(CARD_STATES), headline: z.string(), updatedAt: z.string(), next: z.string().optional(),
    progress: z.object({ done: z.number(), total: z.number() }).optional(),
    blockedOn: z.object({ kind: z.enum(BLOCKED_ON_KINDS), text: z.string(), ref: z.string().optional() }).optional(),
  }).optional(),
  createdAt: z.string(), updatedAt: z.string(), boardBlocked: z.boolean().optional(),
});
const snapshot = z.object({ sessions: z.array(row) });
export function parsePeerSessions(body: unknown, owner: string) {
  const rows = snapshot.parse(body).sessions;
  if (rows.some(session => session.bridgeId !== owner)) throw new Error('Invalid session owner');
  return rows;
}
/** `tree=1`: only these fields. A computer that does not know the question gives whole sessions, without a mark. Other fields need another number. */
const TREE_SESSIONS = '/api/sessions?boardAttention=1&tree=1';

/** The sessions that do not fit the short form. */
export const misfitSessions = (sessions: { id: string }[]): string => sessions.filter(session => !row.safeParse(session).success).map(session => session.id).join(', ');

/** The answer to `tree=1`: the rows with a mark, or only `same` when the asker's mark is still right. */
export function peerSessionTree(sessions: unknown[], known: string | null): { sessions: z.infer<typeof row>[]; mark: string } | { same: string } {
  const rows = z.array(row).parse(sessions);
  const mark = createHash('sha256').update(JSON.stringify(rows)).digest('base64url').slice(0, 22);
  return known === mark ? { same: mark } : { sessions: rows, mark };
}

export function startPeerSessionCache(peers: Pick<PeerControl, 'list' | 'http' | 'periodicTurn'>, path: string, changed?: (sessions: z.infer<typeof row>[]) => void,
  authoritativeRoster?: () => boolean) {
  /** The last answer of each computer that gives marks. Only in memory: after a restart the whole list is read once. */
  const answers = new Map<string, { mark: string; body: ApplicationJson }>();
  return startPeerCache(peers, path, 'sessions', row, async id => {
    const done = peers.periodicTurn(id, 'sessions');
    if (!done) throw new Error('Not due over this forwarded link');
    const last = answers.get(id);
    const reply = await peers.http(id, 'GET', TREE_SESSIONS + (last ? '&mark=' + last.mark : ''), undefined, undefined, 'background');
    if (reply.status === 401 || reply.status === 403) answers.delete(id);
    if (reply.status !== 200) return reply;
    const { same, mark } = (reply.body ?? {}) as { same?: unknown; mark?: unknown };
    if (same !== undefined) {
      if (!last || same !== last.mark) { answers.delete(id); throw new Error('Unknown session list'); }
      done();
      return { ...reply, body: last.body };
    }
    if (typeof mark === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(mark)) answers.set(id, { mark, body: reply.body }); else answers.delete(id);
    done();
    return reply;
  }, parsePeerSessions,
    changed && ((before, after) => {
      const previous = new Map(before.map(row => [row.id, row]));
      const current = new Map(after.map(row => [row.id, row]));
      const rows = [];
      for (const id of new Set([...previous.keys(), ...current.keys()])) {
        const old = previous.get(id), next = current.get(id);
        if (JSON.stringify(old) === JSON.stringify(next)) continue;
        if (old) rows.push(old);
        if (next) rows.push(next);
      }
      if (rows.length) changed(rows);
    }), authoritativeRoster);
}

export async function startPeerProjectDirectory(peers: Pick<PeerControl, 'list' | 'directHttp' | 'connectDirect' | 'periodicTurn'>, path: string,
  authoritativeRoster?: () => boolean) {
  const cache = await startPeerCache(peers, path, 'projects', projectDirectoryEntry, async id => {
    if (!await peers.connectDirect(id, 'background')) throw new Error('Peer is offline');
    const done = peers.periodicTurn(id, 'projects');
    if (!done) throw new Error('Not due over this forwarded link');
    const reply = await peers.directHttp(id, PROJECT_DIRECTORY, {});
    if (reply.status === 200) done();
    return reply;
  }, (body, owner) => {
    const { projects } = z.object({ projects: z.array(projectDirectoryEntry) }).parse(body);
    if (projects.some(project => project.bridgeId !== owner)) throw new Error('Invalid project owner');
    return projects;
  }, undefined, authoritativeRoster);
  return { ...cache, rememberMove: (entry: z.infer<typeof projectDirectoryEntry>) =>
    cache.update(entry.bridgeId, rows => [...rows.filter(row => row.id !== entry.id), entry]) };
}

async function startPeerCache<T>(peers: Pick<PeerControl, 'list'>, path: string, kind: 'sessions' | 'projects',
  rowSchema: z.ZodType<T>, fetch: (owner: string) => Promise<{ status: number; body: ApplicationJson }>,
  parse: (body: unknown, owner: string) => T[], changed?: (previous: T[], current: T[]) => void, authoritativeRoster?: () => boolean) {
  const endpointFilename = new RegExp('^peer-' + kind + '-[A-Za-z0-9_-]{43}\\.json$');
  if (endpointFilename.test(basename(path))) {
    for (const name of await readdir(dirname(path))) {
      if (name !== basename(path) && endpointFilename.test(name)) await unlink(join(dirname(path), name));
    }
  }
  let saved: Record<string, T[]> = {};
  try { saved = z.record(z.string(), z.array(rowSchema)).parse(JSON.parse(await readFile(path, 'utf8'))); } catch {}
  let active: Promise<void> | undefined;
  const generation = new Map<string, number>();
  let persisting = Promise.resolve();
  function persist() {
    // Queue atomic replacements from both periodic discovery and move acknowledgements.
    persisting = persisting.catch(() => {}).then(async () => {
      await writeFile(path + '.tmp', JSON.stringify(saved), { mode: 0o600 });
      await rename(path + '.tmp', path);
    });
    return persisting;
  }
  async function refresh() {
    const started = new Map(generation);
    const approved = await peers.list();
    // A temporarily expired workspace denies reads. Keep the saved rows until a current roster can confirm removals.
    if (!approved.length && authoritativeRoster && !authoritativeRoster()) return;
    const next = { ...saved };
    for (const key of Object.keys(next)) {
      if (!approved.some(peer => peer.endpointId === key)) delete next[key];
    }
    await Promise.all(approved.map(async peer => {
      try {
        const result = await fetch(peer.bridgeId);
        if (result.status === 401 || result.status === 403) { delete next[peer.endpointId]; return; }
        if (result.status !== 200) return;
        try { next[peer.endpointId] = parse(result.body, peer.bridgeId); }
        catch { delete next[peer.endpointId]; }
      } catch { /* Keep the last complete snapshot until the peer responds. */ }
    }));
    for (const [key, version] of generation) {
      if (started.get(key) !== version && saved[key]) next[key] = saved[key];
    }
    if (JSON.stringify(next) === JSON.stringify(saved)) return;
    const previous = saved;
    saved = next;
    if (changed) {
      for (const endpoint of new Set([...Object.keys(previous), ...Object.keys(next)])) {
        const oldRows = previous[endpoint] ?? [];
        const newRows = next[endpoint] ?? [];
        if (JSON.stringify(oldRows) !== JSON.stringify(newRows)) changed(oldRows, newRows);
      }
    }
    await persist();
  }
  const tick = () => {
    active ??= refresh().catch(() => console.error('Could not persist peer ' + kind)).finally(() => { active = undefined; });
    return active;
  };
  tick();
  const timer = setInterval(tick, 30_000);
  timer.unref();
  return {
    list: async () => (await peers.list()).flatMap(peer => saved[peer.endpointId] ?? []),
    async update(owner: string, edit: (rows: T[]) => T[]) {
      const peer = (await peers.list()).find(item => item.bridgeId === owner);
      if (!peer) return;
      const key = peer.endpointId;
      generation.set(key, (generation.get(key) ?? 0) + 1);
      saved = { ...saved, [key]: edit(saved[key] ?? []) };
      await persist();
    },
    refresh: tick,
    stop: () => { clearInterval(timer); return active; },
  };
}
