import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as plainTest, type TestContext } from 'node:test';
import { AttentionStore } from './attention-store.js';
import type { ProcessRunner } from './claude-runner.js';
import { SessionFailureMonitor } from './session-block.js';
import { SessionController } from './session-controller.js';
import { SessionResurrection } from './session-resurrection.js';
import { SessionStore } from './session-store.js';
import { TerminalPump } from './terminal-pump.js';
import type { Session } from './types.js';

/** The time only ends a test that waits for ever, such as one for a lock that it holds itself. */
const test = (name: string, run: (t: TestContext) => Promise<void>) => plainTest(name, { timeout: 60_000 }, run);
const LIMIT = "You've hit your usage limit.\r\n";

/** Everything is real, also the session's lock and the terminal log, but for the program itself. */
async function bench(t: TestContext, extra: Partial<Session> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-rerun-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const kind of ['error', 'log'] as const) t.mock.method(console, kind, () => {});
  const pushed: string[] = [], mail: { key?: string; body: string }[] = [];
  let now = Date.parse('2026-01-01T12:00:00.000Z'), closeFails = false, startFails = false, mailFails = false, step = 60_000;
  let program: (() => void) | undefined;
  const store = new SessionStore(dir);
  const base = { command: 'zsh', bridgeId: 'b', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', shellType: 'shell', workingDir: dir } as const;
  await store.saveSession({ ...base, id: 'p', name: 'p', status: 'running' });
  await store.saveSession({ ...base, id: 's', name: 's', status: 'running', ...extra });
  const questions = new AttentionStore(id => store.sessionDir(id), 500, (_id, notice) => { pushed.push(notice.title); });
  t.after(() => questions.stopNotifications());
  const runner = Object.assign(new EventEmitter(), {
    getPreferredRuntime: () => 'direct' as const, stop: () => false, isRunning: () => false, reattach: () => false,
    run: (id: string) => {
      if (startFails) throw new Error('no terminal left');
      runner.emit('starting', id);
      if (program) setImmediate(program);
    },
  });
  let monitor!: SessionFailureMonitor;
  const newPump = () => {
    const pump = new TerminalPump({
      store, terminalManager: { write: () => {}, end: () => {}, has: () => true }, publishTerminalData: () => {}, publishSessionUpdate: async () => {},
      publishHookEvent: async () => {}, unregisterSession: () => {}, flushIntervalMs: 3_600_000,
      onOutput: (id, data) => monitor.observe(id, data), onLifecycle: (id, event) => monitor.settle(id, event),
    });
    pump.attach(runner as unknown as Pick<ProcessRunner, 'on'>);
    return pump;
  };
  const newMonitor = () => new SessionFailureMonitor({
    loadSession: id => store.loadSession(id), saveSession: next => store.saveSession(next), publishSession: async () => {},
    withSessionWrite: (id, task) => pump.withSessionWrite(id, task), loadTerminalTail: (id, chars) => store.loadTerminalTail(id, chars),
    now: () => new Date(now), debounceMs: 3_600_000,
    acceptMail: async (_parent, body) => { if (mailFails) return { ok: false, error: 'down' }; if (!mail.some(one => one.key === body.idempotencyKey)) mail.push({ key: body.idempotencyKey, body: body.body }); return { ok: true }; },
    recordAttention: async (id, input) => !!await questions.record(id, 'Notification',
      { notification_type: 'agent_needs_input', title: input.title, message: input.message, notification_id: input.notificationId }, { blockNotice: true }),
    closeBlockNotices: async id => { if (closeFails) throw new Error('disk full'); await questions.closeBlockNotices(id); },
  });
  const pump = newPump();
  t.after(() => pump.flush('s'));
  monitor = newMonitor();
  const factory = { store, runner, centrifugo: { publishSessionUpdate: async () => {} }, userId: 'u', bridgeId: 'b', hookPort: 1, hookToken: 't', wireTerminalInput: () => {} } as never;
  const controller = new SessionController({ store, runner, publishSessionUpdate: async () => {}, removeSession: async () => null, sessionFactory: factory,
    withSessionWrite: (id, task) => pump.withSessionWrite(id, task), onRerun: id => monitor.newRun(id) });
  const quietNow = async () => { do { await new Promise(resolve => setImmediate(resolve)); pump.flush('s'); } while (!pump.isIdle() && !t.signal.aborted); };
  const says = (text: string) => runner.emit('data', 's', text);
  const crash = async (text = '') => { now += step; if (text) says(text); runner.emit('error', 's', new Error('Process exited with code 1')); await quietNow(); };
  return {
    pushed, mail, monitor: () => monitor, controller, says, crash, questions, quietNow,
    session: async () => (await store.loadSession('s'))!,
    change: async (patch: Partial<Session>) => store.saveSession({ ...(await store.loadSession('s'))!, ...patch }),
    open: async () => (await questions.list('s', { actionableOnly: true })).events,
    asks: (title: string) => questions.record('s', 'Notification', { notification_type: 'agent_needs_input', title, message: title }),
    rerun: async (then?: () => void) => { now += step; program = then; const result = await controller.retry('s'); await quietNow(); return result.ok; },
    crashesAtOnce: (text: string) => () => { if (text) says(text); runner.emit('error', 's', new Error('Process exited with code 1')); },
    failClosing: (on: boolean) => { closeFails = on; }, failStart: (on: boolean) => { startFails = on; }, failMail: (on: boolean) => { mailFails = on; },
    /** No time goes by between what follows. */
    hurry: () => { step = 0; },
    /** ftown itself starts anew: what was only in memory is gone, and stored sessions that ran come back. */
    restart: async () => {
      monitor = newMonitor();
      await new SessionResurrection({ tmux: { available: () => false, list: () => [], kill: async () => true }, store, runner: runner as never, bridgeId: 'b', sessionFactoryDeps: factory, publishSessionUpdate: async () => {}, wireTerminalInput: () => {},
        withSessionWrite: (id, task) => pump.withSessionWrite(id, task), onSessionDead: async one => { await monitor.settle(one.id, { kind: 'error', message: one.errorReason }); } }).resurrectSessions();
      await quietNow();
    },
  };
}
const titles = (items: { title: string }[]) => items.map(item => item.title).sort();

