import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../types.js';
import { createCoordination } from './wiring.js';
import type { RemoteBoardChild, SessionCard, TreeEvent, TreeEventKind } from './contract.js';
import {
  CHILD_RESULT_GRACE_MS, CHILD_RESULT_WINDOW_MS, CHILD_UPDATE_BATCH_MS, CHILD_UPDATE_MAX_RETRIES,
  ChildUpdateNotifier, idleWorkRef, isWakingEvent, type ChildUpdateCursor,
} from './child-updates.js';

const T0 = Date.parse('2026-12-14T10:00:00.000Z');

function session(id: string, overrides: Partial<Session> = {}): Session {
  return { id, name: id, command: 'claude', status: 'running', bridgeId: 'b1',
    createdAt: '2026-12-14T09:00:00.000Z', updatedAt: '2026-12-14T09:00:00.000Z', ...overrides };
}

interface Shared { log: TreeEvent[]; cursors: Map<string, ChildUpdateCursor>; sent: Array<{ to: string; body: Record<string, unknown> }> }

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
  const fail = { send: 0, sendThrows: 0, load: 0, save: 0 };
  let attempts = 0;
  const remote: RemoteBoardChild[] = [];
  const take = (key: keyof typeof fail) => fail[key] > 0 && fail[key]-- > 0;
  const notifier = new ChildUpdateNotifier({
    events: { read: async (_root, o) => {
      const events = log.filter(e => e.seq > (o?.since ?? 0)).slice(0, o?.limit ?? 100);
      return { events, cursor: events.at(-1)?.seq ?? o?.since ?? 0 };
    } },
    loadSession: async (id) => sessions.get(id) ?? null,
    card: async (id) => cards.get(id) ?? null,
    parentAlive: () => alive,
    remoteChildren: async () => remote,
    send: async (parent, body) => {
      attempts++;
      if (take('sendThrows')) throw new Error('disk full');
      if (take('send')) return { ok: false, error: 'Mail store not ready' };
      sent.push({ to: parent.id, body }); return { ok: true };
    },
    loadCursor: async (id) => { if (take('load')) throw new Error('EMFILE'); return cursors.get(id) ?? null; },
    saveCursor: async (id, position) => { if (take('save')) throw new Error('ENOSPC'); cursors.set(id, position); },
    now: () => now,
    schedule: (fn, ms) => { const t = { fn, at: now + ms, done: false }; timers.push(t); return t; },
    cancel: (t) => { (t as { done: boolean }).done = true; },
  });
  async function emit(sessionId: string, kind: TreeEventKind, summary: string, ref?: string): Promise<void> {
    const event: TreeEvent = { ...(ref ? { ref } : {}), sessionId, sessionName: sessionId, kind, summary, seq: log.length + 1, ts: new Date(now).toISOString() };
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
  /** An idle event for work that began `workedMs` ago, stamped by a child clock that is `skewMs` ahead. */
  const idle = (id: string, workedMs: number, skewMs = 0) =>
    emit(id, 'idle', `${id} idle for 3m`, idleWorkRef(new Date(now + skewMs - workedMs).toISOString(), now + skewMs));
  return { idle, fail, remote, attempts: () => attempts, emit, advance, card, sent, sessions, cursors, notifier, setAlive: (v: boolean) => { alive = v; },
    pendingTimers: () => timers.filter(t => !t.done).length };
}

describe('ChildUpdateNotifier', () => {
  it('says that the checks were cancelled, not the pull request', async () => {
    const h = harness();
    h.card('api', { state: 'waiting_review', headline: 'ready', pr: { url: 'https://github.com/o/r/pull/5', state: 'cancelled', stale: false, checkedAt: null } });
    await h.emit('api', 'pr', 'PR checks cancelled: https://github.com/o/r/pull/5');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent[0].body.body, '[ftown] children: api: waiting_review (PR #5 checks cancelled) "ready"');
  });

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
    await h.advance(CHILD_RESULT_GRACE_MS);
    await h.emit('api', 'status', 'done: v2');
    await h.advance(CHILD_RESULT_GRACE_MS);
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
    await h.advance(CHILD_RESULT_GRACE_MS);
    await h.notifier.flush('mgr');
    assert.equal(shared.sent.length, 1);
    assert.equal(shared.sent[0].body.idempotencyKey, 'child-updates:mgr:1');
    // Restart: a new notifier on the same log and cursor store.
    const restarted = harness(shared);
    restarted.card('api', { state: 'done', headline: 'ok' });
    await restarted.notifier.flush('mgr');
    assert.equal(shared.sent.length, 1);
    await restarted.emit('api', 'status', 'done: ok, notes');
    await restarted.advance(CHILD_RESULT_GRACE_MS);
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
    for (const kind of ['pr', 'exit', 'idle'] as const) assert.equal(isWakingEvent(ev(9, kind, 's'), history), true);
    for (const kind of ['removed', 'attention', 'result', 'mail', 'plan'] as const) assert.equal(isWakingEvent(ev(9, kind, 's'), history), false);
  });
});

