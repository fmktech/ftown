import type { Session } from '../types.js';
import type { RemoteBoardChild, SessionCard, TreeEvent, TreeEventKind, TreeEventLogApi } from './contract.js';

/** Child changes landing within this window are coalesced into one parent mail. */
export const CHILD_UPDATE_BATCH_MS = 5_000;
const MAX_CHILDREN_LISTED = 12;
const HEADLINE_MAX = 60;
const WAKING_STATES = new Set(['done', 'blocked', 'failed']);
/** Child event kinds that describe a card change worth reporting. */
const REPORTED_KINDS = new Set<TreeEventKind>(['status', 'pr', 'exit', 'removed', 'idle', 'attention']);

export interface ChildUpdateDeps {
  events: Pick<TreeEventLogApi, 'read'>;
  loadSession(id: string): Promise<Session | null>;
  /** Live card (declared + bridge-derived facts) of a child on this bridge. */
  card(id: string): Promise<SessionCard | null>;
  remoteChildren?(parentId: string): Promise<RemoteBoardChild[]>;
  /** Extra liveness probe, e.g. runner.isRunning. Stored status/shell checks always apply. */
  parentAlive?(parent: Session): boolean | Promise<boolean>;
  send(parent: Session, body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
  /** Last event seq already reported (or deliberately skipped) for this parent; null when never stored. */
  loadCursor(parentId: string): Promise<number | null>;
  saveCursor(parentId: string, seq: number): Promise<void>;
  now(): number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (timer: unknown) => void;
}

function statusState(event: TreeEvent): string | null {
  if (event.kind !== 'status') return null;
  const index = event.summary.indexOf(':');
  return index > 0 ? event.summary.slice(0, index) : null;
}

/** True when the event alone justifies waking the parent. Headline/progress edits never do. */
export function isWakingEvent(event: TreeEvent, history: readonly TreeEvent[]): boolean {
  switch (event.kind) {
    case 'exit': case 'removed': case 'pr': case 'idle': return true;
    case 'status': {
      const state = statusState(event);
      if (!state || !WAKING_STATES.has(state)) return false;
      const previous = history.filter(row => row.sessionId === event.sessionId && row.kind === 'status' && row.seq < event.seq).at(-1);
      return !previous || statusState(previous) !== state;
    }
    default: return false;
  }
}

/** Mirrors decideRoute: a parent receives child updates only while it is a running agent. */
export function parentCanReceive(parent: Session | null, parentId: string): parent is Session {
  return !!parent && parent.id === parentId && parent.status === 'running' && parent.shellType !== 'shell';
}

function prNumber(url: string): string {
  const match = /\/pull\/(\d+)/.exec(url);
  return match ? `#${match[1]}` : '';
}

function clip(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

export function formatChildPart(name: string, events: readonly TreeEvent[], card: SessionCard | null, remote: RemoteBoardChild | undefined, now: number): string {
  const kinds = new Set(events.map(event => event.kind));
  const declared = card?.declared ?? remote?.card ?? null;
  const status = card?.derived.status ?? remote?.status;
  const bits: string[] = [];
  if (kinds.has('removed')) bits.push('removed');
  else if (kinds.has('exit') || status === 'completed' || status === 'error') bits.push(status === 'error' ? 'exited (error)' : 'exited');
  else {
    const state = declared?.state ?? '';
    const idleSince = card?.derived.activity === 'idle' ? Date.parse(card.derived.idleSince ?? '') : NaN;
    const idle = Number.isFinite(idleSince) && (kinds.has('idle') || now - idleSince >= 60_000)
      ? `idle ${Math.max(1, Math.floor((now - idleSince) / 60_000))}m` : '';
    bits.push([state, idle].filter(Boolean).join(', ') || 'working');
  }
  const pr = card?.derived.pr;
  if (pr) bits.push(`(PR${prNumber(pr.url) ? ` ${prNumber(pr.url)}` : ''} ${pr.state})`);
  else {
    const prEvent = events.filter(event => event.kind === 'pr').at(-1);
    if (prEvent) bits.push(`(${clip(prEvent.summary.replace(/:\s*\S+$/, ''), 40)})`);
  }
  const questions = card?.derived.openAttention ?? 0;
  if (questions > 0) bits.push(questions === 1 ? '(question waiting)' : `(${questions} questions waiting)`);
  if (declared?.headline) bits.push(`"${clip(declared.headline, HEADLINE_MAX)}"`);
  return `${clip(name, 60)}: ${bits.join(' ')}`;
}

/**
 * Pushes children's card changes to their parent as their own mail.
 * Reads the parent's tree event log from a durable cursor, so a change is
 * mailed once even across a bridge restart. Only waking changes schedule a
 * delivery; quieter edits stay past the cursor and ride along with the next one.
 */
export class ChildUpdateNotifier {
  private timers = new Map<string, unknown>();
  private chains = new Map<string, Promise<void>>();
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancel: (timer: unknown) => void;

  constructor(private deps: ChildUpdateDeps) {
    this.schedule = deps.schedule ?? ((fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; });
    this.cancel = deps.cancel ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  /** Called after every append to `rootId`'s tree event log. */
  observe(rootId: string, event: TreeEvent): Promise<void> {
    if (event.sessionId === rootId || !REPORTED_KINDS.has(event.kind)) return Promise.resolve();
    return this.serial(rootId, async () => {
      if ((await this.deps.loadCursor(rootId)) === null) await this.deps.saveCursor(rootId, event.seq - 1);
    }).then(() => {
      if (this.timers.has(rootId)) return;
      this.timers.set(rootId, this.schedule(() => { this.timers.delete(rootId); void this.flush(rootId); }, CHILD_UPDATE_BATCH_MS));
    });
  }

  stop(): void {
    for (const timer of this.timers.values()) this.cancel(timer);
    this.timers.clear();
  }

  /** Resolves once queued work for this parent has finished (tests, shutdown). */
  settled(parentId: string): Promise<void> {
    return this.chains.get(parentId) ?? Promise.resolve();
  }

  /** Delivers pending changes for one parent if any of them wakes. Exposed for tests. */
  flush(parentId: string): Promise<void> {
    return this.serial(parentId, () => this.flushLocked(parentId));
  }

  private serial(parentId: string, task: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(parentId) ?? Promise.resolve()).then(task).catch((error: unknown) => {
      console.warn('[Coordination] Child update delivery failed:', error instanceof Error ? error.message : String(error));
    });
    this.chains.set(parentId, next);
    void next.then(() => { if (this.chains.get(parentId) === next) this.chains.delete(parentId); });
    return next;
  }

  private async readAll(parentId: string): Promise<TreeEvent[]> {
    const all: TreeEvent[] = [];
    let cursor = 0;
    for (;;) {
      const page = await this.deps.events.read(parentId, { since: cursor, limit: 500 });
      if (!page.events.length || page.cursor <= cursor) break;
      all.push(...page.events);
      cursor = page.cursor;
    }
    return all;
  }

  private async flushLocked(parentId: string): Promise<void> {
    const cursor = await this.deps.loadCursor(parentId);
    if (cursor === null) return;
    const history = await this.readAll(parentId);
    const pending = history.filter(event => event.seq > cursor && event.sessionId !== parentId && REPORTED_KINDS.has(event.kind));
    if (!pending.length || !pending.some(event => isWakingEvent(event, history))) return;
    const head = pending.at(-1)!.seq;

    const parent = await this.deps.loadSession(parentId);
    if (!parentCanReceive(parent, parentId) || (this.deps.parentAlive && !await this.deps.parentAlive(parent))) {
      // Same conditions as attention routing: no mail to stopped or shell parents.
      await this.deps.saveCursor(parentId, head);
      return;
    }

    const byChild = new Map<string, TreeEvent[]>();
    for (const event of pending) {
      const rows = byChild.get(event.sessionId) ?? [];
      byChild.delete(event.sessionId);
      byChild.set(event.sessionId, [...rows, event]);
    }
    const remote = await this.deps.remoteChildren?.(parentId).catch(() => []) ?? [];
    const now = this.deps.now();
    const ids = [...byChild.keys()];
    const parts = await Promise.all(ids.slice(0, MAX_CHILDREN_LISTED).map(async (id) => {
      const rows = byChild.get(id)!;
      const card = await this.deps.card(id).catch(() => null);
      const remoteChild = remote.find(child => child.id === id);
      const name = card?.name ?? remoteChild?.name ?? rows.at(-1)!.sessionName;
      return formatChildPart(name, rows, card, remoteChild, now);
    }));
    if (ids.length > MAX_CHILDREN_LISTED) parts.push(`+${ids.length - MAX_CHILDREN_LISTED} more`);

    const result = await this.deps.send(parent, {
      from: 'ftown',
      fromName: 'child updates',
      type: 'message',
      threadId: `child-updates:${parentId}`,
      idempotencyKey: `child-updates:${parentId}:${head}`,
      body: `[ftown] children: ${parts.join(' · ')}`,
    });
    if (!result.ok) throw new Error(result.error ?? 'Parent inbox unavailable');
    await this.deps.saveCursor(parentId, head);
  }
}
