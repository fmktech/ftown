import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test as plainTest, type TestContext } from 'node:test';
import { ProcessRunner } from './claude-runner.js';
import { createFtownSession } from './create-ftown-session.js';
import { programStateOf, StartFailed, startFaultOf, STARTING, UNREACHABLE } from './program-state.js';
import { buildBlockedMail, SessionFailureMonitor } from './session-block.js';
import { SessionController } from './session-controller.js';
import { SessionStore } from './session-store.js';
import { TerminalPump } from './terminal-pump.js';
import { SCREEN_RESET } from './protocol/terminal-screen.js';
import type { ProgramState } from './tmux.js';

/** The time only ends a test that waits for ever. */
const test = (name: string, run: (t: TestContext) => Promise<void>) => plainTest(name, { timeout: 60_000 }, run);

class DirectRunner extends ProcessRunner { override getPreferredRuntime() { return 'direct' as const; } override hasTmuxSession() { return false; } }

/** Real are the runner, the lock, the log and the store. Stand-ins: the terminal of the program, what tmux says, and faults on demand. */
async function bench(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const kind of ['error', 'log', 'warn'] as const) t.mock.method(console, kind, () => {});
  let clock = 0, says: ProgramState = 'gone';
  const fault: { save?: (status: string) => boolean; start?: boolean; ready?: boolean; wire?: boolean } = {};
  const notices: string[] = [], titles: string[] = [], mail: string[] = [];
  const heard = new Set<string>(), terminals = new Set<string>(), shown: string[] = [];
  let broughtBack = true;
  const hook: { asked?: () => void | Promise<void>; published?: () => Promise<void> } = {};
  const programs: { end: (code: number) => void; writes: (text: string) => void; killed: boolean }[] = [], told: string[] = [];
  const store = new SessionStore(dir), save = store.saveSession.bind(store);
  t.mock.method(store, 'saveSession', async (session: Parameters<typeof save>[0]) => { if (fault.save?.(session.status)) throw new Error('ENOSPC: no space left on device'); await save(session); });
  const runner = new DirectRunner({ now: () => clock, spawn: (() => {
    let onExit!: (end: { exitCode: number }) => void, onData!: (text: string) => void;
    const program = { killed: false, writes: (text: string) => onData(text), end: (code: number) => onExit({ exitCode: code }) };
    programs.push(program);
    return { pid: 1, onData: (take: typeof onData) => { onData = take; }, onExit: (take: typeof onExit) => { onExit = take; }, write: () => {}, resize: () => {}, kill: () => { if (!program.killed) { program.killed = true; onExit({ exitCode: 0 }); } } };
  }) as never });
  runner.on('starting', () => { if (fault.start) throw new Error('\u001b[31mno terminal\u001b[0m left'); });
  runner.on('ready', () => { if (fault.ready) throw new Error('no window'); });
  const pump = new TerminalPump({ store, terminalManager: { write: id => { terminals.add(id); }, end: id => { terminals.delete(id); }, has: id => terminals.has(id) }, publishTerminalData: (_id, data) => { shown.push(data); }, publishSessionUpdate: async () => {},
    publishHookEvent: async () => {}, unregisterSession: () => {}, flushIntervalMs: 3_600_000,
    onOutput: (id, data) => { heard.add(id); monitor.observe(id, data); }, onLifecycle: (id, event) => monitor.settle(id, event) });
  const monitor = new SessionFailureMonitor({ loadSession: id => store.loadSession(id), saveSession: session => store.saveSession(session), publishSession: async () => {},
    withSessionWrite: (id, task) => pump.withSessionWrite(id, task), loadTerminalTail: (id, chars) => store.loadTerminalTail(id, chars), debounceMs: 3_600_000,
    acceptMail: async (_parent, body) => { mail.push(body.body); return { ok: true }; }, recordAttention: async (_id, input) => { notices.push(input.message); titles.push(input.title); return true; } });
  pump.attach(runner);
  const created: string[] = [], queued: string[] = [];
  /** Somebody before it in the queue. */
  let before = async (_id: string): Promise<void> => {};
  t.after(() => { for (const id of ['s', ...created]) pump.flush(id); });
  const factory = { store, runner, centrifugo: { publishSessionUpdate: async () => { await hook.published?.(); } }, userId: 'u', bridgeId: 'b', hookPort: 1, hookToken: 't',
    withSession: async (id: string, task: () => Promise<void>) => { queued.push(id); await before(id); await pump.withSessionWrite(id, task); }, wireTerminalInput: () => { if (fault.wire) throw new Error('no input'); }, writeTerminal: (id: string, text: string) => { created.push(id); pump.sayLast(id, text); } } as never;
  const controller = new SessionController({ store, runner, publishSessionUpdate: async () => {}, removeSession: async () => null, sessionFactory: factory,
    withSessionWrite: (id, task) => pump.withSessionWrite(id, task), publishSyntheticStop: () => {}, onSessionEnding: async session => { told.push(session.status); }, unregisterSession: id => { told.push(id); },
    onRerun: id => monitor.newRun(id), programState: programStateOf({ runner, broughtBack: () => broughtBack, tmux: async () => { await hook.asked?.(); return says; } }) });
  const at = '2026-01-01T00:00:00.000Z';
  const stored = (status: 'running' | 'error') => save({ id: 's', name: 's', command: 'zsh', status, bridgeId: 'b', createdAt: at, updatedAt: at, shellType: 'shell', workingDir: dir });
  return {
    /** The monitor looks a moment after output, and only then. */
    look: async () => { for (const id of heard) await monitor.flush(id); heard.clear(); },
    setBefore: (next: typeof before) => { before = next; }, queued, shown, notices, titles, mail, store, bringBack: (over: boolean) => { broughtBack = over; }, runner, pump, monitor, controller, factory, fault, hook, programs, told, stored, dir,
    tmux: (state: ProgramState) => { says = state; }, later: (ms: number) => { clock += ms; },
    session: async (id = 's') => (await store.loadSession(id))!, sessions: () => store.listSessions(),
    log: async (id = 's') => { pump.flush(id); return store.loadTerminalTail(id, 1000); },
    /** Until nothing is under way any more. */
    quiet: async () => { do { await new Promise(resolve => setImmediate(resolve)); pump.flush('s'); } while (!pump.isIdle() && !t.signal.aborted); } };
}