describe('child update wake rules', () => {
  const MIN = 60_000;
  const body = (h: ReturnType<typeof harness>) => String(h.sent.at(-1)?.body.body);

  it('removed never wakes and rides along with the next waking update', async () => {
    const h = harness();
    await h.emit('api', 'removed', 'removed');
    await h.advance(10 * MIN);
    assert.equal(h.sent.length, 0);
    assert.deepEqual(h.cursors.get('mgr'), { cursor: 0, quiet: 1 });
    await h.emit('ui', 'status', 'blocked: need key');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
    assert.match(body(h), /api: removed · ui: /);
    assert.deepEqual(h.cursors.get('mgr'), { cursor: 2 });
  });

  it('idle does not wake when a result was mailed or the card became done during that work', async () => {
    const h = harness();
    await h.emit('api', 'result', 'all done');
    await h.advance(4 * MIN);
    await h.idle('api', 10 * MIN);
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 0);
    await h.emit('ui', 'status', 'done: shipped');
    await h.advance(CHILD_RESULT_GRACE_MS);
    assert.equal(h.sent.length, 1);
    await h.advance(3 * MIN);
    await h.idle('ui', 10 * MIN);
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
  });

  it('a child that resumed work and went idle without reporting wakes, after a result or a done card', async () => {
    const h = harness();
    await h.emit('api', 'result', 'first task');
    await h.emit('ui', 'status', 'done: first task');
    await h.advance(CHILD_RESULT_GRACE_MS);
    assert.equal(h.sent.length, 1);
    await h.advance(5 * MIN);
    await h.idle('api', 4 * MIN);
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 2);
    await h.idle('ui', 4 * MIN);
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 3);
  });

  it('a done card that never woke the parent does not silence the idle wake', async () => {
    const h = harness();
    await h.emit('api', 'result', 'first task');
    await h.advance(MIN); // Resumed 45s in, finished a second task quickly and only set its card.
    await h.emit('api', 'status', 'done: second task');
    await h.advance(CHILD_RESULT_GRACE_MS);
    assert.equal(h.sent.length, 0);
    await h.advance(3 * MIN);
    await h.idle('api', 3 * MIN + 45_000);
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
    // Still done from before; only the headline changes for the third task.
    await h.advance(10 * MIN);
    await h.emit('api', 'status', 'done: third task');
    await h.advance(3 * MIN);
    await h.idle('api', 4 * MIN);
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 2);
  });

  it('idle wakes when it is unknown when the work began, or another child sent the result', async () => {
    const h = harness();
    await h.emit('api', 'result', 'mine');
    for (const ref of [undefined, 'garbage', '2026-12-14T10:00:00.000Z', '2026-12-14T11:00:00.000Z/2026-12-14T10:00:00.000Z']) {
      const before = h.sent.length;
      await h.emit('api', 'idle', 'api idle for 3m', ref);
      await h.advance(CHILD_UPDATE_BATCH_MS);
      assert.equal(h.sent.length, before + 1, String(ref));
    }
    await h.idle('ui', 10 * MIN);
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 5);
  });

  it('idle with an open question wakes even after a result', async () => {
    const h = harness();
    h.card('api', { state: 'working', openAttention: 1 });
    await h.emit('api', 'result', 'done, one question');
    await h.idle('api', 10 * MIN);
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.match(body(h), /question waiting/);
  });

  it('a result just before or just after a done card or clean exit leaves only the result wake', async () => {
    const before = harness();
    await before.emit('api', 'result', 'r');
    await before.advance(CHILD_RESULT_WINDOW_MS - CHILD_UPDATE_BATCH_MS);
    await before.emit('api', 'status', 'done: ok');
    await before.emit('api', 'exit', 'exited: completed');
    await before.advance(10 * MIN);
    assert.equal(before.sent.length, 0);

    const after = harness();
    await after.emit('api', 'status', 'done: ok');
    await after.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(after.sent.length, 0, 'held for the result');
    await after.advance(10_000);
    await after.emit('api', 'result', 'r');
    await after.advance(10 * MIN);
    assert.equal(after.sent.length, 0);
    assert.equal(after.pendingTimers(), 0);
    // Not lost: it is part of the next update.
    after.card('api', { state: 'done', headline: 'ok' });
    await after.emit('ui', 'exit', 'exited: error');
    await after.advance(CHILD_UPDATE_BATCH_MS);
    assert.match(body(after), /api: done "ok" · ui: exited/);
  });

  it('done without a close result wakes after the grace period; a clean exit wakes at once', async () => {
    const h = harness();
    await h.emit('api', 'result', 'old');
    await h.advance(CHILD_RESULT_WINDOW_MS + 1);
    await h.emit('api', 'status', 'done: ok');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    await h.advance(CHILD_RESULT_GRACE_MS - CHILD_UPDATE_BATCH_MS - 1);
    assert.equal(h.sent.length, 0);
    await h.advance(1);
    assert.equal(h.sent.length, 1);
    await h.emit('ui', 'exit', 'exited: completed');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 2);
  });

  it('an urgent change does not wait for a held done card', async () => {
    const h = harness();
    await h.emit('api', 'status', 'done: ok');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    await h.emit('ui', 'status', 'failed: boom');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
    assert.match(body(h), /api: .* · ui: /);
    await h.advance(CHILD_RESULT_GRACE_MS);
    assert.equal(h.sent.length, 1);
  });

  it('a result never suppresses blocked, failed, an error exit or a PR change', async () => {
    for (const [kind, summary] of [['status', 'blocked: key'], ['status', 'failed: boom'], ['exit', 'exited: error'],
      ['pr', 'PR failed: https://github.com/o/r/pull/1'], ['pr', 'PR merged: https://github.com/o/r/pull/1']] as const) {
      const h = harness();
      await h.emit('api', 'result', 'r');
      await h.emit('api', kind, summary);
      await h.advance(CHILD_UPDATE_BATCH_MS);
      assert.equal(h.sent.length, 1, summary);
    }
  });

  it('a suppressed change stays quiet when later edits arrive, also after a restart', async () => {
    const shared: Shared = { log: [], cursors: new Map(), sent: [] };
    const h = harness(shared);
    h.card('api', { state: 'working' });
    await h.emit('api', 'result', 'r');
    await h.idle('api', 10 * MIN);
    await h.advance(CHILD_UPDATE_BATCH_MS);
    const restarted = harness(shared);
    restarted.card('api', { state: 'working', openAttention: 1 });
    await restarted.emit('api', 'attention', 'question');
    await restarted.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(shared.sent.length, 0);
    assert.deepEqual(shared.cursors.get('mgr'), { cursor: 1, quiet: 3 });
  });

  it('a remote child is judged on work duration, so clock skew does not matter', async () => {
    for (const skew of [-60 * MIN, 60 * MIN]) {
      const h = harness();
      h.remote.push({ id: 'far', bridgeId: 'b2', parentSessionId: 'mgr', name: 'far', status: 'running', createdAt: '' });
      await h.emit('far', 'result', 'r');
      await h.advance(4 * MIN);
      await h.idle('far', 10 * MIN, skew);
      await h.advance(CHILD_UPDATE_BATCH_MS);
      assert.equal(h.sent.length, 0, 'reported');
      await h.advance(10 * MIN);
      await h.idle('far', 5 * MIN, skew);
      await h.advance(CHILD_UPDATE_BATCH_MS);
      assert.equal(h.sent.length, 1, 'resumed without reporting');
      await h.emit('far', 'result', 'r2');
      h.remote[0].boardBlocked = true;
      await h.idle('far', 5 * MIN, skew);
      await h.advance(CHILD_UPDATE_BATCH_MS);
      assert.equal(h.sent.length, 2, 'open question');
    }
  });

  it('retries a failed send with backoff and delivers the change once', async () => {
    const h = harness();
    h.fail.send = 1; h.fail.sendThrows = 1;
    await h.emit('api', 'status', 'failed: boom');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.deepEqual([h.attempts(), h.sent.length, h.cursors.get('mgr')], [1, 0, { cursor: 0 }]);
    await h.advance(5_000);
    assert.deepEqual([h.attempts(), h.sent.length], [2, 0]);
    await h.advance(9_999);
    assert.equal(h.attempts(), 2);
    await h.advance(1);
    assert.deepEqual([h.attempts(), h.sent.length, h.cursors.get('mgr')], [3, 1, { cursor: 1 }]);
    await h.advance(10 * MIN);
    assert.equal(h.attempts(), 3);
  });

  it('stops retrying after the limit but keeps the change for the next event or restart', async () => {
    const shared: Shared = { log: [], cursors: new Map(), sent: [] };
    const h = harness(shared);
    h.fail.send = Infinity;
    await h.emit('api', 'status', 'failed: boom');
    for (let i = 0; i < 20; i++) await h.advance(10 * MIN);
    assert.equal(h.attempts(), CHILD_UPDATE_MAX_RETRIES + 1);
    assert.equal(h.pendingTimers(), 0);
    const restarted = harness(shared);
    restarted.notifier.resume(['mgr', 'api']);
    await restarted.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(shared.sent.length, 1);
    assert.match(String(shared.sent[0].body.body), /api: /);
    restarted.notifier.resume(['mgr']);
    await restarted.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(shared.sent.length, 1);
  });

  it('does not mail twice when only saving the position fails, and keeps the first event when loading fails', async () => {
    const h = harness();
    await h.emit('api', 'status', 'failed: boom');
    h.fail.save = 2;
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1);
    await h.emit('ui', 'status', 'failed: too');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(h.sent.length, 1, 'position is saved before anything else is sent');
    await h.advance(10_000);
    assert.equal(h.sent.length, 2);
    assert.doesNotMatch(body(h), /api/);

    const fresh = harness();
    fresh.fail.load = 1;
    await fresh.emit('api', 'status', 'failed: boom');
    await fresh.advance(CHILD_UPDATE_BATCH_MS);
    assert.equal(fresh.sent.length, 1);
  });

  it('lists the waking child even when many quiet changes are pending', async () => {
    const h = harness();
    await h.emit('api', 'status', 'failed: boom');
    for (let i = 0; i < 16; i++) await h.emit(`gone${i}`, 'removed', 'removed');
    await h.advance(CHILD_UPDATE_BATCH_MS);
    assert.match(body(h), /children: api: .*gone15: removed · \+5 more$/);
  });
});

