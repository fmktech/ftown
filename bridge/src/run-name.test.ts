/** Each run of a program has a name, and a page always knows the one it sees. tmux is a real one, on a server of its own. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import xterm from '@xterm/headless';
import { NAME_LIMIT_CHARS, NAME_LIMIT_MS, ProcessRunner } from './claude-runner.js';
import { readScreen, runMark, SCREEN_ENDED, SCREEN_RESET } from './protocol/terminal-screen.js';
import { TerminalManager } from './terminal-manager.js';
import { createTerminalOutput } from './terminal-output.js';
import { isTmuxAvailable, tmuxSessionName } from './tmux.js';
import { waitUntil } from './wait-until.test.js';

const skip = !isTmuxAvailable() && process.env.CI !== 'true' ? 'tmux is not installed' : false;

test('a run keeps its name over a restart of the bridge, and the next run has another one', { skip, timeout: 60_000 }, async t => {
  const id = randomUUID(), root = await mkdtemp(join(tmpdir(), 'ftown-run-')), previous = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, HOME: process.env.HOME };
  Object.assign(process.env, { TMUX_TMPDIR: root, HOME: root });
  const runners: ProcessRunner[] = [], tmux = (...args: string[]) => String(execFileSync('tmux', ['-L', 'ftown', ...args], { env: process.env }));
  const begun: Promise<unknown>[] = [];
  t.after(async () => {
    await Promise.all(begun); // a session still being created would start the server again after its end
    for (const runner of runners) runner.stopAll();
    try { execFileSync('tmux', ['-L', 'ftown', 'kill-server'], { env: process.env, stdio: 'ignore' }); } catch { /* It never started. */ }
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  const bridge = () => { const runner = new ProcessRunner(), seen: string[] = []; runners.push(runner); runner.on('data', (_id, data) => seen.push(data)); runner.on('error', () => {}); return { runner, seen }; };
  const run = (runner: ProcessRunner) => {
    const ready = new Promise<void>(resolve => { runner.once('ready', () => resolve()); runner.once('error', () => resolve()); }); begun.push(ready);
    runner.run(id, "echo READY; while :; do sleep 1; done", { workingDir: root }); return ready;
  };

  const one = bridge(); void run(one.runner);
  const first = one.runner.runOf(id)!; assert.ok(first, 'known before anything is started');
  await waitUntil(() => one.seen.join('').includes('READY'));
  assert.ok(one.seen[0]!.startsWith(runMark(first))); assert.equal(one.seen.join('').split('run=').length, 2, 'said once');

  one.runner.stopAll(); // the program goes on in tmux
  const two = bridge(); assert.equal(two.runner.reattach(id), true); assert.equal(two.runner.runOf(id), undefined, 'not known yet is not a run');
  await waitUntil(() => two.runner.runOf(id) !== undefined);
  assert.equal(two.runner.runOf(id), first); await waitUntil(() => two.seen.length > 0); assert.ok(two.seen[0]!.startsWith(runMark(first)), 'before the first output');

  const ready = run(two.runner), second = two.runner.runOf(id)!; assert.notEqual(second, first);
  await ready; await waitUntil(() => two.seen.join('').includes(runMark(second)));
  assert.equal(tmux('show-options', '-v', '-t', tmuxSessionName(id), '@ftown_run').trim(), second);
  two.runner.stopAll();

  tmux('set-option', '-u', '-t', tmuxSessionName(id), '@ftown_run'); // from before names were kept
  const three = bridge(), four = bridge(); three.runner.reattach(id);
  await waitUntil(() => three.runner.runOf(id) !== undefined);
  assert.ok(![first, second].includes(three.runner.runOf(id)!));
  four.runner.reattach(id); await waitUntil(() => four.runner.runOf(id) !== undefined);
  assert.equal(four.runner.runOf(id), three.runner.runOf(id));
});

test('a name that comes when another program was started already is not taken, and without one from tmux there is none', async t => {
  t.mock.method(console, 'error', () => {});
  const answers: Array<(name?: string) => void> = [], pty = { pid: 1, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }), write() {}, resize() {}, kill() {} };
  const runner = new ProcessRunner({ spawn: () => pty as never, createTmuxSession: async () => {}, tmuxRunName: () => new Promise(resolve => { answers.push(resolve); }) });
  runner.hasTmuxSession = () => true; runner.getPreferredRuntime = () => 'tmux';
  runner.reattach('s'); runner.run('s', 'harmless fake command'); const now = runner.runOf('s');
  answers[0]!('old'); await new Promise(resolve => setImmediate(resolve)); assert.equal(runner.runOf('s'), now);
  runner.reattach('t'); answers[1]!(undefined); await new Promise(resolve => setImmediate(resolve)); assert.equal(runner.runOf('t'), undefined);
});