test('after a failed start the session is stopped, says why, and Rerun works at once', async t => {
  const b = await bench(t);
  await b.stored('error'); b.fault.start = true;
  await assert.rejects(b.controller.retry('s'), /no terminal/);
  const session = await b.session(), words = 'The program could not be started: no terminal left';
  assert.deepEqual([session.status, session.errorReason, session.lastError], ['error', words, words]);
  assert.equal(await b.log(), `\r\n${words}\r\n`);
  assert.equal(b.runner.mayHaveProgram('s'), false);
  assert.deepEqual([session.block?.reason, session.block?.start, session.block?.screenTail], ['crashed', { failed: true }, ''], 'map and list say it');
  assert.deepEqual([b.notices, b.mail], [[], []], 'who pressed Rerun knows it already');
  await b.monitor.settle('s', { kind: 'error', message: words });
  assert.deepEqual([b.notices, b.mail], [[], []], 'nor does a later look at the session tell it');
  b.fault.start = false;
  assert.equal((await b.controller.retry('s')).ok, true);
  assert.deepEqual([(await b.session()).status, (await b.session()).lastError, b.programs.length], ['running', undefined, 1]);
});

test('the same for the first start', async t => {
  const b = await bench(t); b.fault.start = true;
  b.setBefore(async id => { await b.store.saveSession({ ...(await b.store.loadSession(id))!, name: 'renamed meanwhile' }); });
  await assert.rejects(createFtownSession(b.factory, { name: 'new', projectName: 'P', command: 'zsh', shellType: 'shell', workingDir: b.dir }), /no terminal/);
  const [session] = await b.sessions();
  assert.deepEqual([session.status, session.lastError], ['error', 'The program could not be started: no terminal left']);
  assert.deepEqual([session.block?.start, b.notices, b.mail], [{ failed: true }, [], []]);
  assert.deepEqual([b.queued, session.name], [[session.id], 'renamed meanwhile']);
});