test('a new run settles the notice of the crash before it, and no other question', async t => {
  const b = await bench(t);
  await b.asks('Which colour?');
  await b.crash();
  assert.deepEqual(titles(await b.open()), ['Session blocked', 'Which colour?']);
  assert.equal(await b.rerun(() => { void b.asks('From the new run'); }), true);
  assert.deepEqual(titles(await b.open()), ['From the new run', 'Which colour?']);
});

test('a question with the title of the notice is still a question', async t => {
  const b = await bench(t);
  await b.asks('Session blocked'); await b.rerun();
  await b.change({ status: 'error' }); await b.rerun();
  assert.deepEqual(titles(await b.open()), ['Session blocked']);
});

test('a new run that crashes at once asks anew, with its own words', async t => {
  const b = await bench(t);
  await b.crash('the first\r\n');
  const [first] = await b.open();
  await b.rerun(b.crashesAtOnce('zsh: command not found: foo\r\n'));
  const [second, ...more] = await b.open();
  assert.equal(more.length, 0);
  assert.notEqual(second.id, first.id);
  assert.match(second.message, /command not found/);
  assert.deepEqual(b.pushed, ['Session blocked', 'Session blocked']);
});

test('the old words count for no new run: neither kept ones nor those of the terminal log', async t => {
  const b = await bench(t, { shellType: 'claude' });
  await b.crash(LIMIT);
  assert.equal((await b.session()).block?.reason, 'usage_limit');
  await b.rerun(() => b.says('Welcome back\r\n'));
  await b.monitor().flush('s');
  assert.equal((await b.session()).block, undefined);
  await b.crash('zsh: command not found: foo\r\n');
  const { block, lastError } = await b.session();
  assert.equal(block?.reason, 'crashed');
  assert.doesNotMatch(`${block?.screenTail} ${lastError}`, /usage limit/);
  // What this run said is still there at its end, also when it was judged before.
  assert.match(block!.screenTail, /Welcome back[^]*command not found/);
  // The same for each further run.
  await b.rerun(); await b.crash(LIMIT); await b.rerun(); await b.crash('zsh: command not found: foo\r\n');
  assert.equal((await b.session()).block?.reason, 'crashed');
});

test('a limit that the new run meets is told anew', async t => {
  const b = await bench(t, { shellType: 'claude' });
  await b.crash(LIMIT); await b.rerun(b.crashesAtOnce(LIMIT));
  assert.equal((await b.session()).block?.reason, 'usage_limit');
  assert.equal(b.pushed.length, 2);
  assert.equal((await b.open()).length, 1);
});

test('a parent gets one mail for each run that crashed, and never more for one run', async t => {
  const b = await bench(t, { parentSessionId: 'p' });
  await b.crash();
  await b.monitor().settle('s', { kind: 'error', message: 'Process exited with code 1' });
  assert.equal(b.mail.length, 1);
  // ftown ended between the mail and the note that it was sent.
  const { block } = await b.session();
  await b.change({ block: { ...block!, notifiedAt: undefined } });
  await b.restart();
  assert.equal((await b.session()).status, 'error', 'the start of ftown leaves a crashed session alone');
  await b.monitor().settle('s', { kind: 'error', message: 'Process exited with code 1' });
  assert.equal(b.mail.length, 1);
  await b.rerun(b.crashesAtOnce(''));
  assert.equal(b.mail.length, 2);
});

test('a start that fails leaves the notice, and a notice that cannot be closed does not fail the start', async t => {
  const b = await bench(t);
  await b.crash(); b.failStart(true);
  await assert.rejects(b.controller.retry('s'), /no terminal left/);
  assert.equal((await b.open()).length, 1);
  await b.change({ status: 'error' }); b.failStart(false); b.failClosing(true);
  assert.equal(await b.rerun(), true);
  assert.equal((await b.open()).length, 1);
});

test('a report that failed does not keep the next run from being told', async t => {
  const b = await bench(t, { parentSessionId: 'p' });
  b.hurry(); b.failMail(true); await b.crash();
  b.failMail(false); await b.rerun(b.crashesAtOnce(''));
  assert.equal(b.mail.length, 1);
});

test('a run that met a limit and then crashed has two notices, and the next Rerun closes both', async t => {
  const b = await bench(t, { shellType: 'claude' });
  await b.monitor().turnFailed('s', 'rate_limit', "You've hit your usage limit.");
  await b.crash();
  assert.equal((await b.open()).length, 2);
  await b.rerun();
  assert.equal((await b.open()).length, 0);
});

test('the start of ftown settles nothing, and the next Rerun closes the notices of both runs', async t => {
  const b = await bench(t, { shellType: 'pi', command: 'pi' });
  await b.crash();
  await b.change({ status: 'running' });
  await b.restart();
  assert.equal((await b.session()).status, 'running');
  assert.equal((await b.open()).length, 1);
  await b.crash();
  assert.equal((await b.open()).length, 2);
  await b.rerun();
  assert.equal((await b.open()).length, 0);
});
