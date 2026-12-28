import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { AttentionPrompt } from './attention-prompt-protocol.js';
import { AttentionStore, AttentionError, IDLE_NOTIFICATION_DELAY_MS, type AttentionNotificationOptions } from './attention-store.js';

const notice = (message = 'Approve this command?', extra: Record<string, unknown> = {}) => ({ notification_type: 'permission_prompt', message, ...extra });

test('explicit snapshots survive restart, prefer creation order and filter legacy and acknowledged requests', async t => {
  const f = await fixture(t);
  const a = (await f.store.record('s1', 'Notification', notice('A', { notification_type: 'agent_needs_input' })))!;
  const b = (await f.store.record('s1', 'Notification', notice('B', { notification_type: 'agent_needs_input' })))!;
  await f.store.record('s1', 'Notification', notice('A', { notification_type: 'agent_needs_input' }));
  await f.store.record('s1', 'Notification', notice('Legacy'));
  assert.equal((await new AttentionStore(f.resolve).explicitSnapshot('s1')).attention?.id, b.id);
  await f.store.mutate('s1', [b.id], 'ack');
  assert.equal((await f.store.explicitSnapshot('s1')).attention?.id, a.id);
  await f.store.record('s1', 'UserPromptSubmit', {});
  const snap = await new AttentionStore(f.resolve).explicitSnapshot('s1');
  assert.equal(snap.sequence, 3);
  assert.equal(snap.attention?.id, a.id, 'C1: a prompt must leave the explicit item open');
});

test('explicit dismissal atomically covers predecessors while preserving newer and legacy incidents', async t => {
  const f = await fixture(t);
  const a = (await f.store.record('s1', 'Notification', notice('A', { notification_type: 'agent_needs_input' })))!;
  const b = (await f.store.record('s1', 'Notification', notice('B', { notification_type: 'agent_needs_input' })))!;
  const legacy = (await f.store.record('s1', 'Notification', notice('Legacy')))!;
  const c = (await f.store.record('s1', 'Notification', notice('C', { notification_type: 'agent_needs_input' })))!;
  const before = await readFile(join(f.dir, 's1/attention.json'), 'utf8');
  await assert.rejects(f.store.resolveExplicitThrough('s1', 'unknown'), /Unknown explicit/);
  await assert.rejects(f.store.resolveExplicitThrough('s1', legacy.id), /Unknown explicit/);
  assert.equal(await readFile(join(f.dir, 's1/attention.json'), 'utf8'), before);
  assert.equal((await f.store.resolveExplicitThrough('s1', b.id)).attention?.id, c.id);
  const events = (await f.store.list('s1', { includeResolved: true })).events;
  for (const id of [a.id, b.id]) assert.equal(events.find(event => event.id === id)?.resolution, 'manual');
  for (const id of [legacy.id, c.id]) assert.equal(events.find(event => event.id === id)?.resolvedAt, undefined);
  await f.store.resolveExplicitThrough('s1', c.id);
  assert.equal((await new AttentionStore(f.resolve).explicitSnapshot('s1')).attention, null);
});
async function fixture(t: { after: (fn: () => Promise<void>) => void }, retention = 500) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-attention-unit-'));
  await mkdir(join(dir, 's1')); await mkdir(join(dir, 's2'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, resolve: (id: string) => join(dir, id), store: new AttentionStore((id) => join(dir, id), retention) };
}

/** Resolves once the item's waits have all finished their first read and registered, however long the reads take. */
async function waitersReady(store: AttentionStore, eventId: string, ...waits: Promise<unknown>[]): Promise<void> {
  const { pollers } = store as unknown as { pollers: Map<string, Set<unknown>> };
  let settled = false;
  for (const wait of waits) void wait.catch(() => undefined).then(() => { settled = true; });
  while ((pollers.get(eventId)?.size ?? 0) < waits.length) {
    assert.equal(settled, false, 'a wait ended before it registered');
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

test('durability, source/fingerprint dedup, recurrence and immutable creation cursor', async (t) => {
  const f = await fixture(t);
  const start = await f.store.list('s1');
  await f.store.record('s1', 'Notification', notice());
  await f.store.record('s1', 'Notification', notice());
  const first = await f.store.list('s1');
  assert.equal(first.events.length, 1); assert.equal(first.events[0].occurrences, 2);
  assert.equal(first.events[0].sequence, 1);
  const restarted = new AttentionStore(f.resolve);
  assert.deepEqual((await restarted.list('s1')).events, first.events);
  assert.equal((await stat(join(f.dir, 's1/attention.json'))).mode & 0o777, 0o600);
  await restarted.mutate('s1', [first.events[0].id], 'ack');
  assert.equal((await restarted.list('s1', { cursor: first.cursor })).events.length, 0);
  const acked = await restarted.list('s1');
  assert.ok(acked.events[0].acknowledgedAt);
  await restarted.mutate('s1', [first.events[0].id], 'resolve');
  await restarted.record('s1', 'Notification', notice());
  const later = await restarted.list('s1', { cursor: first.cursor });
  assert.equal(later.events.length, 1); assert.equal(later.events[0].sequence, 2);
  assert.notEqual(later.events[0].id, first.events[0].id);
  assert.equal((await restarted.list('s1', { cursor: start.cursor })).events.length, 1);
  await restarted.record('s1', 'Notification', notice('different', { notification_id: 'native-123' }));
  await new AttentionStore(f.resolve).record('s1', 'Notification', notice('retry changed text', { notification_id: 'native-123' }));
  const source = (await restarted.list('s1')).events.find((event) => event.message === 'different');
  assert.equal(source?.occurrences, 2);
  assert.ok(!(await readFile(join(f.dir, 's1/attention.json'), 'utf8')).includes('native-123'));
});

test('ack/resolve validate every ID atomically and retry without changing timestamps', async (t) => {
  const { store } = await fixture(t);
  await store.record('s1', 'Notification', notice());
  const event = (await store.list('s1')).events[0];
  await assert.rejects(store.mutate('s1', [event.id, 'unknown'], 'ack'), (e: unknown) => e instanceof AttentionError && e.code === 'unknown_attention');
  assert.equal((await store.list('s1')).events[0].acknowledgedAt, undefined);
  const [acked] = await store.mutate('s1', [event.id], 'ack');
  await delay(3);
  assert.equal((await store.mutate('s1', [event.id], 'ack'))[0].acknowledgedAt, acked.acknowledgedAt);
  const [resolved] = await store.mutate('s1', [event.id], 'resolve', 'API_KEY=hidden');
  await delay(3);
  assert.equal((await store.mutate('s1', [event.id], 'resolve'))[0].resolvedAt, resolved.resolvedAt);
  assert.equal((await store.list('s1')).events.length, 0);
  assert.equal((await store.list('s1', { includeResolved: true })).events[0].resolution, 'manual');
});

test('pagination never skips omitted events; pruning and ledger reset are visible', async (t) => {
  const { store, dir } = await fixture(t, 1);
  const start = await store.list('s1');
  for (let n = 0; n < 5; n++) await store.record('s1', 'Notification', notice(`question-${n}`));
  const first = await store.list('s1', { limit: 2 });
  assert.equal(first.hasMore, true); assert.deepEqual(first.events.map((event) => event.sequence), [1, 2]);
  const second = await store.list('s1', { cursor: first.cursor, limit: 2 });
  assert.deepEqual(second.events.map((event) => event.sequence), [3, 4]);
  const third = await store.list('s1', { cursor: second.cursor, limit: 2 });
  assert.deepEqual(third.events.map((event) => event.sequence), [5]);
  for (const event of [...first.events, second.events[0]]) await store.mutate('s1', [event.id], 'resolve');
  assert.equal((await store.list('s1', { cursor: start.cursor })).cursorReset, true);
  assert.equal((await store.list('s1')).openCount, 2);
  await assert.rejects(store.list('s2', { cursor: first.cursor }), /another session/);
  await assert.rejects(store.list('s1', { cursor: 'garbage' }), /malformed/);
  await unlink(join(dir, 's1/attention.json'));
  assert.equal((await store.list('s1', { cursor: third.cursor })).cursorReset, true);
});

test('wait wakes only on eligible creation, survives the read/listener race and cleans up cancellation', async (t) => {
  const f = await fixture(t); const time = clock();
  const store = new AttentionStore(f.resolve, 500, undefined, time.options);
  const initial = await store.list('s1');
  const waiting = store.wait('s1', { cursor: initial.cursor }, 1);
  await store.record('s1', 'Notification', notice());
  const page = await waiting;
  assert.equal(page.events.length, 1);
  // Freeze the wait deadline while exercising unrelated persisted operations.
  const realSetTimeout = setTimeout, realClearTimeout = clearTimeout;
  const controller = new AbortController(), positiveController = new AbortController();
  let completed = false;
  const next = store.wait('s1', { cursor: page.cursor }, 1, controller.signal).finally(() => { completed = true; });
  void next.catch(() => {});
  let positive: ReturnType<typeof store.wait> | undefined;
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const assertPending = async () => {
      // The session lock is a barrier for the wait's read and the completed mutation.
      await store.list('s1');
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(completed, false);
    };
    await assertPending();
    await store.record('s1', 'Notification', notice());
    await assertPending();
    await store.mutate('s1', [page.events[0].id], 'ack');
    await assertPending();
    await store.record('s1', 'PostToolUse', { tool_name: 'Read' });
    await assertPending();
    controller.abort();
    await assert.rejects(next, /cancelled/);
    assert.equal((await store.wait('s1', {}, 0)).events.length, 0, 'acknowledged requests are not fresh wait matches');
    positive = store.wait('s1', { cursor: page.cursor }, 1, positiveController.signal);
    void positive.catch(() => {});
    // Complete the wait's initial read before creating the eligible event.
    await store.list('s1');
    await new Promise<void>(resolve => setImmediate(resolve));
    await store.record('s1', 'Notification', notice('new distinct question'));
    // A real watchdog bounds a broken wake; it does not advance the mocked deadline.
    const timedOut = new Promise<never>((_, reject) => { guard = realSetTimeout(() => reject(new Error('eligible wait did not wake')), 10000); });
    const awakened = await Promise.race([positive, timedOut]);
    assert.equal(awakened.events[0]?.message, 'new distinct question');
    assert.equal((await store.wait('s1', { cursor: page.cursor }, 0)).events[0].message, 'new distinct question');
  } finally {
    controller.abort(); positiveController.abort();
    if (guard) realClearTimeout(guard);
    await Promise.allSettled([next, ...(positive ? [positive] : [])]);
  }
});

test('only explicit continuation resolves; storage failure cannot report durable success', async (t) => {
  const { store, resolve } = await fixture(t);
  await store.record('s1', 'Notification', notice());
  await store.record('s1', 'Notification', { notification_type: 'elicitation_dialog', message: 'which?' });
  await store.record('s1', 'PostToolUse', {}); await store.record('s1', 'Stop', {});
  assert.equal((await store.list('s1')).events.length, 2);
  await store.record('s1', 'Notification', { notification_type: 'elicitation_complete' });
  assert.equal((await store.list('s1')).events.length, 1);
  await store.record('s1', 'UserPromptSubmit', {});
  assert.equal((await store.list('s1')).events.length, 0);
  await assert.rejects(new AttentionStore(resolve).record('missing', 'Notification', notice()), (e: unknown) => e instanceof AttentionError && e.code === 'attention_storage_error');
});

test('injected prompt resolves nothing; human prompt leaves ask_user with a prompt; replied resolves one item', async (t) => {
  const { store } = await fixture(t);
  const first = (await store.record('s1', 'Notification', notice('A', { notification_type: 'agent_needs_input' })))!;
  const ask = (await store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'iq1', tool_input: { questions: [{ question: 'Pick', header: 'C', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] } }))!;
  assert.equal((await store.list('s1')).events.length, 2);
  await store.record('s1', 'UserPromptSubmit', {}, { promptOrigin: 'injected' });
  assert.equal((await store.list('s1')).events.length, 2, 'injected prompt must not resolve');
  await store.record('s1', 'UserPromptSubmit', {}, { promptOrigin: 'human' });
  const open = await store.list('s1');
  assert.equal(open.events.length, 2, 'human prompt must leave all explicit items open');
  assert.ok(open.events.some((e) => e.id === ask.id));
  assert.ok(open.events.some((e) => e.id === first.id));
  const all = await store.list('s1', { includeResolved: true });
  assert.equal(all.events.find((e) => e.id === first.id)?.resolution, undefined);
  // A new request for the replied path.
  const second = (await store.record('s1', 'Notification', notice('B', { notification_type: 'agent_needs_input' })))!;
  const third = (await store.record('s1', 'Notification', notice('C', { notification_type: 'agent_needs_input' })))!;
  const beforeSeq = (await store.explicitSnapshot('s1')).sequence;
  await store.resolveReplied('s1', second.id);
  assert.equal((await store.explicitSnapshot('s1')).sequence, beforeSeq + 1, 'replied must bump the ledger sequence');
  const after = await store.list('s1');
  assert.deepEqual(after.events.map((e) => e.id).sort(), [first.id, ask.id, third.id].sort());
  const afterAll = await store.list('s1', { includeResolved: true });
  assert.equal(afterAll.events.find((e) => e.id === second.id)?.resolution, 'replied');
});