describe('createCoordination child updates', () => {
  it('mails a waking child change from the real event log and persists the cursor across a restart', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'child-updates-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const sessions = new Map<string, Session>([['mgr', session('mgr')], ['api', session('api', { parentSessionId: 'mgr' })]]);
    const sent: Array<Record<string, unknown>> = [];
    let now = T0;
    const make = () => {
      const timers: Array<() => void> = [];
      const coord = createCoordination({
        store: { loadSession: async (id) => sessions.get(id) ?? null, saveSession: async (s) => { sessions.set(s.id, s); },
          listSessions: async () => [...sessions.values()], sessionDir: (id) => join(dir, id) },
        attention: { list: async () => ({ activity: { state: 'thinking' }, openCount: 0 }) },
        prStatus: async () => null, mail: { unreadCount: async () => 0 }, publishSession: () => {}, now: () => now,
        mailParent: async (_parent, body) => { sent.push(body); return { ok: true }; },
        schedule: (fn) => { timers.push(fn); return fn; }, cancel: () => {},
      });
      return { coord, timers };
    };
    const first = make();
    await first.coord.cards.set('api', { state: 'done', headline: 'shipped' });
    await first.coord.childUpdates!.settled('mgr');
    assert.equal(first.timers.length, 1);
    now += CHILD_RESULT_GRACE_MS;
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