test('a session removed before its failed first start is noted does not come back', async t => {
  const b = await bench(t); b.fault.start = true;
  let shownToPage = 0; b.hook.published = async () => { shownToPage++; };
  b.setBefore(async id => { await b.store.deleteSession(id); shownToPage = 0; });
  await assert.rejects(createFtownSession(b.factory, { name: 'new', projectName: 'P', command: 'zsh', shellType: 'shell', workingDir: b.dir }), /no terminal/);
  assert.equal(b.queued.length, 1);
  assert.deepEqual([await b.sessions(), shownToPage, b.shown], [[], 0, []]);
});

for (const parentSessionId of [undefined, 'p']) test(`a failed start is no second crash${parentSessionId ? ' for the manager' : ''}`, async t => {
  const b = await bench(t), told = () => b.notices.length + b.mail.length;
  await b.stored('error'); await b.controller.retry('s');
  if (parentSessionId) { await b.store.saveSession({ ...(await b.session()), id: 'p' }); await b.store.saveSession({ ...(await b.session()), parentSessionId }); }
  b.programs[0].end(1); await b.quiet();
  assert.equal(told(), 1);
  b.fault.start = true;
  await assert.rejects(b.controller.retry('s'), /no terminal/);
  await b.look(); await b.quiet();
  assert.equal(told(), 1);
  assert.equal((await b.session()).lastError, 'The program could not be started: no terminal left');
});

test('the run after a failed start begins with a clean terminal', async t => {
  const b = await bench(t);
  await b.stored('error'); await b.controller.retry('s');
  b.programs[0].writes('\u001b[?1049h full screen'); b.programs[0].end(1); await b.quiet();
  b.fault.start = true; await assert.rejects(b.controller.retry('s'), /no terminal/); await b.quiet();
  b.fault.start = false; await b.controller.retry('s');
  b.shown.length = 0; b.programs[1].writes('hello'); await b.quiet();
  assert.ok(b.shown.join('').startsWith(SCREEN_RESET), JSON.stringify(b.shown));
});

test('Rerun stores how the new program runs, also when that has changed since the first start', async t => {
  const b = await bench(t);
  for (const now of ['tmux', 'direct'] as const) {
    await b.stored('error');
    await b.store.saveSession({ ...await b.session(), runtime: now === 'tmux' ? 'direct' : 'tmux' });
    (b.runner as { getPreferredRuntime: () => string }).getPreferredRuntime = () => now;
    // Only what is stored counts here; no tmux is to be started.
    t.mock.method(b.runner, 'run', () => {});
    assert.equal((await b.controller.retry('s')).ok, true);
    assert.equal((await b.session()).runtime, now);
  }
});

test('before ftown has brought its sessions back, neither Rerun nor Stop takes one for ended', async t => {
  const b = await bench(t);
  await b.stored('running'); b.bringBack(false);
  assert.deepEqual(await b.controller.retry('s'), { ok: false, code: 'conflict', message: 'Session is already running' });
  assert.deepEqual(await b.controller.stop('s'), { stopped: false });
  await assert.rejects(b.controller.assertInReach('s'), { message: STARTING });
  assert.equal((await b.session()).status, 'running');
  b.bringBack(true);
  await b.controller.assertInReach('s');
  assert.equal((await b.controller.retry('s')).ok, true);
});

for (const [fault, words] of [['ready', /no window/], ['wire', /no input/]] as const) test(`a fault after the program has begun does not make it look stopped: ${fault}`, async t => {
  const b = await bench(t);
  await b.stored('error'); b.fault[fault] = true;
  await assert.rejects(b.controller.retry('s'), words);
  assert.equal((await b.session()).status, 'running');
  assert.deepEqual(await b.controller.retry('s'), { ok: false, code: 'conflict', message: 'Session is already running' });
  assert.equal(b.programs.length, 1);
});

for (const way of ['Rerun', 'Stop'] as const) test(`an end that could not be stored: ${way} frees the session`, async t => {
  const b = await bench(t);
  await b.stored('error'); await b.controller.retry('s');
  b.fault.save = status => status === 'error';
  b.programs[0].end(1); await b.quiet();
  assert.equal((await b.session()).status, 'running', 'the fault itself');
  b.fault.save = undefined;
  if (way === 'Stop') {
    assert.deepEqual(await b.controller.stop('s'), { stopped: true });
    assert.equal((await b.session()).status, 'completed');
    assert.deepEqual(b.told, ['completed', 's'], 'its children are told, as after every Stop');
    assert.deepEqual(await b.controller.stop('s'), { stopped: false });
  }
  assert.equal((await b.controller.retry('s')).ok, true);
  assert.equal(b.programs.length, 2);
});

