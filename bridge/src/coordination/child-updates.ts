import type { Session } from '../types.js';
import { prWords } from '../pull-request-checks.js';
import type { RemoteBoardChild, SessionCard, TreeEvent, TreeEventKind, TreeEventLogApi } from './contract.js';

/** Child changes landing within this window are coalesced into one parent mail. */
export const CHILD_UPDATE_BATCH_MS = 5_000;
/** A `result` mail this close to a done card or clean exit already woke the parent for it. */
export const CHILD_RESULT_WINDOW_MS = 120_000;
/** A done card waits this long for the child's `result` mail before it wakes the parent itself. */
export const CHILD_RESULT_GRACE_MS = 30_000;
/** Failed deliveries back off 5s, 10s, 20s, ... this many times, then wait for the next event or restart. */
export const CHILD_UPDATE_MAX_RETRIES = 6;
const MAX_CHILDREN_LISTED = 12;
const HEADLINE_MAX = 60;
const CLEAN_EXIT = 'exited: completed';
const WAKING_STATES = new Set(['done', 'blocked', 'failed']);
/** Child event kinds that describe a card change worth reporting. */
const REPORTED_KINDS = new Set<TreeEventKind>(['status', 'pr', 'exit', 'removed', 'idle', 'attention']);

export interface ChildUpdateCursor {
  /** Last event seq already reported (or deliberately skipped) for this parent. */
  cursor: number;
  /** Events up to this seq were judged not worth a wake. They still ride along with the next update. */
  quiet?: number;
}

