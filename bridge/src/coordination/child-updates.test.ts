import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../types.js';
import { createCoordination } from './wiring.js';
import type { SessionCard, TreeEvent, TreeEventKind } from './contract.js';
import { CHILD_UPDATE_BATCH_MS, ChildUpdateNotifier, isWakingEvent } from './child-updates.js';

const T0 = Date.parse('2026-12-14T10:00:00.000Z');

function session(id: string, overrides: Partial<Session> = {}): Session {
  return { id, name: id, command: 'claude', status: 'running', bridgeId: 'b1',
    createdAt: '2026-12-14T09:00:00.000Z', updatedAt: '2026-12-14T09:00:00.000Z', ...overrides };
}

interface Shared { log: TreeEvent[]; cursors: Map<string, number>; sent: Array<{ to: string; body: Record<string, unknown> }> }

function harness(shared: Shared = { log: [], cursors: new Map(), sent: [] }) {
  let now = T0;
  const { log, cursors, sent } = shared;
  const sessions = new Map<string, Session>([
    ['mgr', session('mgr')],
    ['api', session('api', { parentSessionId: 'mgr' })],
    ['ui', session('ui', { parentSessionId: 'mgr' })],
  ]);
  const cards = new Map<string, SessionCard>();
  const timers: Array<{ fn: () => void; at: number; done: boolean }> = [];
  let alive = true;
  const notifier = new ChildUpdateNotifier({
    events: { read: async (_root, o) => {
      const events = log.filter(e => e.seq > (o?.since ?? 0)).slice(0, o?.limit ?? 100);
      return { events, cursor: events.at(-1)?.seq ?? o?.since ?? 0 };
    } },
    loadSession: async (id) => sessions.get(id) ?? null,
    card: async (id) => cards.get(id) ?? null,
    parentAlive: () => alive,
    send: async (parent, body) => { sent.push({ to: parent.id, body }); return { ok: true }; },
    loadCursor: async (id) => cursors.get(id) ?? null,
    saveCursor: async (id, seq) => { cursors.set(id, seq); },
    now: () => now,
    schedule: (fn, ms) => { const t = { fn, at: now + ms, done: false }; timers.push(t); return t; },
    cancel: (t) => { (t as { done: boolean }).done = true; },
  });
  async function emit(sessionId: string, kind: TreeEventKind, summary: string): Promise<void> {
    const event: TreeEvent = { sessionId, sessionName: sessionId, kind, summary, seq: log.length + 1, ts: new Date(now).toISOString() };
    log.push(event);
    await notifier.observe('mgr', event);
  }
  async function advance(ms: number): Promise<void> {
    now += ms;
    for (const t of timers) if (!t.done && t.at <= now) { t.done = true; t.fn(); }
    await notifier.settled('mgr');
  }
  function card(id: string, patch: Partial<SessionCard['derived']> & { state?: string; headline?: string }): void {
    const { state, headline, ...derived } = patch;
    cards.set(id, { sessionId: id, name: id, stale: false,
      declared: state ? { state, headline: headline ?? '', updatedAt: new Date(now).toISOString() } as SessionCard['declared'] : null,
      derived: { status: 'running', activity: 'thinking', openAttention: 0, unreadMail: 0, previews: [], ...derived } });
  }
  return { emit, advance, card, sent, sessions, cursors, notifier, setAlive: (v: boolean) => { alive = v; },
    pendingTimers: () => timers.filter(t => !t.done).length };
}