test('nothing is freed when the program is there or nobody knows', async t => {
  const b = await bench(t);
  await b.stored('running');
  for (const [state, words] of [['there', 'Session is already running'], ['unknown', UNREACHABLE]] as const) {
    b.tmux(state);
    assert.deepEqual(await b.controller.retry('s'), { ok: false, code: 'conflict', message: words });
    assert.deepEqual(await b.controller.stop('s'), state === 'there' ? { stopped: false } : { stopped: false, error: UNREACHABLE });
  }
  assert.equal((await b.session()).status, 'running');
  assert.equal(b.programs.length, 0);
});

test('a start that waits for its turn is a program, however long it takes and also after a Stop', async t => {
  const b = await bench(t);
  await b.stored('running');
  const over = b.runner.expectStart('s');
  b.later(10 * 60_000);
  for (let press = 0; press < 2; press++) {
    assert.deepEqual(await b.controller.stop('s'), { stopped: false });
    assert.equal((await b.controller.retry('s')).ok, false);
  }
  over();
  assert.equal(b.runner.mayHaveProgram('s'), false);
  assert.equal((await b.controller.retry('s')).ok, true);
});

test('a program that comes while tmux is asked counts', async t => {
  const b = await bench(t);
  await b.stored('running');
  b.hook.asked = () => { b.hook.asked = undefined; b.runner.run('s', 'zsh', { workingDir: b.dir }); };
  assert.equal((await b.controller.retry('s')).ok, false);
  assert.equal(b.programs.length, 1);
});

test('two Reruns at the same time start one program', async t => {
  const b = await bench(t);
  await b.stored('running');
  const answers = await Promise.all([b.controller.retry('s'), b.controller.retry('s')]);
  assert.deepEqual(answers.map(answer => answer.ok), [true, false]);
  assert.equal(b.programs.length, 1);
});

test('the end of the old program that is told late does not mark the new run', async t => {
  const b = await bench(t);
  await b.stored('error'); await b.controller.retry('s');
  // The end waits in the queue of the session behind the Rerun.
  const rerun = b.controller.retry.bind(b.controller);
  let go!: () => void; const gate = new Promise<void>(resolve => { go = resolve; });
  const first = b.pump.withSessionWrite('s', () => gate), second = rerun('s');
  b.programs[0].end(1); go();
  await first; assert.equal((await second).ok, true); await b.quiet();
  assert.equal((await b.session()).status, 'running');
  assert.equal(b.programs.length, 2);
});

test('a program that tmux has not begun yet counts, until it has failed', async () => {
  let fail!: (error: Error) => void;
  const runner = new ProcessRunner({ createTmuxSession: () => new Promise<void>((_, reject) => { fail = reject; }), endRefusedStart: async () => true, now: () => 0 });
  runner.getPreferredRuntime = () => 'tmux';
  const failed = new Promise(resolve => runner.on('error', resolve));
  runner.run('s', 'zsh');
  assert.equal(runner.mayHaveProgram('s'), true);
  fail(new Error('no server')); await failed;
  assert.equal(runner.mayHaveProgram('s'), false);
});

/** What execFile says about a tmux that refuses. */
const refused = (stderr: string, code: number | string = 1) => Object.assign(new Error(`Command failed: tmux -L ftown new-session …\n${stderr}`), { stderr, code, cmd: 'tmux' });