test('record returns its own committed public event through concurrent requests and deduplication', async (t) => {
  const f = await fixture(t);
  const pushed: string[] = [];
  const store = new AttentionStore(f.resolve, 500, (_id, event) => { pushed.push(event.eventKey); });
  const [first, second, duplicate] = await Promise.all([
    store.record('s1', 'Notification', notice('First question')),
    store.record('s1', 'Notification', notice('Second question')),
    store.record('s1', 'Notification', notice('First question')),
  ]);
  assert.ok(first && second && duplicate);
  assert.equal(first.message, 'First question');
  assert.equal(second.message, 'Second question');
  assert.notEqual(first.id, second.id);
  assert.equal(duplicate.id, first.id);
  assert.equal(first.occurrences, 1, 'returned snapshots do not change under a later duplicate');
  assert.equal(duplicate.occurrences, 2);
  assert.deepEqual(pushed, [`question:${first.id}`, `question:${second.id}`]);
  assert.equal(Object.hasOwn(first, 'fingerprint'), false);
  assert.equal(Object.hasOwn(first, 'sourceId'), false);
  assert.deepEqual((await new AttentionStore(f.resolve).list('s1')).events.map((event) => event.id), [first.id, second.id]);
  await store.mutate('s1', [first.id], 'resolve');
  const recurrence = await store.record('s1', 'Notification', notice('First question'));
  assert.ok(recurrence);
  assert.notEqual(recurrence.id, first.id);
  assert.equal(pushed.length, 3);
  assert.equal(await store.record('s1', 'UnrelatedEvent', {}), undefined);
  assert.equal(await store.record('s1', 'PostToolUse', {}), undefined);
  await assert.rejects(store.record('missing', 'Notification', notice()), /could not be persisted/);
  assert.equal(pushed.length, 3, 'failed persistence cannot dispatch a question');
});