/** Programs that run in tmux already, each attached client with an answer of tmux that the test gives. */
function attached() {
  const clients: Array<{ data: (text: string) => void; exit: () => void; answer: (name?: string) => void }> = [], waiting: Array<(name?: string) => void> = [];
  const runner = new ProcessRunner({
    spawn: () => {
      const client = { data: (_: string) => {}, exit: () => {}, answer: (name?: string) => waiting[clients.indexOf(client)]!(name) }; clients.push(client);
      return { pid: clients.length, onData: (take: typeof client.data) => { client.data = take; return { dispose() {} }; }, onExit: (take: (end: object) => void) => { client.exit = () => take({ exitCode: 0 }); return { dispose() {} }; }, write() {}, resize() {}, kill() {} } as never;
    },
    createTmuxSession: async () => {}, tmuxRunName: () => new Promise(resolve => { waiting.push(resolve); }),
  });
  runner.hasTmuxSession = () => true; runner.getPreferredRuntime = () => 'tmux';
  const seen: string[] = []; runner.on('data', (_id, data) => seen.push(data)); runner.on('error', () => { seen.push('<end>'); });
  return { runner, clients, waiting, seen, settle: () => new Promise<void>(resolve => { setImmediate(resolve); }) };
}

test('a program that is attached again says its name before its first output, never inside a sequence', async () => {
  const { runner, clients, seen, settle } = attached();
  runner.reattach('s'); clients[0]!.data('red \x1b[3'); clients[0]!.data('1mtext');
  assert.deepEqual(seen, [], 'kept until the name is known');
  clients[0]!.answer('one'); await settle(); clients[0]!.data(' more');
  assert.equal(seen.join(''), `${runMark('one')}red \x1b[31mtext more`);
});

test('tmux is asked after each attach: another process can have started the program again', async () => {
  const { runner, clients, waiting, seen, settle } = attached();
  runner.reattach('s'); clients[0]!.answer('one'); clients[0]!.data('first'); await settle();
  runner.stopAll(); clients[0]!.exit(); assert.equal(runner.isRunning('s'), false);
  runner.reattach('s'); assert.equal(waiting.length, 2);
  assert.equal(runner.runOf('s'), undefined, 'not known yet is not the run before');
  clients[1]!.data('second'); clients[1]!.answer('two'); await settle();
  assert.equal(runner.runOf('s'), 'two'); assert.equal(seen.join(''), `${runMark('one')}first${runMark('two')}second`);
});

test('tmux is asked too when the client is lost and the runner attaches again by itself', async () => {
  const { runner, clients, seen, settle } = attached();
  runner.reattach('s'); clients[0]!.answer('one'); clients[0]!.data('first'); await settle();
  clients[0]!.exit(); assert.equal(clients.length, 2); clients[1]!.data('second'); clients[1]!.answer('two'); await settle();
  assert.equal(seen.join(''), `${runMark('one')}first${runMark('two')}second`);
});

test('without an answer the output goes on without a name, and a late name does not go into it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { runner, clients, seen, settle } = attached();
  runner.reattach('s'); clients[0]!.data('a\x1b[3'); t.mock.timers.tick(NAME_LIMIT_MS - 1); assert.deepEqual(seen, []);
  t.mock.timers.tick(1); assert.deepEqual(seen, ['a\x1b[3']);
  clients[0]!.answer('late'); await settle(); clients[0]!.data('1mb');
  assert.equal(seen.join(''), 'a\x1b[31mb'); assert.equal(runner.runOf('s'), 'late', 'the next screen says it');
});

test('what a program wrote before its name was known is not lost when it ends, and is not kept without limit', () => {
  const { runner, clients, seen } = attached();
  runner.reattach('s'); clients[0]!.data('last words'); clients[0]!.exit();
  assert.equal(seen[0], 'last words');
  runner.reattach('t'); const much = 'x'.repeat(NAME_LIMIT_CHARS + 1), before = seen.length; clients.at(-1)!.data(much);
  assert.equal(seen[before], much);
});