export interface ChildUpdateDeps {
  events: Pick<TreeEventLogApi, 'read'>;
  loadSession(id: string): Promise<Session | null>;
  /** Live card (declared + bridge-derived facts) of a child on this bridge. */
  card(id: string): Promise<SessionCard | null>;
  remoteChildren?(parentId: string): Promise<RemoteBoardChild[]>;
  /** Extra liveness probe, e.g. runner.isRunning. Stored status/shell checks always apply. */
  parentAlive?(parent: Session): boolean | Promise<boolean>;
  send(parent: Session, body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
  /** Null when never stored. Throws when the stored value cannot be read right now. */
  loadCursor(parentId: string): Promise<ChildUpdateCursor | null>;
  saveCursor(parentId: string, position: ChildUpdateCursor): Promise<void>;
  now(): number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (timer: unknown) => void;
}

function statusState(event: TreeEvent): string | null {
  if (event.kind !== 'status') return null;
  const index = event.summary.indexOf(':');
  return index > 0 ? event.summary.slice(0, index) : null;
}

/**
 * `ref` of an idle event: `<work started>/<event emitted>` as ISO times on the child's clock.
 * The length of the interval places the start on the parent's clock, whatever the skew.
 */
export function idleWorkRef(workStartedAt: string | undefined, now: number): string | undefined {
  return workStartedAt ? `${workStartedAt}/${new Date(now).toISOString()}` : undefined;
}

/** When the work before an idle event began, on the parent's clock. */
function workStart(event: TreeEvent): number | null {
  const [from, to, ...rest] = (event.ref ?? '').split('/').map(value => Date.parse(value));
  const start = Date.parse(event.ts) - (to - from);
  return rest.length || !Number.isFinite(start) || to < from ? null : start;
}

/**
 * True when the parent already heard what this idle, done or clean exit event says.
 * An idle child reported when its card became done, or it sent a `result` mail, since it
 * last started working. When that start is unknown the idle event is treated as news.
 */
export function isAlreadyReported(event: TreeEvent, history: readonly TreeEvent[]): boolean {
  const own = history.filter(row => row.sessionId === event.sessionId);
  const results = own.filter(row => row.kind === 'result').map(row => Date.parse(row.ts));
  if (event.kind === 'idle') {
    const work = workStart(event);
    if (work === null) return false;
    if (results.some(ts => ts >= work)) return true;
    // Only a done card that woke the parent counts: a re-declared done, or one covered by an older result, did not.
    const states = own.filter(row => statusState(row));
    return !!states.length && statusState(states.at(-1)!) === 'done' && states.some(row => statusState(row) === 'done'
      && Date.parse(row.ts) >= work && isWakingEvent(row, history) && !isAlreadyReported(row, history));
  }
  if (statusState(event) !== 'done' && !(event.kind === 'exit' && event.summary === CLEAN_EXIT)) return false;
  const at = Date.parse(event.ts);
  return results.some(ts => Math.abs(ts - at) <= CHILD_RESULT_WINDOW_MS);
}

/** True when the event can justify waking the parent. Headline/progress edits and removals never do. */
export function isWakingEvent(event: TreeEvent, history: readonly TreeEvent[]): boolean {
  switch (event.kind) {
    case 'exit': case 'pr': case 'idle': return true;
    case 'status': {
      const state = statusState(event);
      if (!state || !WAKING_STATES.has(state)) return false;
      const previous = history.filter(row => row.sessionId === event.sessionId && !!statusState(row) && row.seq < event.seq).at(-1);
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
  if (pr) bits.push(`(PR${prNumber(pr.url) ? ` ${prNumber(pr.url)}` : ''} ${prWords(pr.state)})`);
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
 * mailed once even across a bridge restart. Only waking changes the parent has
 * not heard about yet are delivered; the rest stay past the cursor and ride
 * along with the next update. A failed delivery is retried with backoff.
 */
export class ChildUpdateNotifier {
  private timers = new Map<string, { timer: unknown; due: number }>();
  private failures = new Map<string, number>();
  /** Positions whose save has not succeeded yet; newer than the stored ones. */
  private unsaved = new Map<string, ChildUpdateCursor>();
  /** Where a parent's first update starts, kept until a stored position is confirmed. */
  private baselines = new Map<string, ChildUpdateCursor>();
  private stopped = false;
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
      if (!this.baselines.has(rootId)) this.baselines.set(rootId, { cursor: event.seq - 1 });
      const stored = this.unsaved.get(rootId) ?? await this.deps.loadCursor(rootId);
      if (stored === null) await this.save(rootId, this.baselines.get(rootId)!);
      this.baselines.delete(rootId);
    }).then(() => this.arm(rootId, CHILD_UPDATE_BATCH_MS));
  }

  /** Re-checks stored positions after a restart, so a change caught in a lost timer is still delivered. */
  resume(parentIds: Iterable<string>): void {
    for (const id of parentIds) this.arm(id, CHILD_UPDATE_BATCH_MS);
  }

  stop(): void {
    this.stopped = true;
    for (const { timer } of this.timers.values()) this.cancel(timer);
    this.timers.clear();
  }

  /** Flushes within `ms`; an earlier pending flush wins. */
  private arm(parentId: string, ms: number): void {
    if (this.stopped) return;
    const due = this.deps.now() + ms;
    const pending = this.timers.get(parentId);
    if (pending && pending.due <= due) return;
    if (pending) this.cancel(pending.timer);
    const timer = this.schedule(() => { this.timers.delete(parentId); void this.flush(parentId); }, ms);
    this.timers.set(parentId, { timer, due });
  }

  private async save(parentId: string, position: ChildUpdateCursor): Promise<void> {
    this.unsaved.set(parentId, position);
    await this.deps.saveCursor(parentId, position);
    this.unsaved.delete(parentId);
  }

  /** Resolves once queued work for this parent has finished (tests, shutdown). */
  settled(parentId: string): Promise<void> {
    return this.chains.get(parentId) ?? Promise.resolve();
  }

  /** Delivers pending changes for one parent if any of them wakes. Exposed for tests. */
  flush(parentId: string): Promise<void> {
    return this.serial(parentId, async () => {
      try {
        const unsaved = this.unsaved.get(parentId);
        if (unsaved) await this.save(parentId, unsaved);
        await this.flushLocked(parentId);
        this.failures.delete(parentId);
      } catch (error) {
        const failures = this.failures.get(parentId) ?? 0;
        if (failures < CHILD_UPDATE_MAX_RETRIES) {
          this.failures.set(parentId, failures + 1);
          this.arm(parentId, CHILD_UPDATE_BATCH_MS * 2 ** failures);
        } else this.failures.delete(parentId); // The changes stay pending for the next event or restart.
        throw error;
      }
    });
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
    const position = await this.deps.loadCursor(parentId) ?? this.baselines.get(parentId);
    if (!position) return;
    const history = await this.readAll(parentId);
    const pending = history.filter(event => event.seq > position.cursor && event.sessionId !== parentId && REPORTED_KINDS.has(event.kind));
    if (!pending.length) return;
    const candidates = pending.filter(event => event.seq > (position.quiet ?? 0) && isWakingEvent(event, history));
    const now = this.deps.now();
    const remote = candidates.length ? await this.deps.remoteChildren?.(parentId).catch(() => []) ?? [] : [];
    const cards = new Map<string, Promise<SessionCard | null>>();
    const cardOf = (id: string): Promise<SessionCard | null> => {
      const card = cards.get(id) ?? this.deps.card(id).catch(() => null);
      cards.set(id, card);
      return card;
    };
    const waking: TreeEvent[] = [];
    for (const event of candidates) {
      const card = await cardOf(event.sessionId);
      const remoteChild = remote.find(child => child.id === event.sessionId);
      const questionOpen = (card?.derived.openAttention ?? 0) > 0 || !!remoteChild?.boardBlocked;
      if (questionOpen || !isAlreadyReported(event, history)) waking.push(event);
    }
    // A fresh done card alone waits briefly: the child's result mail usually follows and is the better wake.
    const graceLeft = (event: TreeEvent) => statusState(event) === 'done' ? Date.parse(event.ts) + CHILD_RESULT_GRACE_MS - now : 0;
    if (waking.every(event => graceLeft(event) > 0)) {
      const quiet = waking.length ? waking[0].seq - 1 : pending.at(-1)!.seq;
      if (quiet > Math.max(position.cursor, position.quiet ?? 0)) await this.save(parentId, { cursor: position.cursor, quiet });
      if (waking.length) this.arm(parentId, Math.min(...waking.map(graceLeft)));
      return;
    }
    const head = pending.at(-1)!.seq;

    const parent = await this.deps.loadSession(parentId);
    if (!parentCanReceive(parent, parentId) || (this.deps.parentAlive && !await this.deps.parentAlive(parent))) {
      // Same conditions as attention routing: no mail to stopped or shell parents.
      await this.save(parentId, { cursor: head });
      return;
    }

    const byChild = new Map<string, TreeEvent[]>();
    for (const event of pending) {
      const rows = byChild.get(event.sessionId) ?? [];
      byChild.delete(event.sessionId);
      byChild.set(event.sessionId, [...rows, event]);
    }
    const ids = [...byChild.keys()];
    // When the list is cut, keep the children that caused the wake, then the latest changes.
    const wakers = new Set(waking.map(event => event.sessionId));
    const listed = new Set([...ids.filter(id => wakers.has(id)), ...ids.filter(id => !wakers.has(id)).reverse()].slice(0, MAX_CHILDREN_LISTED));
    const parts = await Promise.all(ids.filter(id => listed.has(id)).map(async (id) => {
      const rows = byChild.get(id)!;
      const card = await cardOf(id);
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
    await this.save(parentId, { cursor: head });
  }
}