function clock() {
  let now = Date.parse('2026-10-18T12:00:00.000Z');
  let mono = now;
  const tasks = new Map<ReturnType<typeof setTimeout>, { at: number; fn: () => void }>();
  let onSchedule: (() => void) | undefined;
  const options = { now: () => now, monotonicNow: () => mono, schedule: (fn: () => void, ms: number) => {
    const token = { unref() {} } as ReturnType<typeof setTimeout>; tasks.set(token, { at: mono + ms, fn }); onSchedule?.(); onSchedule = undefined; return token;
  }, cancel: (token: ReturnType<typeof setTimeout>) => { tasks.delete(token); } };
  return { options, tasks, nextSchedule() { return new Promise<void>(resolve => { onSchedule = resolve; }); }, stepWall(ms: number) { now += ms; }, fireEarly() { const entry = tasks.entries().next().value; assert.ok(entry); tasks.delete(entry[0]); entry[1].fn(); }, advance(ms: number) { now += ms; mono += ms; for (const [token, task] of [...tasks]) if (task.at <= mono) { tasks.delete(token); task.fn(); } } };
}
async function notifications(t: Parameters<typeof fixture>[0], extra: AttentionNotificationOptions = {}) {
  const f = await fixture(t); const time = clock();
  const emitted: import('./push-notifier.js').PushNotice[] = [];
  const signals: import('./attention-store.js').SubagentIdleSignal[] = [];
  const options = { ...time.options, onSubagentIdle: async (signal: import('./attention-store.js').SubagentIdleSignal) => { signals.push(signal); }, ...extra };
  const store = new AttentionStore(f.resolve, 500, (_id, event) => { emitted.push(event); }, options);
  t.after(() => { store.stopNotifications(); });
  const advance = async (ms: number) => { time.advance(ms); await store.list('s1'); };
  return { ...f, time, options, store, emitted, signals, advance,
    ledger: async () => JSON.parse(await readFile(join(f.dir, 's1/attention.json'), 'utf8')) };
}
async function becomeIdle(store: AttentionStore) {
  await store.record('s1', 'UserPromptSubmit', {}); await store.record('s1', 'Stop', {});
}
test('idle delay is three minutes', () => { assert.equal(IDLE_NOTIFICATION_DELAY_MS, 180_000); });
test('FtownProgress heartbeats keep an omp session working and finished background jobs rearm idle', async (t) => {
  const f = await notifications(t);
  const jobs = (running: number) => ({ progress: { kind: 'jobs', running, jobs: running, subagents: 0 }, status_text: 'x' });
  await becomeIdle(f.store); await f.advance(IDLE_NOTIFICATION_DELAY_MS - 1);
  await f.store.record('s1', 'FtownProgress', jobs(1));
  assert.equal((await f.ledger()).idleCycle, undefined, 'running background job cancels the idle wake');
  assert.equal((await f.store.list('s1')).activity.state, 'tool_use');
  await f.advance(IDLE_NOTIFICATION_DELAY_MS * 2); assert.equal(f.signals.length, 0);
  await f.store.record('s1', 'FtownProgress', { progress: { kind: 'subagents', total: 2, running: 0, done: 2, failed: 0 } });
  assert.equal((await f.store.list('s1')).activity.state, 'tool_use', 'a finished task tool waits for PostToolUse');
  await f.store.record('s1', 'FtownProgress', jobs(0));
  assert.equal((await f.store.list('s1')).activity.state, 'idle');
  await f.advance(IDLE_NOTIFICATION_DELAY_MS); assert.equal(f.signals.length, 1, 'idle wake fires once jobs finish');
});
test('child idle waits three uninterrupted minutes, repeated Stop does not reset and a new cycle rearms', async (t) => {
  const f = await notifications(t);
  await f.store.record('s1', 'Stop', {}); await f.advance(IDLE_NOTIFICATION_DELAY_MS);
  assert.equal(f.signals.length, 0, 'unknown to idle does not arm');
  await becomeIdle(f.store); const original = (await f.ledger()).idleCycle;
  await f.advance(IDLE_NOTIFICATION_DELAY_MS - 1); assert.equal(f.signals.length, 0);
  await f.store.record('s1', 'Stop', {}); assert.deepEqual((await f.ledger()).idleCycle, original);
  await f.advance(1); assert.deepEqual(f.signals, [{ sessionId: 's1', cycleId: original.id, startedAt: original.startedAt, workStartedAt: original.startedAt }]);
  assert.equal((await f.ledger()).idleCycle.notifiedAt, new Date(f.time.options.now()).toISOString());
  await f.store.record('s1', 'Stop', {}); await f.advance(600_000);
  assert.equal(f.signals.length, 1); assert.equal(f.emitted.length, 0, 'no human idle notice');
  await becomeIdle(f.store); const next = (await f.ledger()).idleCycle; assert.notEqual(next.id, original.id);
  await f.advance(IDLE_NOTIFICATION_DELAY_MS - 1); assert.equal(f.signals.length, 1);
  await f.advance(1); assert.equal(f.signals[1].cycleId, next.id);
});
test('the idle signal says when the preceding work began, and omits it when the start was not seen', async (t) => {
  const f = await notifications(t); const at = () => new Date(f.time.options.now()).toISOString();
  const started = at(); await f.store.record('s1', 'UserPromptSubmit', {}); f.time.advance(60_000);
  await f.store.record('s1', 'PreToolUse', {}); await f.store.record('s1', 'Stop', {});
  await f.advance(IDLE_NOTIFICATION_DELAY_MS); assert.equal(f.signals.at(-1)?.workStartedAt, started);
  const resumed = at(); await f.store.record('s1', 'PreToolUse', {}); f.time.advance(60_000); await f.store.record('s1', 'Stop', {});
  await f.advance(IDLE_NOTIFICATION_DELAY_MS); assert.equal(f.signals.at(-1)?.workStartedAt, resumed);
  await f.store.record('s1', 'UserPromptSubmit', {}); f.time.advance(60_000);
  const midTurn = at(); await f.store.record('s1', 'UserPromptSubmit', {}); f.time.advance(60_000); await f.store.record('s1', 'Stop', {});
  await f.advance(IDLE_NOTIFICATION_DELAY_MS); assert.equal(f.signals.at(-1)?.workStartedAt, midTurn);
  await f.store.record('s1', 'UserPromptSubmit', {}); f.store.stopNotifications();
  const restarted = new AttentionStore(f.resolve, 500, undefined, f.options); t.after(() => { restarted.stopNotifications(); });
  await restarted.record('s1', 'PostToolUse', {}); await restarted.record('s1', 'Stop', {});
  f.time.advance(IDLE_NOTIFICATION_DELAY_MS); await restarted.list('s1');
  assert.equal(f.signals.length, 4); assert.equal(f.signals.at(-1)?.workStartedAt, undefined);
});
test('question pushes remain immediate and deduplicated while idle produces no push', async (t) => {
  const f = await notifications(t); await becomeIdle(f.store);
  await f.store.record('s1', 'Notification', notice('choose', { notification_id: 'q' }));
  await f.store.record('s1', 'Notification', notice('choose', { notification_id: 'q' }));
  const event = (await f.store.list('s1')).events[0];
  assert.equal(f.emitted.length, 1); assert.equal(f.emitted[0].eventKey, `question:${event.id}`);
  await f.advance(600_000); assert.equal(f.signals.length, 1); assert.equal(f.emitted.length, 1);
  const throwing = new AttentionStore(f.resolve, 500, () => { throw new Error('observer'); });
  t.after(() => throwing.stopNotifications()); await throwing.record('s1', 'Notification', notice('another'));
  assert.equal((await throwing.list('s1')).events.length, 2);
});
test('busy, session end, stop/removal and shutdown cancel without reviving deleted sessions', async (t) => {
  const f = await notifications(t);
  for (const event of ['PreToolUse', 'UserPromptSubmit', 'SessionEnd']) {
    await becomeIdle(f.store); await f.advance(IDLE_NOTIFICATION_DELAY_MS - 1); await f.store.record('s1', event, {}); await f.advance(1);
    assert.equal((await f.ledger()).idleCycle, undefined, event);
  }
  await becomeIdle(f.store); await f.store.cancelIdleNotification('s1'); await f.advance(IDLE_NOTIFICATION_DELAY_MS);
  assert.equal((await f.ledger()).idleCycle, undefined);
  await becomeIdle(f.store); f.store.stopNotifications(); await f.advance(IDLE_NOTIFICATION_DELAY_MS);
  assert.equal(f.signals.length, 0); assert.equal(f.time.tasks.size, 0);
  const deleted = await notifications(t); await becomeIdle(deleted.store); await rm(join(deleted.dir, 's1'), { recursive: true });
  await assert.rejects(deleted.store.cancelIdleNotification('s1'), /persisted/); await assert.rejects(stat(join(deleted.dir, 's1')), { code: 'ENOENT' });
});
test('restore migrates both marked and unmarked old human cycles and respects new marked cycles', async (t) => {
  for (const marked of [false, true]) {
    const f = await notifications(t); await becomeIdle(f.store); const saved = await f.ledger(); f.store.stopNotifications();
    saved.idleCycle.dueAt = new Date(Date.parse(saved.idleCycle.startedAt) + 600_000).toISOString();
    if (marked) saved.idleCycle.notifiedAt = saved.idleCycle.dueAt;
    await writeFile(join(f.dir, 's1/attention.json'), JSON.stringify(saved));
    f.time.advance(IDLE_NOTIFICATION_DELAY_MS - 1);
    const restored = new AttentionStore(f.resolve, 500, (_id, event) => f.emitted.push(event), f.options);
    t.after(() => restored.stopNotifications());
    await restored.restoreIdleNotifications(['s1']); const migrated = await f.ledger();
    assert.equal(Date.parse(migrated.idleCycle.dueAt) - Date.parse(migrated.idleCycle.startedAt), IDLE_NOTIFICATION_DELAY_MS);
    assert.equal(migrated.idleCycle.notifiedAt, undefined);
    f.time.advance(1); await restored.list('s1'); assert.equal(f.signals.length, 1);
    restored.stopNotifications();
    const again = new AttentionStore(f.resolve, 500, (_id, event) => f.emitted.push(event), f.options);
    t.after(() => again.stopNotifications()); await again.restoreIdleNotifications(['s1']); f.time.advance(600_000); await again.list('s1');
    assert.equal(f.signals.length, 1); assert.equal(f.emitted.length, 0);
    await again.record('s2', 'Stop', {}); await again.restoreIdleNotifications(['s2']); f.time.advance(IDLE_NOTIFICATION_DELAY_MS); await again.list('s2'); assert.equal(f.signals.length, 1);
  }
});
test('overdue restored cycles attempt once, while inactive and corrupt sessions are isolated', async (t) => {
  for (const active of [true, false]) {
    const f = await notifications(t); await becomeIdle(f.store); f.store.stopNotifications(); f.time.advance(200_000);
    const broken = join(f.dir, 's2/attention.json'); await writeFile(broken, '{"version":1,"idleCycle":{"id":"malformed"}}');
    const restored = new AttentionStore(f.resolve, 500, undefined, { ...f.options, isSessionActive: async () => active });
    t.after(() => restored.stopNotifications()); await restored.restoreIdleNotifications(['s2', 'missing', 's1']);
    f.time.advance(0); await restored.list('s1'); assert.equal(f.signals.length, active ? 1 : 0);
    assert.equal(!!(await f.ledger()).idleCycle, active); await assert.rejects(stat(join(f.dir, 'missing')), { code: 'ENOENT' });
  }
});
for (const { name, wallStep, expectedDelay } of [
  { name: 'future dueAt after backward step', wallStep: -600_000, expectedDelay: IDLE_NOTIFICATION_DELAY_MS },
  { name: 'past dueAt after forward step', wallStep: 600_000, expectedDelay: 0 },
  { name: 'normal remaining delay', wallStep: 0, expectedDelay: IDLE_NOTIFICATION_DELAY_MS - 30_000 },
]) {
  test(`restored idle cycle bounds remaining delay: ${name}`, async t => {
    const f = await notifications(t);
    await becomeIdle(f.store);
    f.store.stopNotifications();
    f.time.advance(30_000);
    f.time.stepWall(wallStep);
    const restored = new AttentionStore(f.resolve, 500, undefined, f.options);
    t.after(() => restored.stopNotifications());
    await restored.restoreIdleNotifications(['s1']);
    assert.equal(f.time.tasks.size, 1);
    const task = [...f.time.tasks.values()][0];
    assert.equal(task.at - f.time.options.monotonicNow(), expectedDelay);
    if (expectedDelay > 0) {
      f.time.advance(expectedDelay - 1); await restored.list('s1');
      assert.equal(f.signals.length, 0);
      f.time.advance(1);
    } else f.time.advance(0);
    await restored.list('s1');
    assert.equal(f.signals.length, 1);
    f.time.advance(IDLE_NOTIFICATION_DELAY_MS); await restored.list('s1');
    assert.equal(f.signals.length, 1, 'recovery attempts once');
  });
}

test('resuming activity fences a callback blocked on asynchronous target lookup', async (t) => {
  let release!: () => void; let entered!: () => void; let sent = 0;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  const f = await notifications(t, { onSubagentIdle: async (_signal, isCurrent) => { entered(); await new Promise<void>(resolve => { release = resolve; }); if (isCurrent()) sent++; } });
  await becomeIdle(f.store); f.time.advance(IDLE_NOTIFICATION_DELAY_MS); await checking;
  const resumed = f.store.record('s1', 'PreToolUse', {}); release(); await resumed;
  assert.equal(sent, 0); assert.equal((await f.ledger()).idleCycle, undefined);
});
test('uncertain callback failure is never retried after a durable attempt marker', async (t) => {
  let attempts = 0; const f = await notifications(t, { onSubagentIdle: async () => { attempts++; throw new Error('may have queued'); } });
  await becomeIdle(f.store); await f.advance(IDLE_NOTIFICATION_DELAY_MS); assert.equal(attempts, 1); assert.ok((await f.ledger()).idleCycle.notifiedAt);
  f.store.stopNotifications(); const restored = new AttentionStore(f.resolve, 500, undefined, f.options);
  t.after(() => restored.stopNotifications()); await restored.restoreIdleNotifications(['s1']); f.time.advance(600_000); await restored.list('s1'); assert.equal(attempts, 1);
});
test('concurrent idle/resume/idle preserves newest timer and explicit cancellation clears a queued arm', async (t) => {
  const f = await notifications(t); await f.store.record('s1', 'UserPromptSubmit', {});
  await Promise.all([f.store.record('s1', 'Stop', {}), f.store.record('s1', 'PreToolUse', {}), f.store.record('s1', 'Stop', {})]);
  const cycle = (await f.ledger()).idleCycle; assert.equal(f.time.tasks.size, 1);
  await f.advance(IDLE_NOTIFICATION_DELAY_MS); assert.equal(f.signals[0].cycleId, cycle.id);
  await f.store.record('s1', 'UserPromptSubmit', {}); await Promise.all([f.store.record('s1', 'Stop', {}), f.store.cancelIdleNotification('s1')]);
  assert.equal(f.time.tasks.size, 0); assert.equal((await f.ledger()).idleCycle, undefined);
});