for (const [name, error, words, why] of [
  ['says why', refused('no space for a terminal\n'), 'The program could not be started: no space for a terminal', undefined],
  ['says nothing', refused(''), 'The program could not be started: tmux gave no reason (1)', undefined],
  ['was not asked', Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }), 'The program could not be started: ENOSPC: no space left on device, write', 'disk_full'],
] as const) test(`a start that tmux refuses later is told in the terminal and in the record: tmux ${name}`, async t => {
  const b = await bench(t), asked: string[] = [];
  await b.stored('error'); await b.store.appendTerminalData('s', "Claude usage limit reached. Your limit will reset at 9pm\r\n");
  const runner = new ProcessRunner({ createTmuxSession: async () => { throw error; }, endRefusedStart: async id => { asked.push(id); assert.equal(runner.mayHaveProgram(id), true, 'nothing else may start meanwhile'); return true; }, now: () => 0 });
  runner.getPreferredRuntime = () => 'tmux';
  b.pump.attach(runner);
  // A Claude agent whose run before ended at its limit: the screen and the notice of that are still there.
  await b.store.saveSession({ ...await b.session(), status: 'running', shellType: 'claude', block: { reason: 'usage_limit', screenTail: 'an old screen', detectedAt: '2026-01-01T00:00:00.000Z', transitionKey: 'usage_limit||running' } });
  b.shown.length = 0; b.notices.length = 0;
  const save = b.store.saveSession.bind(b.store), reasons: unknown[] = [];
  b.store.saveSession = async next => { reasons.push(next.errorReason); await save(next); };
  const failed = new Promise(resolve => runner.on('error', resolve));
  runner.run('s', 'claude'); await failed; await b.quiet();
  const after = await b.session();
  assert.deepEqual([after.status, after.errorReason, after.lastError, asked], ['error', words, words, ['s']], 'its own words, nothing of the run before');
  assert.deepEqual([after.block?.reason, after.block?.screenTail, after.block?.start], ['crashed', '', { failed: true, ...(why && { why }) }]);
  assert.deepEqual([...new Set(reasons)], [words]);
  assert.equal(b.shown.join(''), `\r\n${words}\r\n`);
  assert.doesNotMatch(JSON.stringify(after) + b.notices.join() + b.shown.join(), /Command failed/);
  assert.equal(b.notices.length, 1);
  assert.match(b.notices[0], /could not start/); assert.equal(b.titles.at(-1), 'Could not start');
});

for (const [name, why] of [['is missing', 'no_tmux'], ['may not be run', 'no_permission']] as const) test(`a tmux that ${name} has started nothing, and nobody has to ask it`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-no-tmux-')), tmux = join(dir, 'tmux'); t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  if (why === 'no_permission') writeFileSync(tmux, '#!/bin/sh\n', { mode: 0o600 });
  const told: unknown[] = [];
  const runner = new ProcessRunner({ createTmuxSession: async () => { await promisify(execFile)(tmux, ['new-session']); }, endRefusedStart: async () => false, now: () => 0 });
  runner.getPreferredRuntime = () => 'tmux';
  const over = new Promise<void>(resolve => { runner.on('error', (_id, error) => { told.push((error as StartFailed).why, error.message); resolve(); }); runner.on('outOfReach', (_id, words) => { told.push(words); resolve(); }); });
  runner.run('s', 'zsh'); await over;
  assert.deepEqual([told, runner.mayHaveProgram('s')], [[why, `The program could not be started: ${why === 'no_tmux' ? 'tmux is missing' : 'no permission to run tmux'}`], false]);
});

test('a refused start that may have left a program is out of reach: no end, no notice, and no second program until tmux is sure', async t => {
  const b = await bench(t), words = `${UNREACHABLE} The start was refused: invalid option: @ftown_run`, errors: unknown[] = [], away: string[] = [];
  await b.stored('running');
  const runner = new ProcessRunner({ createTmuxSession: async () => { throw refused('invalid option: @ftown_run'); }, endRefusedStart: async () => false, now: () => 0 });
  runner.getPreferredRuntime = () => 'tmux'; b.pump.attach(runner); runner.on('error', (_id, error) => errors.push(error));
  const seen = new Promise<void>(resolve => runner.on('outOfReach', id => { away.push(id); resolve(); }));
  runner.run('s', 'claude'); await seen; await b.quiet();
  const session = await b.session();
  assert.deepEqual([session.status, session.block, session.errorReason, errors, b.notices, b.mail, away], ['running', undefined, undefined, [], [], [], ['s']]);
  assert.equal(b.shown.join(''), `\r\n${words}\r\n`);
  b.tmux('unknown');
  assert.deepEqual(await b.controller.retry('s'), { ok: false, code: 'conflict', message: UNREACHABLE });
  const removed = await b.controller.remove('s');
  assert.deepEqual([(await b.controller.stop('s')).stopped, removed.removed, removed.error, b.programs.length], [false, false, UNREACHABLE, 0]);
  await assert.rejects(b.controller.assertInReach('s'), { message: UNREACHABLE }, 'for Hand off');
  assert.equal((await b.session()).status, 'running');
  b.tmux('gone');
  await b.controller.assertInReach('s');
  assert.equal((await b.controller.retry('s')).ok, true);
  assert.equal(b.programs.length, 1);
});