describe('ChildUpdateNotifier', () => {
  it('coalesces changes within the batch window into one mail, one part per changed child', async () => {
    const h = harness();
    h.card('api', { state: 'done', headline: 'shipped', pr: { url: 'https://github.com/o/r/pull/12', state: 'merged', stale: false, checkedAt: null } });
    h.card('ui', { state: 'working', headline: 'tests green', activity: 'idle', idleSince: new Date(T0 - 180_000).toISOString() });
    await h.emit('api', 'status', 'done: shipped');
    await h.emit('api', 'pr', 'PR merged: https://github.com/o/r/pull/12');
    await h.emit('ui', 'idle', 'ui idle for 3m');
    assert.equal(h.pendingTimers(), 1);
    await h.advance(CHILD_UPDATE_BATCH_MS - 1);
    assert.equal(h.sent.length, 0);
    await h.advance(1);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].to, 'mgr');
    assert.equal(h.sent[0].body.type, 'message');
    assert.equal(h.sent[0].body.body, '[ftown] children: api: done (PR #12 merged) "shipped" · ui: working, idle 3m "tests green"');
  });

  it('does not wake on headline/progress-only edits; they ride along with the next waking update', async () => {
    const h = harness();
    h.card('api', { state: 'working', headline: 'step 2' });
    await h.emit('api', 'status', 'working: step 1');
    await h.emit('api', 'status', 'working: step 2');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 0);
    h.card('ui', { status: 'completed' });
    await h.emit('ui', 'exit', 'exited: completed');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].body.body, '[ftown] children: api: working "step 2" · ui: exited');
  });

  it('a card edited while it stays done does not wake again', async () => {
    const h = harness();
    h.card('api', { state: 'done', headline: 'v2' });
    await h.emit('api', 'status', 'done: v1');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    await h.emit('api', 'status', 'done: v2');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
  });

  it('never mails a stopped, shell, or dead parent, and does not replay those changes later', async () => {
    const h = harness();
    h.card('api', { state: 'failed', headline: 'boom' });
    h.sessions.set('mgr', session('mgr', { status: 'completed' }));
    await h.emit('api', 'status', 'failed: boom');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    h.sessions.set('mgr', session('mgr', { shellType: 'shell' }));
    await h.emit('api', 'exit', 'exited: error');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    h.sessions.set('mgr', session('mgr'));
    h.setAlive(false);
    await h.emit('api', 'status', 'blocked: x');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 0);
    h.setAlive(true);
    await h.emit('ui', 'idle', 'ui idle for 3m');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
    assert.match(String(h.sent[0].body.body), /^\[ftown\] children: ui: [^·]+$/);
  });

  it('dedupes: a change is mailed once, also after a restart that reuses the stored cursor', async () => {
    const shared: Shared = { log: [], cursors: new Map(), sent: [] };
    const h = harness(shared);
    h.card('api', { state: 'done', headline: 'ok' });
    await h.emit('api', 'status', 'done: ok');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    await h.notifier.flush('mgr');
    assert.equal(shared.sent.length, 1);
    assert.equal(shared.sent[0].body.idempotencyKey, 'child-updates:mgr:1');
    // Restart: a new notifier on the same log and cursor store.
    const restarted = harness(shared);
    restarted.card('api', { state: 'done', headline: 'ok' });
    await restarted.notifier.flush('mgr');
    assert.equal(shared.sent.length, 1);
    await restarted.emit('api', 'status', 'done: ok, notes');
    await restarted.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(shared.sent.length, 1);
  });

  it('an idle period wakes once; the next idle event (after activity resumed) wakes again', async () => {
    const h = harness();
    h.card('ui', { activity: 'idle', idleSince: new Date(T0).toISOString() });
    await h.emit('ui', 'idle', 'ui idle for 3m');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
    await h.emit('ui', 'attention', 'question');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
    await h.emit('ui', 'idle', 'ui idle for 3m');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 2);
    assert.match(String(h.sent[1].body.body), /ui: idle 1m$/);
  });

  it('classifies waking events', () => {
    const ev = (seq: number, kind: TreeEventKind, summary: string): TreeEvent =>
      ({ seq, ts: '', sessionId: 'a', sessionName: 'a', kind, summary });
    const history = [ev(1, 'status', 'working: x'), ev(2, 'status', 'blocked: y'), ev(3, 'status', 'blocked: z')];
    assert.equal(isWakingEvent(history[0], history), false);
    assert.equal(isWakingEvent(history[1], history), true);
    assert.equal(isWakingEvent(history[2], history), false);
    for (const kind of ['pr', 'exit', 'removed', 'idle'] as const) assert.equal(isWakingEvent(ev(9, kind, 's'), history), true);
    for (const kind of ['attention', 'result', 'mail', 'plan'] as const) assert.equal(isWakingEvent(ev(9, kind, 's'), history), false);
  });
});

describe('createCoordination child updates', () => {
  it('mails a waking child change from the real event log and persists the cursor across a restart', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'child-updates-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const sessions = new Map<string, Session>([['mgr', session('mgr')], ['api', session('api', { parentSessionId: 'mgr' })]]);
    const sent: Array<Record<string, unknown>> = [];
    const make = () => {
      const timers: Array<() => void> = [];
      const coord = createCoordination({
        store: { loadSession: async (id) => sessions.get(id) ?? null, saveSession: async (s) => { sessions.set(s.id, s); },
          listSessions: async () => [...sessions.values()], sessionDir: (id) => join(dir, id) },
        attention: { list: async () => ({ activity: { state: 'thinking' }, openCount: 0 }) },
        prStatus: async () => null, mail: { unreadCount: async () => 0 }, publishSession: () => {}, now: () => T0,
        mailParent: async (_parent, body) => { sent.push(body); return { ok: true }; },
        schedule: (fn) => { timers.push(fn); return fn; }, cancel: () => {},
      });
      return { coord, timers };
    };
    const first = make();
    await first.coord.cards.set('api', { state: 'done', headline: 'shipped' });
    await first.coord.childUpdates!.settled('mgr');
    assert.equal(first.timers.length, 1);
    for (const fn of first.timers.splice(0)) fn();
    await first.coord.childUpdates!.settled('mgr');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body, '[ftown] children: api: done "shipped"');
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'mgr', 'child-updates.json'), 'utf8')), { cursor: 1 });
    const second = make();
    await second.coord.childUpdates!.flush('mgr');
    assert.equal(sent.length, 1);
  });
});