const mailPrompt = (): AttentionPrompt => ({ channel: 'mail', questions: [{ question: 'Which branch?', options: [{ label: 'main' }, { label: 'dev', description: 'staging' }], multiSelect: false, allowText: true }] });
const hookPrompt = (): AttentionPrompt => ({ ...mailPrompt(), channel: 'hook' });
const askInput = { questions: [{ question: 'Pick one', header: 'Choice', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] };
const needsInput = (message: string) => notice(message, { notification_type: 'agent_needs_input' });

test('prompt is persisted, reloaded, part of the fingerprint and never taken from hook data', async t => {
  const f = await fixture(t);
  const a = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
  assert.deepEqual(a.prompt, mailPrompt());
  assert.deepEqual((await new AttentionStore(f.resolve).list('s1')).events[0].prompt, mailPrompt());
  const same = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
  assert.equal(same.id, a.id);
  const other = mailPrompt(); other.questions[0].question = 'Other?';
  const b = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: other }))!;
  assert.notEqual(b.id, a.id);
  const c = (await f.store.record('s1', 'Notification', { ...needsInput('Hooked'), prompt: mailPrompt(), attentionPrompt: mailPrompt() }))!;
  assert.equal(c.prompt, undefined);
});

test('recordDetailed reports created for a new item and deduped for a repeat, record stays unchanged', async t => {
  const f = await fixture(t);
  const ask = { tool_name: 'AskUserQuestion', tool_use_id: 'tuc', tool_input: askInput };
  const first = await f.store.recordDetailed('s1', 'PreToolUse', ask);
  assert.equal(first.created, true);
  assert.equal(first.item?.occurrences, 1);
  const again = await f.store.recordDetailed('s1', 'PreToolUse', ask);
  assert.equal(again.created, false);
  assert.equal(again.item?.id, first.item?.id);
  assert.equal(again.item?.occurrences, 2);
  const plain = await f.store.recordDetailed('s1', 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'tub', tool_input: { command: 'ls' } });
  assert.deepEqual(plain, { item: undefined, created: false });
  const viaRecord = await f.store.record('s1', 'PreToolUse', ask);
  assert.equal(viaRecord?.id, first.item?.id);
  assert.equal(viaRecord?.occurrences, 3);
});

test('recordDetailed reports created false when deduping onto a resolved ask', async t => {
  const f = await fixture(t);
  const ask = { tool_name: 'AskUserQuestion', tool_use_id: 'tur', tool_input: askInput };
  const first = await f.store.recordDetailed('s1', 'PreToolUse', ask);
  assert.equal(first.created, true);
  await f.store.record('s1', 'PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tur' });
  const again = await f.store.recordDetailed('s1', 'PreToolUse', ask);
  assert.equal(again.created, false);
  assert.equal(again.item?.id, first.item?.id);
});

test('AskUserQuestion PreToolUse stores a prompt, deduplicates by tool_use_id and fills a missing prompt', async t => {
  const f = await fixture(t);
  const first = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tu1', tool_input: askInput }))!;
  assert.equal(first.type, 'ask_user');
  assert.equal(first.prompt?.channel, 'hook');
  assert.deepEqual(first.prompt?.questions[0].options, [{ label: 'A' }, { label: 'B' }]);
  const again = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tu1', tool_input: askInput }))!;
  assert.equal(again.id, first.id); assert.equal(again.occurrences, 2);
  const noPrompt = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tu2', tool_input: { questions: [{ question: 'free?' }] } }))!;
  assert.equal(noPrompt.prompt, undefined);
  const filled = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tu2', tool_input: askInput }))!;
  assert.equal(filled.id, noPrompt.id); assert.ok(filled.prompt);
  const other = (await f.store.record('s1', 'PreToolUse', { tool_name: 'request_user_input', tool_use_id: 'tu3', tool_input: askInput }))!;
  assert.equal(other.prompt, undefined);
});

test('PostToolUse of an ask tool resolves the matching ask_user item as tool_complete', async t => {
  const f = await fixture(t);
  const a = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tu1', tool_input: askInput }))!;
  const b = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tu2', tool_input: askInput }))!;
  assert.ok(await f.store.record('s1', 'PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tu1' }) === undefined);
  const events = (await f.store.list('s1', { includeResolved: true })).events;
  assert.equal(events.find(e => e.id === a.id)?.resolution, 'tool_complete');
  assert.equal(events.find(e => e.id === b.id)?.resolvedAt, undefined);
  await f.store.record('s1', 'PostToolUse', { tool_name: 'Bash', tool_use_id: 'tu2' });
  assert.equal((await f.store.list('s1')).events.length, 1);
});

test('explicit snapshot and dismissal include ask_user items with a prompt only', async t => {
  const f = await fixture(t);
  const noPrompt = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'x', tool_input: {} }))!;
  assert.equal((await f.store.explicitSnapshot('s1')).attention, null);
  await assert.rejects(f.store.resolveExplicitThrough('s1', noPrompt.id), /Unknown explicit/);
  const older = (await f.store.record('s1', 'Notification', needsInput('Old')))!;
  const asked = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'y', tool_input: askInput }))!;
  assert.equal((await f.store.explicitSnapshot('s1')).attention?.id, asked.id);
  await f.store.resolveExplicitThrough('s1', asked.id);
  const events = (await f.store.list('s1', { includeResolved: true })).events;
  assert.equal(events.find(e => e.id === older.id)?.resolution, 'manual');
  assert.equal(events.find(e => e.id === asked.id)?.resolution, 'manual');
  assert.equal(events.find(e => e.id === noPrompt.id)?.resolvedAt, undefined);
});

test('answer resolves, persists and returns the snapshot; every error is coded', async t => {
  const f = await fixture(t);
  const item = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
  const legacy = (await f.store.record('s1', 'Notification', notice('Legacy')))!;
  const code = (e: unknown, status: number, c: string) => e instanceof AttentionError && e.status === status && e.code === c;
  await assert.rejects(f.store.answer('s1', 'nope', [{ selected: [0] }]), (e) => code(e, 404, 'attention_not_found'));
  await assert.rejects(f.store.answer('s1', legacy.id, [{ selected: [0] }]), (e) => code(e, 409, 'attention_not_answerable'));
  await assert.rejects(f.store.answer('s1', item.id, [{ selected: [5] }]), (e) => code(e, 400, 'invalid_answer'));
  await assert.rejects(f.store.answer('s1', item.id, 'x'), (e) => code(e, 400, 'invalid_answer'));
  const when = new Date('2026-10-20T10:00:00.000Z');
  const result = await f.store.answer('s1', item.id, [{ selected: [1], text: ' note ' }], when);
  assert.equal(result.waiterLive, false);
  assert.equal(result.item.resolution, 'answered');
  assert.equal(result.item.resolvedAt, when.toISOString());
  assert.deepEqual(result.item.answer, { answers: [{ selected: [1], text: 'note' }], answeredAt: when.toISOString() });
  assert.equal(result.snapshot.attention, null);
  const reloaded = (await new AttentionStore(f.resolve).list('s1', { includeResolved: true })).events.find(e => e.id === item.id);
  assert.deepEqual(reloaded?.answer, result.item.answer);
  await assert.rejects(f.store.answer('s1', item.id, [{ selected: [0] }]), (e) => code(e, 409, 'attention_already_resolved'));
});

test('an active native hook receives its answer', async t => {
  const f = await fixture(t);
  const item = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'h1', tool_input: askInput }))!;
  const poll = f.store.waitForItem('s1', item.id, 5000);
  let pollSettled = false;
  void poll.then(() => { pollSettled = true; }, () => { pollSettled = true; });
  while (!f.store.hasLiveWaiter(item.id)) {
    assert.equal(pollSettled, false, 'wait ended before the waiter became live');
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.equal(f.store.hasLiveWaiter(item.id), true);
  const result = await f.store.answer('s1', item.id, [{ selected: [1] }]);
  assert.equal(result.waiterLive, true);
  assert.equal((await poll).resolution, 'answered');
});