test('the name does not hide that a screen is empty, or that its program has ended', () => {
  assert.deepEqual(readScreen(SCREEN_RESET + runMark('a')), { ended: false, empty: true });
  assert.deepEqual(readScreen(SCREEN_RESET + SCREEN_ENDED + runMark('a')), { ended: true, empty: true });
  assert.deepEqual(readScreen(`${SCREEN_RESET}${runMark('a')}$ `), { ended: false, empty: false });
});

for (const settled of [true, false]) for (const end of ['exit 3', 'exit 0']) test(`without tmux, a page that saw the last program end (${end}, ${settled ? 'recorded as a running computer does' : 'nobody records it'}) shows the same as the computer when the next one has begun`, { timeout: 60_000 }, async t => {
  t.mock.method(console, 'error', () => {});
  const runner = new ProcessRunner(), manager = new TerminalManager(), page = new xterm.Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  runner.getPreferredRuntime = () => 'direct'; let raw = '';
  runner.on('data', (_id, data) => { raw += data; });
  const toPage = (_id: string, data: string) => page.write(data);
  const output = createTerminalOutput({
    store: { appendTerminalData: async () => {}, loadSession: async () => null, saveSession: async () => {}, loadTerminalTail: async () => '', setPendingTerminalFlush: () => {} },
    terminalManager: manager, runner, watchRegistry: { hasWatchers: () => false },
    router: { hasAttachedPeers: () => true, publishTerminalData: toPage, publishTerminalScreen: toPage },
    lifecycle: { publishSessionUpdate: async () => {}, publishHookEvent: async () => {}, unregisterSession: () => {}, ...(settled && { onLifecycle: () => new Promise<void>(resolve => { setImmediate(resolve); }) }) },
  });
  t.after(async () => { await output.stop(); page.dispose(); });
  const shown = () => Array.from({ length: page.buffer.active.length }, (_, y) => page.buffer.active.getLine(y)!.translateToString(true)).join('\n').trim();
  const signOn = () => new Promise<void>(resolve => output.attachScreen('s', screen => page.write(screen, resolve)));
  const over = new Promise<void>(resolve => { runner.once('complete', () => resolve()); runner.once('error', () => resolve()); });
  runner.run('s', `echo last words; ${end}`); await over; await waitUntil(() => output.pump.isIdle());
  assert.equal(manager.has('s'), end === 'exit 0', 'an error lets go of the terminal');
  await signOn(); assert.match(shown(), /last words/);

  runner.run('s', "echo READY; exec cat"); await waitUntil(() => raw.includes('READY')); output.pump.flush('s');
  await new Promise<void>(resolve => page.write('', resolve));
  const before = shown(); await signOn();
  assert.equal(before, shown(), 'what was typed for this screen goes by itself only when it is the same after signing on again');
  assert.match(before, /READY/);
  if (end === 'exit 0') assert.match(before, /last words/, 'a normal end leaves the text above');
});

test('a program that is started again at once after an error keeps its terminal', { timeout: 60_000 }, async t => {
  t.mock.method(console, 'error', () => {});
  const runner = new ProcessRunner(), manager = new TerminalManager(), unregistered: string[] = []; runner.getPreferredRuntime = () => 'direct'; let raw = '';
  runner.on('data', (_id, data) => { raw += data; });
  const output = createTerminalOutput({
    store: { appendTerminalData: async () => {}, loadSession: async () => null, saveSession: async () => {}, loadTerminalTail: async () => '', setPendingTerminalFlush: () => {} },
    terminalManager: manager, runner, watchRegistry: { hasWatchers: () => false },
    router: { hasAttachedPeers: () => true, publishTerminalData: () => {}, publishTerminalScreen: () => {} },
    lifecycle: { publishSessionUpdate: async () => {}, publishHookEvent: async () => {}, unregisterSession: id => { unregistered.push(id); }, onLifecycle: async () => {} },
  });
  t.after(async () => { runner.stop('s'); await output.stop(); });
  runner.once('error', () => { runner.run('s', 'echo READY; exec cat'); }); // while the end is still being worked off
  runner.run('s', 'exit 3');
  await waitUntil(() => raw.includes('READY')); await waitUntil(() => output.pump.isIdle());
  assert.ok(manager.has('s')); assert.deepEqual(unregistered, []);
  const screen = await new Promise<string>(resolve => output.attachScreen('s', resolve));
  assert.match(screen, /READY/); assert.equal(readScreen(screen).ended, false);
});