test('Stop while tmux refuses the start stays silent', async () => {
  let refuse!: () => void;
  const runner = new ProcessRunner({ createTmuxSession: () => new Promise<void>((_, reject) => { refuse = () => reject(refused('no space')); }), endRefusedStart: async () => { looked(); return true; }, now: () => 0 });
  let looked!: () => void; const seen = new Promise<void>(resolve => { looked = resolve; }), told: unknown[] = [];
  runner.getPreferredRuntime = () => 'tmux'; runner.on('error', (_id, error) => told.push(error));
  runner.run('s', 'zsh'); runner.stop('s'); refuse(); await seen; await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([told, runner.mayHaveProgram('s')], [[], false]);
});

test('a refusal that is still looked at does not touch the run that has begun after Stop', async () => {
  let answer!: (gone: boolean) => void, asked!: () => void;
  const asks = new Promise<void>(resolve => { asked = resolve; }), told: unknown[] = []; let starts = 0;
  const runner = new ProcessRunner({ createTmuxSession: () => ++starts === 1 ? Promise.reject(refused('no space')) : new Promise(() => {}), endRefusedStart: () => { asked(); return new Promise(resolve => { answer = resolve; }); }, now: () => 0 });
  runner.getPreferredRuntime = () => 'tmux'; runner.on('error', (_id, error) => told.push(error));
  runner.run('s', 'zsh'); await asks;
  runner.stop('s'); runner.run('s', 'zsh');
  answer(true); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([told, starts, runner.mayHaveProgram('s'), runner.getRuntime('s')], [[], 2, true, 'tmux']);
});

test('a direct program that cannot be started says it the same way', async () => {
  const runner = new ProcessRunner({ spawn: (() => { throw new Error('File not found: /bin/nothing'); }) as never });
  runner.getPreferredRuntime = () => 'direct';
  const failed = new Promise<Error>(resolve => runner.on('error', (_id, error) => resolve(error)));
  runner.run('s', 'zsh');
  const error = await failed;
  assert.deepEqual([error instanceof StartFailed, error.message], [true, 'The program could not be started: File not found: /bin/nothing']);
});

test('only a fault that is certain has a name, and neither a command nor a path comes with it', async () => {
  const secret = 'Command failed: tmux new-session /home/someone/secret-project';
  for (const [error, why] of [
    [Object.assign(new Error(secret), { code: 'ENOSPC' }), 'disk_full'],
    [Object.assign(new Error(secret), { code: 1, cmd: 'tmux', stderr: 'write /home/someone/secret-project: No space left on device' }), 'disk_full'],
    [Object.assign(new Error(secret), { code: 'ENOENT', cmd: 'tmux' }), 'no_tmux'],
    [Object.assign(new Error(secret), { code: 'ENOENT' }), undefined], // A file of ftown, not tmux.
    [Object.assign(new Error(secret), { code: 'EACCES' }), 'no_permission'], [Object.assign(new Error(secret), { code: 'EPERM' }), 'no_permission'],
    [Object.assign(new Error(secret), { code: 1, cmd: 'tmux', stderr: 'no space for new pane' }), undefined],
    [new Error(secret), undefined], ['text', undefined], [undefined, undefined],
  ] as const) assert.equal(startFaultOf(error), why);
  const mail = (start?: { failed: true; why?: 'disk_full' }) => buildBlockedMail({ id: 'a', name: 'n', reason: 'crashed', screenTail: '', start });
  assert.match(mail({ failed: true, why: 'disk_full' }), /^reason: crashed\nstart: could not start \(the disk is full\)$/m);
  assert.match(mail({ failed: true }), /^start: could not start$/m);
  assert.doesNotMatch(mail(), /start:/);
});