test('waitForItem: immediate cases, deadline, unknown id, and wakes on every resolution path', async t => {
  const f = await fixture(t);
  await assert.rejects(f.store.waitForItem('s1', 'nope', 0), (e) => e instanceof AttentionError && e.status === 404 && e.code === 'attention_not_found');
  const item = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
  assert.equal((await f.store.waitForItem('s1', item.id, 0)).resolvedAt, undefined);
  const started = performance.now();
  assert.equal((await f.store.waitForItem('s1', item.id, 60)).resolvedAt, undefined);
  assert.ok(performance.now() - started >= 50);

  await f.store.mutate('s1', [item.id], 'resolve');
  const wakes: Array<[string, (id: string) => Promise<unknown>]> = [
    ['manual', id => f.store.mutate('s1', [id], 'resolve')],
    ['user_prompt', () => f.store.record('s1', 'UserPromptSubmit', {})],
    ['session_end', () => f.store.record('s1', 'SessionEnd', {})],
    ['manual', id => f.store.resolveExplicitThrough('s1', id)],
    ['answered', id => f.store.answer('s1', id, [{ selected: [0] }])],
  ];
  for (const [i, [resolution, act]] of wakes.entries()) {
    // C1: a prompt wakes waiters only for non-explicit items.
    const fresh = resolution === 'user_prompt'
      ? (await f.store.record('s1', 'Notification', notice(`P${i}`)))!
      : (await f.store.record('s1', 'Notification', needsInput(`Q${i}`), { prompt: mailPrompt() }))!;
    const poll = f.store.waitForItem('s1', fresh.id, 5000);
    await waitersReady(f.store, fresh.id, poll);
    await act(fresh.id);
    assert.equal((await poll).resolution, resolution);
  }
  const elicit = (await f.store.record('s1', 'Notification', { notification_type: 'elicitation_dialog', message: 'E' }))!;
  const poll = f.store.waitForItem('s1', elicit.id, 5000);
  await waitersReady(f.store, elicit.id, poll);
  await f.store.record('s1', 'Notification', { notification_type: 'elicitation_complete' });
  assert.equal((await poll).resolution, 'elicitation_complete');
  const ask = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'w1', tool_input: askInput }))!;
  const poll2 = f.store.waitForItem('s1', ask.id, 5000);
  await waitersReady(f.store, ask.id, poll2);
  await f.store.record('s1', 'PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'w1' });
  assert.equal((await poll2).resolution, 'tool_complete');
});

test('waitForItem sees a resolution committed right after its first read', async t => {
  const f = await fixture(t);
  const item = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
  const internals = f.store as unknown as { readItem: (id: string, eventId: string) => Promise<unknown> };
  const original = internals.readItem.bind(f.store);
  let injected = false;
  internals.readItem = async (id, eventId) => {
    const read = await original(id, eventId);
    if (!injected) { injected = true; await f.store.mutate(id, [eventId], 'resolve'); }
    return read; // stale: still open, so the waiter must be woken by the injected resolution
  };
  const done = await f.store.waitForItem('s1', item.id, 5000);
  assert.equal(done.resolution, 'manual');
});

test('concurrent double answer: exactly one wins, the other is already_resolved', async t => {
  const f = await fixture(t);
  const item = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
  const results = await Promise.allSettled([
    f.store.answer('s1', item.id, [{ selected: [0] }]),
    f.store.answer('s1', item.id, [{ selected: [1] }]),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal((rejected.reason as AttentionError).code, 'attention_already_resolved');
});

test('waitForItem leaves no waiter or liveness behind after deadline, abort, 404 or resolution', async t => {
  const f = await fixture(t);
  const item = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
  const internals = f.store as unknown as { itemWaiters: Map<string, Set<unknown>>; pollers: Map<string, unknown> };
  await f.store.waitForItem('s1', item.id, 30);
  assert.equal(internals.itemWaiters.size, 0);
  assert.equal(f.store.hasLiveWaiter(item.id), false, 'a completed poll cannot receive a later answer');
  await assert.rejects(f.store.waitForItem('s1', 'ghost', 30), /Unknown attention/);
  assert.equal(internals.itemWaiters.size, 0);
  assert.equal(f.store.hasLiveWaiter('ghost'), false);
  assert.equal(internals.pollers.has('ghost'), false);
  const ac = new AbortController();
  const aborted = f.store.waitForItem('s1', item.id, 5000, ac.signal);
  await waitersReady(f.store, item.id, aborted); ac.abort();
  await assert.rejects(aborted, /cancelled/);
  assert.equal(internals.itemWaiters.size, 0);
  assert.equal(f.store.hasLiveWaiter(item.id), false);
  assert.equal((await f.store.waitForItem('s1', item.id, Number.NaN)).resolvedAt, undefined);
  assert.equal((await f.store.waitForItem('s1', item.id, -5)).resolvedAt, undefined);
});

test('both CLI and hook answers fall back to mail after a poll returns', async t => {
  const f = await fixture(t);
  const mail = (await f.store.record('s1', 'Notification', needsInput('M'), { prompt: mailPrompt() }))!;
  await f.store.waitForItem('s1', mail.id, 30);
  assert.equal(f.store.hasLiveWaiter(mail.id), false);
  assert.equal((await f.store.answer('s1', mail.id, [{ selected: [0] }])).waiterLive, false);
  const mail2 = (await f.store.record('s1', 'Notification', needsInput('M2'), { prompt: mailPrompt() }))!;
  const poll = f.store.waitForItem('s1', mail2.id, 5000);
  await waitersReady(f.store, mail2.id, poll);
  assert.equal((await f.store.answer('s1', mail2.id, [{ selected: [0] }])).waiterLive, true);
  await poll;
  const hook = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'lv', tool_input: askInput }))!;
  await f.store.waitForItem('s1', hook.id, 30);
  assert.equal((await f.store.answer('s1', hook.id, [{ selected: [0] }])).waiterLive, false);
});

test('a replayed AskUserQuestion hook does not reopen or duplicate a resolved ask_user item', async t => {
  const f = await fixture(t);
  const first = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'r1', tool_input: askInput }))!;
  await f.store.record('s1', 'PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'r1' });
  const pushed: string[] = [];
  const store = new AttentionStore(f.resolve, 500, (_s, n) => pushed.push(n.eventKey));
  const again = (await store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'r1', tool_input: askInput }))!;
  assert.equal(again.id, first.id); assert.equal(again.resolution, 'tool_complete'); assert.equal(again.occurrences, 2);
  assert.equal((await store.list('s1', { includeResolved: true })).events.length, 1);
  assert.equal(pushed.length, 0);
  // Other kinds still open a fresh item after resolution.
  const n1 = (await store.record('s1', 'Notification', notice('Same', { notification_id: 'n1' })))!;
  await store.mutate('s1', [n1.id], 'resolve');
  assert.notEqual((await store.record('s1', 'Notification', notice('Same', { notification_id: 'n1' })))!.id, n1.id);
});

test('dismissal and answers sweep only older plain requests, never older prompted ones', async t => {
  const f = await fixture(t);
  const plain = (await f.store.record('s1', 'Notification', needsInput('Plain')))!;
  const askedMail = (await f.store.record('s1', 'Notification', needsInput('Prompted'), { prompt: mailPrompt() }))!;
  const plain2 = (await f.store.record('s1', 'Notification', needsInput('Plain2')))!;
  const target = (await f.store.record('s1', 'Notification', needsInput('Target'), { prompt: mailPrompt() }))!;
  await f.store.resolveExplicitThrough('s1', target.id);
  let events = (await f.store.list('s1', { includeResolved: true })).events;
  for (const id of [plain.id, plain2.id, target.id]) assert.equal(events.find(e => e.id === id)?.resolution, 'manual');
  assert.equal(events.find(e => e.id === askedMail.id)?.resolvedAt, undefined);

  const g = await fixture(t);
  const p1 = (await g.store.record('s1', 'Notification', needsInput('Plain')))!;
  const older = (await g.store.record('s1', 'Notification', needsInput('Older'), { prompt: mailPrompt() }))!;
  const answered = (await g.store.record('s1', 'Notification', needsInput('Answered'), { prompt: mailPrompt() }))!;
  const result = await g.store.answer('s1', answered.id, [{ selected: [0] }]);
  events = (await g.store.list('s1', { includeResolved: true })).events;
  assert.equal(events.find(e => e.id === p1.id)?.resolution, 'manual');
  assert.equal(events.find(e => e.id === older.id)?.resolvedAt, undefined);
  assert.equal(result.snapshot.attention?.id, older.id);
});

const finishedNote = (message = 'All the files are in the shared folder.') => ({ ...needsInput(message), title: 'Work complete' });

test('an open question or request goes before a newer finished note', async t => {
  for (const prompt of [undefined, mailPrompt()]) {
    const f = await fixture(t);
    const open = (await f.store.record('s1', 'Notification', needsInput('Upload the key, then reply here.'), prompt ? { prompt } : {}))!;
    const done = (await f.store.record('s1', 'Notification', finishedNote()))!;
    const snapshot = await f.store.explicitSnapshot('s1');
    assert.equal(snapshot.attention?.id, open.id);
    assert.equal(snapshot.sequence, done.sequence);
  }
});

test('dismissing a finished note never closes an older open question or request', async t => {
  const f = await fixture(t);
  const plain = (await f.store.record('s1', 'Notification', needsInput('Upload the key, then reply here.')))!;
  const asked = (await f.store.record('s1', 'Notification', needsInput('Which one?'), { prompt: mailPrompt() }))!;
  const done = (await f.store.record('s1', 'Notification', finishedNote()))!;
  await f.store.resolveExplicitThrough('s1', done.id);
  const events = (await f.store.list('s1', { includeResolved: true })).events;
  assert.equal(events.find(e => e.id === done.id)?.resolution, 'manual');
  for (const id of [plain.id, asked.id]) assert.equal(events.find(e => e.id === id)?.resolvedAt, undefined);
});

test('a finished note is shown when nothing else is open', async t => {
  const f = await fixture(t);
  const done = (await f.store.record('s1', 'Notification', finishedNote()))!;
  assert.equal((await f.store.explicitSnapshot('s1')).attention?.id, done.id);
});

test('an escalated note and a note with options count as questions, whatever their text says', async t => {
  const f = await fixture(t);
  const escalated = (await f.store.record('s1', 'Notification', finishedNote('The first part is in the shared folder.')))!;
  await f.store.setRoute('s1', escalated.id, { escalatedAt: '2026-10-24T10:00:00.000Z' });
  const asked = (await f.store.record('s1', 'Notification', finishedNote('The second part is in the shared folder.'), { prompt: mailPrompt() }))!;
  const done = (await f.store.record('s1', 'Notification', finishedNote()))!;
  assert.equal((await f.store.explicitSnapshot('s1')).attention?.id, asked.id);
  await f.store.resolveExplicitThrough('s1', done.id);
  const events = (await f.store.list('s1', { includeResolved: true })).events;
  for (const id of [escalated.id, asked.id]) assert.equal(events.find(e => e.id === id)?.resolvedAt, undefined);
});

test('a text that was cut at the limit counts as a question, because its end is unknown', async t => {
  const f = await fixture(t);
  const cut = (await f.store.record('s1', 'Notification', finishedNote(`${'All the files are in the shared folder. '.repeat(60)}Which one should I publish?`)))!;
  assert.equal(cut.message.length, 2000);
  const done = (await f.store.record('s1', 'Notification', finishedNote()))!;
  assert.equal((await f.store.explicitSnapshot('s1')).attention?.id, cut.id);
  assert.equal((await f.store.resolveExplicitThrough('s1', done.id)).attention?.id, cut.id);
});

test('after a restart a dismissed note stays closed and the older question keeps its id', async t => {
  const f = await fixture(t);
  const asked = (await f.store.record('s1', 'Notification', needsInput('Which one?'), { prompt: mailPrompt() }))!;
  const done = (await f.store.record('s1', 'Notification', finishedNote()))!;
  await f.store.resolveExplicitThrough('s1', done.id);
  const snapshot = await new AttentionStore(f.resolve).explicitSnapshot('s1');
  assert.equal(snapshot.attention?.id, asked.id);
  assert.equal(snapshot.sequence, done.sequence);
});

test('dismissing a finished note also closes the finished notes before it', async t => {
  const f = await fixture(t);
  await f.store.record('s1', 'Notification', finishedNote('The first part is in the shared folder.'));
  const last = (await f.store.record('s1', 'Notification', finishedNote()))!;
  assert.equal((await f.store.resolveExplicitThrough('s1', last.id)).attention, null);
});

test('items resolved by the current operation survive pruning', async t => {
  const f = await fixture(t, 1);
  const a = (await f.store.record('s1', 'Notification', needsInput('A'), { prompt: mailPrompt() }))!;
  const b = (await f.store.record('s1', 'Notification', needsInput('B'), { prompt: mailPrompt() }))!;
  await f.store.answer('s1', b.id, [{ selected: [0] }]);
  const answeredFirst = await f.store.answer('s1', a.id, [{ selected: [0] }]);
  assert.equal(answeredFirst.item.id, a.id);
  const ids = (await f.store.list('s1', { includeResolved: true })).events.map(e => e.id);
  assert.ok(ids.includes(a.id));
  assert.equal((await f.store.waitForItem('s1', a.id, 0)).resolution, 'answered');
});

test('invalid prompts are rejected before touching disk; prompt strings are redacted', async t => {
  const f = await fixture(t);
  const before = await f.store.list('s1');
  const bad = mailPrompt(); bad.questions[0].options = [{ label: 'x' }, { label: 'X' }];
  await assert.rejects(f.store.record('s1', 'Notification', needsInput('Q'), { prompt: bad }), (e) => e instanceof AttentionError && e.code === 'invalid_prompt' && e.status === 400);
  const long = mailPrompt(); long.questions[0].question = 'q'.repeat(501);
  await assert.rejects(f.store.record('s1', 'Notification', needsInput('Q'), { prompt: long }), (e) => e instanceof AttentionError && e.code === 'invalid_prompt');
  const extra = { channel: 'mail', questions: [], oops: 1 } as unknown as AttentionPrompt;
  await assert.rejects(f.store.record('s1', 'Notification', needsInput('Q'), { prompt: extra }), (e) => e instanceof AttentionError && e.code === 'invalid_prompt');
  assert.equal((await new AttentionStore(f.resolve).list('s1')).events.length, before.events.length);

  const secret = mailPrompt();
  secret.questions[0].question = 'Use API_KEY=topsecret or Bearer abc.def.ghi?';
  secret.questions[0].options = [{ label: 'sk-ant-abcdefghijklmnop1', description: 'token ghp_abcdefghijklmnopqrstuvwx' }, { label: 'sk-ant-abcdefghijklmnop2' }];
  await assert.rejects(f.store.record('s1', 'Notification', needsInput('S'), { prompt: secret }), (e) => e instanceof AttentionError && e.code === 'invalid_prompt', 'labels collide after redaction');
  secret.questions[0].options[1] = { label: 'plain' };
  const ok = (await f.store.record('s1', 'Notification', needsInput('S'), { prompt: secret }))!;
  const raw = await readFile(join(f.dir, 's1/attention.json'), 'utf8');
  for (const leak of ['topsecret', 'abc.def.ghi', 'abcdefghijklmnop1', 'ghp_abcdefghijklmnopqrstuvwx']) assert.ok(!raw.includes(leak), leak);
  assert.ok(ok.prompt?.questions[0].question.includes('[redacted]'));

  const hook = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'sec', tool_input: { questions: [{ question: 'Pick?', options: [{ label: 'Bearer abc.def' }, { label: 'ok' }] }] } }))!;
  assert.equal(hook.prompt?.questions[0].options[0].label, 'Bearer [redacted]');
  const collide = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'sec2', tool_input: { questions: [{ question: 'Pick?', options: [{ label: 'sk-ant-abcdefghijklmnop1' }, { label: 'sk-ant-abcdefghijklmnop2' }] }] } }))!;
  assert.equal(collide.prompt, undefined);
});

test('dedup that adds a prompt refreshes the fingerprint; prompt key order does not matter', async t => {
  const f = await fixture(t);
  const a = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
  const reordered = JSON.parse(JSON.stringify(mailPrompt(), ['channel', 'questions', 'multiSelect', 'allowText', 'options', 'label', 'description', 'question', 'header'])) as AttentionPrompt;
  assert.equal((await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: reordered }))!.id, a.id);
  const noPrompt = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'fp', tool_input: {} }))!;
  const filled = (await f.store.record('s1', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'fp', tool_input: askInput }))!;
  assert.equal(filled.id, noPrompt.id);
  const raw = JSON.parse(await readFile(join(f.dir, 's1/attention.json'), 'utf8')) as { events: Array<{ id: string; fingerprint: string }> };
  const before = raw.events.find(e => e.id === noPrompt.id)!.fingerprint;
  assert.equal(before.length, 64);
});

test('waitForItem abort rejects as cancelled and clears liveness when no waits remain', async t => {
  const f = await fixture(t);
  const item = (await f.store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
  const one = new AbortController(); const two = new AbortController();
  const a = f.store.waitForItem('s1', item.id, 5000, one.signal);
  const b = f.store.waitForItem('s1', item.id, 5000, two.signal);
  await waitersReady(f.store, item.id, a, b);
  one.abort();
  await assert.rejects(a, (e) => e instanceof AttentionError && e.code === 'cancelled' && e.status === 499);
  assert.equal(f.store.hasLiveWaiter(item.id), true);
  two.abort();
  await assert.rejects(b, (e) => e instanceof AttentionError && e.code === 'cancelled');
  assert.equal(f.store.hasLiveWaiter(item.id), false);
  await assert.rejects(f.store.waitForItem('s1', item.id, 5000, AbortSignal.abort()), /cancelled/);
});

test('ledgers written before prompts existed still load', async t => {
  const f = await fixture(t);
  const old = { version: 1, epoch: '7b2f3c1e-8f1a-4d57-9a53-0a5b0f6a2c11', sequence: 1, prunedThrough: 0, activity: { state: 'unknown' },
    events: [{ id: 'e1', sequence: 1, type: 'agent_needs_input', title: 'T', message: 'M', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z', occurrences: 1, fingerprint: 'f', resolvedAt: '2026-01-02T00:00:00.000Z', resolution: 'user_prompt' }] };
  await writeFile(join(f.dir, 's1/attention.json'), JSON.stringify(old));
  const page = await f.store.list('s1', { includeResolved: true });
  assert.equal(page.events[0].id, 'e1'); assert.equal(page.events[0].prompt, undefined);
});

test('malformed prompts of any shape give invalid_prompt, never a TypeError', async t => {
  const f = await fixture(t);
  for (const prompt of [{}, null, 'x', 5, { channel: 'mail' }, { channel: 'mail', questions: [{ question: 'q' }] },
    { channel: 'mail', questions: [null] }, { channel: 'mail', questions: [{ question: 'q', options: 'a', multiSelect: false, allowText: true }] }]) {
    await assert.rejects(f.store.record('s1', 'Notification', needsInput('Q'), { prompt: prompt as never }),
      (e) => e instanceof AttentionError && e.code === 'invalid_prompt' && e.status === 400, JSON.stringify(prompt));
  }
});

test('setRoute merges and persists route fields on open items, cleans escalationNote, and returns undefined for missing/resolved', async t => {
  const f = await fixture(t);
  const a = (await f.store.record('s1', 'Notification', needsInput('Q1'), { prompt: mailPrompt() }))!;
  const b = (await f.store.record('s1', 'Notification', needsInput('Q2'), { prompt: mailPrompt() }))!;

  assert.equal(await f.store.setRoute('s1', 'unknown-id', { route: 'parent', routedTo: 'p1' }), undefined);

  const routed = await f.store.setRoute('s1', a.id, { route: 'parent', routedTo: 'p1' });
  assert.ok(routed);
  assert.equal(routed.route, 'parent');
  assert.equal(routed.routedTo, 'p1');

  // Repeat identical record() of an open item must not change its route fields
  const repeated = (await f.store.record('s1', 'Notification', needsInput('Q1'), { prompt: mailPrompt() }))!;
  assert.equal(repeated.id, a.id);
  assert.equal(repeated.occurrences, 2);
  assert.equal(repeated.route, 'parent');
  assert.equal(repeated.routedTo, 'p1');

  // Escalate merges onto existing fields, cleans control chars, and caps at ESCALATION_NOTE_MAX (500)
  const rawNote = `  needs\u0000\u0007 human\u001f decision ${'x'.repeat(600)}`;
  const escalatedAt = '2026-11-13T20:00:00.000Z';
  const escalated = await f.store.setRoute('s1', a.id, {
    route: 'human',
    escalatedAt,
    escalationNote: rawNote,
  });
  assert.ok(escalated);
  assert.equal(escalated.route, 'human');
  assert.equal(escalated.routedTo, 'p1'); // preserved from previous setRoute
  assert.equal(escalated.escalatedAt, escalatedAt);
  assert.ok(escalated.escalationNote);
  assert.equal(escalated.escalationNote.length, 500);
  assert.ok(escalated.escalationNote.startsWith('needs human decision x'));
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(escalated.escalationNote));

  // Survives reload via list() and explicitSnapshot()
  const reloaded = new AttentionStore(f.resolve);
  const page = await reloaded.list('s1');
  const fromList = page.events.find(e => e.id === a.id)!;
  assert.equal(fromList.route, 'human');
  assert.equal(fromList.routedTo, 'p1');
  assert.equal(fromList.escalatedAt, escalatedAt);
  assert.equal(fromList.escalationNote, escalated.escalationNote);

  // Resolved item -> setRoute returns undefined and does not modify
  await f.store.mutate('s1', [b.id], 'resolve');
  assert.equal(await f.store.setRoute('s1', b.id, { route: 'parent', routedTo: 'p1' }), undefined);
  const bAfter = (await f.store.list('s1', { includeResolved: true })).events.find(e => e.id === b.id)!;
  assert.equal(bAfter.route, undefined);
});

test('listRouted returns only open items with route === "parent" ordered by sequence', async t => {
  const f = await fixture(t);
  const a = (await f.store.record('s1', 'Notification', needsInput('Q1'), { prompt: mailPrompt() }))!;
  const b = (await f.store.record('s1', 'Notification', needsInput('Q2'), { prompt: mailPrompt() }))!;
  const c = (await f.store.record('s1', 'Notification', needsInput('Q3'), { prompt: mailPrompt() }))!;
  const d = (await f.store.record('s1', 'Notification', needsInput('Q4'), { prompt: mailPrompt() }))!;

  await f.store.setRoute('s1', a.id, { route: 'parent', routedTo: 'p1' });
  await f.store.setRoute('s1', b.id, { route: 'parent', routedTo: 'p1' });
  await f.store.setRoute('s1', c.id, { route: 'human' });
  // d has route undefined

  assert.deepEqual((await f.store.listRouted('s1')).map(e => e.id), [a.id, b.id]);

  // Escalating a flips route to 'human' -> no longer in listRouted
  await f.store.setRoute('s1', a.id, { route: 'human', escalatedAt: '2026-11-13T20:00:00.000Z' });
  assert.deepEqual((await f.store.listRouted('s1')).map(e => e.id), [b.id]);

  // Resolving b removes it from listRouted
  await f.store.mutate('s1', [b.id], 'resolve');
  assert.deepEqual(await f.store.listRouted('s1'), []);
  assert.equal(d.route, undefined);
});

test('answer stores answeredBy (defaults to human when omitted, persists session provenance when provided)', async t => {
  const f = await fixture(t);
  const qHuman = (await f.store.record('s1', 'Notification', needsInput('Q-human'), { prompt: mailPrompt() }))!;
  const qParent = (await f.store.record('s1', 'Notification', needsInput('Q-parent'), { prompt: mailPrompt() }))!;
  await f.store.setRoute('s1', qParent.id, { route: 'parent', routedTo: 'parent-1' });

  const resHuman = await f.store.answer('s1', qHuman.id, [{ selected: [0] }]);
  assert.deepEqual(resHuman.item.answeredBy, { kind: 'human' });

  const resParent = await f.store.answer(
    's1',
    qParent.id,
    [{ selected: [1] }],
    new Date('2026-11-13T20:05:00.000Z'),
    { kind: 'session', sessionId: 'parent-1', name: 'orchestrator' },
  );
  assert.deepEqual(resParent.item.answeredBy, { kind: 'session', sessionId: 'parent-1', name: 'orchestrator' });
  assert.equal(resParent.item.route, 'parent');
  assert.equal(resParent.item.routedTo, 'parent-1');

  // Verify persisted across store reload
  const reloaded = new AttentionStore(f.resolve);
  const events = (await reloaded.list('s1', { includeResolved: true })).events;
  assert.deepEqual(events.find(e => e.id === qHuman.id)?.answeredBy, { kind: 'human' });
  assert.deepEqual(events.find(e => e.id === qParent.id)?.answeredBy, {
    kind: 'session',
    sessionId: 'parent-1',
    name: 'orchestrator',
  });
});

test('public items expose only the allowlist; an extra stored field never leaves the store', async t => {
  const f = await fixture(t);
  const allowed = ['id', 'sequence', 'type', 'title', 'message', 'createdAt', 'lastSeenAt', 'occurrences', 'acknowledgedAt', 'resolvedAt', 'resolution', 'prompt', 'answer', 'route', 'routedTo', 'escalatedAt', 'escalationNote', 'answeredBy'];
  const created = (await f.store.record('s1', 'Notification', needsInput('Allowlist check'), { prompt: mailPrompt() }))!;
  for (const internal of ['fingerprint', 'sourceId', 'reason']) assert.equal(Object.hasOwn(created, internal), false, internal);
  assert.ok(Object.keys(created).every((key) => allowed.includes(key)), Object.keys(created).join(','));
  assert.deepEqual(created.prompt, mailPrompt());

  const routed = await f.store.setRoute('s1', created.id, { route: 'parent', routedTo: 'parent-1' });
  assert.equal(routed?.route, 'parent');
  assert.equal(routed?.routedTo, 'parent-1');

  const ledgerPath = join(f.dir, 's1/attention.json');
  const raw = JSON.parse(await readFile(ledgerPath, 'utf8')) as { events: Array<Record<string, unknown>> };
  raw.events[0].extraInternalField = 'should-not-leak';
  raw.events[0].debugPayload = { secret: 12345 };
  await writeFile(ledgerPath, JSON.stringify(raw));

  const reloaded = new AttentionStore(f.resolve);
  const page = await reloaded.list('s1');
  assert.equal(page.events.length, 1);
  const listed = page.events[0];
  assert.equal(listed.id, created.id);
  assert.equal(listed.route, 'parent');
  assert.deepEqual(listed.prompt, mailPrompt());
  for (const leaked of ['extraInternalField', 'debugPayload', 'fingerprint', 'sourceId', 'reason']) assert.equal(Object.hasOwn(listed, leaked), false, leaked);
  assert.ok(Object.keys(listed).every((key) => allowed.includes(key)), Object.keys(listed).join(','));
  assert.equal(JSON.stringify(listed).includes('should-not-leak'), false);
  assert.equal(JSON.stringify(page).includes('should-not-leak'), false);
  assert.equal(page.latest?.id, created.id);
  assert.equal(Object.hasOwn(page.latest!, 'extraInternalField'), false);

  const snapshot = await reloaded.explicitSnapshot('s1');
  assert.equal(snapshot.attention?.id, created.id);
  assert.equal(Object.hasOwn(snapshot.attention!, 'extraInternalField'), false);

  const viaWait = await reloaded.waitForItem('s1', created.id, 0);
  assert.equal(Object.hasOwn(viaWait, 'extraInternalField'), false);
  assert.ok(Object.keys(viaWait).every((key) => allowed.includes(key)));

  const answered = await reloaded.answer('s1', created.id, [{ selected: [0] }]);
  assert.equal(answered.item.resolution, 'answered');
  assert.deepEqual(answered.item.answeredBy, { kind: 'human' });
  assert.ok(Object.keys(answered.item).every((key) => allowed.includes(key)), Object.keys(answered.item).join(','));
  assert.equal(Object.hasOwn(answered.item, 'extraInternalField'), false);
});

test('idle deadlines survive wall steps, restore and early rechecks', async t => {
  for (const jump of [-600_000, 600_000]) {
    const f = await notifications(t);
    await becomeIdle(f.store); f.time.stepWall(jump);
    f.time.fireEarly(); await f.store.list('s1');
    await f.advance(IDLE_NOTIFICATION_DELAY_MS - 1); assert.equal(f.signals.length, 0);
    await f.advance(1); assert.equal(f.signals.length, 1);
    await becomeIdle(f.store); f.store.stopNotifications();
    const recovered = new AttentionStore(f.resolve, 500, undefined, f.options);
    t.after(() => recovered.stopNotifications());
    await recovered.restoreIdleNotifications(['s1']); f.time.stepWall(-jump);
    f.time.fireEarly();
    await recovered.list('s1'); await recovered.restoreIdleNotifications(['s1']);
    await f.advance(IDLE_NOTIFICATION_DELAY_MS - 1); assert.equal(f.signals.length, 1);
    await f.advance(1); await recovered.list('s1'); assert.equal(f.signals.length, 2);
  }
});

test('poll deadlines use elapsed time across wall steps', { timeout: 10_000 }, async t => {
  for (const jump of [-600_000, 600_000]) {
    const f = await fixture(t); const time = clock();
    const store = new AttentionStore(f.resolve, 500, undefined, time.options);
    const item = (await store.record('s1', 'Notification', needsInput('Q'), { prompt: mailPrompt() }))!;
    let scheduled = time.nextSchedule();
    let settled = false;
    const poll = store.waitForItem('s1', item.id, 1000).then(value => { settled = true; return value; });
    await scheduled; time.stepWall(jump); scheduled = time.nextSchedule(); time.fireEarly();
    assert.equal(await Promise.race([poll.then(() => 'settled'), scheduled.then(() => 'scheduled')]), 'scheduled');
    assert.equal(settled, false, 'wall step and early wake cannot end item poll');
    time.advance(999); await store.list('s1'); assert.equal(settled, false);
    assert.equal(store.hasLiveWaiter(item.id), true);
    scheduled = time.nextSchedule(); time.advance(1);
    assert.equal(await Promise.race([poll.then(() => 'settled'), scheduled.then(() => 'scheduled')]), 'settled');
    assert.equal(settled, true, 'item poll ends at elapsed deadline');
    assert.equal(store.hasLiveWaiter(item.id), false);
    const empty = await store.list('s1'); settled = false; scheduled = time.nextSchedule();
    const wait = store.wait('s1', { cursor: empty.cursor }, 1).then(value => { settled = true; return value; });
    await scheduled; time.stepWall(-jump); scheduled = time.nextSchedule(); time.fireEarly();
    assert.equal(await Promise.race([wait.then(() => 'settled'), scheduled.then(() => 'scheduled')]), 'scheduled');
    assert.equal(settled, false, 'wall step and early wake cannot end page wait');
    time.advance(999); await store.list('s1'); assert.equal(settled, false);
    scheduled = time.nextSchedule(); time.advance(1);
    assert.equal(await Promise.race([wait.then(() => 'settled'), scheduled.then(() => 'scheduled')]), 'settled');
    assert.equal(settled, true, 'page wait ends at elapsed deadline');
    assert.equal((await wait).events.length, 0);
  }
});

/** The hooks of Claude Code 2.1.358 as recorded; a permission question names no tool call, and a refused call reports nothing. */
const call = (event: 'PreToolUse' | 'PostToolUse', id: string, extra = {}) => [event, { tool_name: 'Bash', tool_use_id: id, ...extra }] as const;
const stop = (background_tasks?: unknown) => ['Stop', { stop_hook_active: false, ...(background_tasks === undefined ? {} : { background_tasks }) }] as const;
const asks = ['Notification', { message: 'Claude needs your permission', notification_type: 'permission_prompt' }] as const;
type Hook = readonly [string, Record<string, unknown>];
const openAfter = async (store: AttentionStore, ...hooks: Hook[]) => {
  for (const [event, data] of hooks) await store.record('s1', event, data);
  return (await store.list('s1')).events.length;
};

test('a permission question that was refused or lapsed closes with the end of the turn', async t => {
  const f = await fixture(t);
  assert.equal(await openAfter(f.store, call('PreToolUse', 'refused'), asks, call('PreToolUse', 'next'), call('PostToolUse', 'next')), 1,
    'another call that goes on proves nothing');
  await f.store.record('s1', 'UserPromptSubmit', {}, { promptOrigin: 'injected' });
  assert.equal(await openAfter(f.store, stop()), 1, 'a version that does not list its tasks proves nothing');
  assert.equal(await openAfter(f.store, stop([{ id: 'a', type: 'subagent', status: 'running' }])), 1, 'a background agent may be the one that asks');
  assert.equal(await openAfter(f.store, stop([{ id: 'a', type: 'something new' }])), 1);
  assert.equal(await openAfter(f.store, stop([null])), 1);
  assert.equal(await openAfter(f.store, stop([])), 0);
  assert.equal((await f.store.list('s1', { includeResolved: true })).events[0].resolution, 'tool_complete');
});

test('commands that go on in the background keep no permission question open', async t => {
  const f = await fixture(t);
  const shell = { id: 'b', type: 'shell', status: 'running', command: 'gh run watch' }, monitor = { id: 'm', type: 'monitor', status: 'running' };
  const agent = { id: 'a', type: 'subagent', status: 'running' };
  assert.equal(await openAfter(f.store, call('PreToolUse', 'refused'), asks, stop([shell, agent])), 1, 'the agent beside it may be the one that asks');
  assert.equal(await openAfter(f.store, stop([shell, monitor])), 0);
  // The refused call is forgotten too, so the next question closes with its own call.
  assert.equal(await openAfter(f.store, call('PreToolUse', 'next'), asks, call('PostToolUse', 'next')), 0);
});

test('a command that goes on in the background can still ask for the network', async t => {
  const f = await fixture(t);
  const shell = { id: 'b', type: 'shell', status: 'running', command: 'npm install' };
  const network = ['Notification', { message: 'A sandboxed command needs network access', notification_type: 'permission_prompt' }] as const;
  assert.equal(await openAfter(f.store, call('PreToolUse', 'refused'), asks, network), 2);
  assert.deepEqual(await f.store.recordDetailed('s1', ...stop([shell])), { item: undefined, created: false, questionsSettled: false });
  assert.deepEqual((await f.store.list('s1')).events.map(event => event.message), ['A sandboxed command needs network access']);
  assert.equal(await openAfter(f.store, call('PreToolUse', 'next'), call('PostToolUse', 'next'), stop([{ ...shell, type: 'monitor' }])), 1);
  assert.equal(await openAfter(f.store, stop([])), 0);
});

test('a note about finished work is open but does not wait for an answer', async t => {
  const f = await fixture(t);
  const counts = async () => { const { openCount, waitingCount } = await f.store.list('s1'); return [openCount, waitingCount]; };
  const note = (title: string, message: string) => f.store.record('s1', 'Notification', { notification_type: 'agent_needs_input', title, message });
  await note('Work complete', 'The tests pass and the branch is pushed.');
  assert.deepEqual(await counts(), [1, 0]);
  await note('Work complete', 'The tests pass. Should I merge the branch?');
  assert.deepEqual(await counts(), [2, 1], 'a request under the same title waits');
  await f.store.record('s1', ...asks);
  assert.deepEqual(await counts(), [3, 2]);
});

test('the end of a turn closes permission questions only', async t => {
  const f = await fixture(t);
  await f.store.record('s1', 'Notification', notice('Choose', { notification_type: 'agent_needs_input' }));
  await f.store.record('s1', 'Notification', notice('Fill in', { notification_type: 'elicitation_dialog' }));
  assert.equal(await openAfter(f.store, asks, stop([])), 2);
});

test('a permission question closes once every call that went on when it came has finished', async t => {
  const f = await fixture(t);
  assert.equal(await openAfter(f.store, call('PreToolUse', 'a'), call('PreToolUse', 'b'), asks, call('PreToolUse', 'later'),
    call('PostToolUse', 'later'), call('PostToolUse', 'a')), 1, 'b may still wait for the answer');
  assert.equal(await openAfter(f.store, call('PostToolUse', 'b')), 0);
  // The question of a background agent comes after the end of the turn that started it.
  assert.equal(await openAfter(f.store, call('PreToolUse', 'sub', { agent_id: 'x' }), stop([{ id: 'x', type: 'subagent', status: 'running' }]), asks), 1);
  assert.equal(await openAfter(f.store, call('PostToolUse', 'sub', { agent_id: 'x' })), 0);
  // A repeated question is one item, which then waits for the calls of both.
  assert.equal(await openAfter(f.store, call('PreToolUse', 'c'), asks, call('PreToolUse', 'd'), asks, call('PostToolUse', 'c')), 1);
  assert.equal(await openAfter(f.store, call('PostToolUse', 'd')), 0);
});

test('a bridge that starts in the middle of a turn closes no question before the turn ends', async t => {
  const f = await fixture(t);
  await openAfter(f.store, call('PreToolUse', 'before the start'));
  const store = new AttentionStore(f.resolve);
  assert.equal(await openAfter(store, call('PreToolUse', 'other'), asks, call('PostToolUse', 'other')), 1);
  assert.equal(await openAfter(store, stop([])), 0);
  assert.equal(await openAfter(store, call('PreToolUse', 'e'), asks, call('PostToolUse', 'e')), 0);
});

test('a late end of the turn before does not make the bridge forget calls of the new turn', async t => {
  const f = await fixture(t);
  const inTurn = (hook: Hook, prompt_id: string) => [hook[0], { ...hook[1], prompt_id }] as const;
  assert.equal(await openAfter(f.store, inTurn(call('PreToolUse', 'refused'), 'one'), inTurn(call('PreToolUse', 'waits'), 'two'), inTurn(stop([]), 'one'),
    inTurn(call('PreToolUse', 'other'), 'two'), asks, inTurn(stop([]), 'one'), inTurn(call('PostToolUse', 'other'), 'two')), 1);
  assert.equal(await openAfter(f.store, inTurn(call('PostToolUse', 'waits'), 'two')), 0, 'the refused call of the turn before no longer counts');
  assert.equal(await openAfter(f.store, inTurn(call('PreToolUse', 'refused too'), 'two'), inTurn(call('PreToolUse', 'asks'), 'three'), asks,
    inTurn(stop([]), 'two'), inTurn(call('PostToolUse', 'asks'), 'three')), 0, 'also for a question that came before the late end');
});

test('a call that reports its end before its start does not go on', async t => {
  const f = await fixture(t);
  assert.equal(await openAfter(f.store, call('PostToolUse', 'quick'), call('PreToolUse', 'quick'), call('PreToolUse', 'a'), asks, call('PostToolUse', 'a')), 0);
});

test('with too many calls to follow only the end of the turn closes a question', async t => {
  const f = await fixture(t);
  const store = new AttentionStore(f.resolve, 500, undefined, { maxOpenCalls: 2 });
  assert.equal(await openAfter(store, call('PreToolUse', 'a'), call('PreToolUse', 'b'), call('PreToolUse', 'waits'), call('PostToolUse', 'a'), asks,
    call('PostToolUse', 'b')), 1);
  assert.equal(await openAfter(store, stop([])), 0);
  assert.equal(await openAfter(store, call('PreToolUse', 'c'), asks, call('PostToolUse', 'c')), 0);
});
