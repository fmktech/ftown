/** Each run of a program has a name, and a page always knows the one it sees. tmux is a real one, on a server of its own. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import xterm from '@xterm/headless';
import { ProcessRunner } from './claude-runner.js';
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
  t.after(async () => {
    for (const runner of runners) runner.stopAll();
    try { execFileSync('tmux', ['-L', 'ftown', 'kill-server'], { env: process.env, stdio: 'ignore' }); } catch { /* It never started. */ }
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  const bridge = () => { const runner = new ProcessRunner(), seen: string[] = []; runners.push(runner); runner.on('data', (_id, data) => seen.push(data)); runner.on('error', () => {}); return { runner, seen }; };
  const run = (runner: ProcessRunner) => runner.run(id, "echo READY; while :; do sleep 1; done", { workingDir: root });

  const one = bridge(); run(one.runner);
  const first = one.runner.runOf(id)!; assert.ok(first, 'known before anything is started');
  await waitUntil(() => one.seen.join('').includes('READY'));
  assert.ok(one.seen[0]!.startsWith(runMark(first))); assert.equal(one.seen.join('').split('run=').length, 2, 'said once');

  one.runner.stopAll(); // the program goes on in tmux
  const two = bridge(); assert.equal(two.runner.reattach(id), true); assert.equal(two.runner.runOf(id), undefined, 'not known yet is not a run');
  await waitUntil(() => two.runner.runOf(id) !== undefined);
  assert.equal(two.runner.runOf(id), first); assert.ok(two.seen.includes(runMark(first)));

  const ready = new Promise<void>(resolve => two.runner.once('ready', () => resolve()));
  run(two.runner); const second = two.runner.runOf(id)!; assert.notEqual(second, first);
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

test('the name does not hide that a screen is empty, or that its program has ended', () => {
  assert.deepEqual(readScreen(SCREEN_RESET + runMark('a')), { ended: false, empty: true });
  assert.deepEqual(readScreen(SCREEN_RESET + SCREEN_ENDED + runMark('a')), { ended: true, empty: true });
  assert.deepEqual(readScreen(`${SCREEN_RESET}${runMark('a')}$ `), { ended: false, empty: false });
});

for (const end of ['exit 3', 'exit 0']) test(`without tmux, a page that saw the last program end (${end}) shows the same as the computer when the next one has begun`, { timeout: 60_000 }, async t => {
  t.mock.method(console, 'error', () => {});
  const runner = new ProcessRunner(), manager = new TerminalManager(), page = new xterm.Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  runner.getPreferredRuntime = () => 'direct'; let raw = '';
  runner.on('data', (_id, data) => { raw += data; });
  const toPage = (_id: string, data: string) => page.write(data);
  const output = createTerminalOutput({
    store: { appendTerminalData: async () => {}, loadSession: async () => null, saveSession: async () => {}, loadTerminalTail: async () => '', setPendingTerminalFlush: () => {} },
    terminalManager: manager, runner, watchRegistry: { hasWatchers: () => false },
    router: { hasAttachedPeers: () => true, publishTerminalData: toPage, publishTerminalScreen: toPage },
    lifecycle: { publishSessionUpdate: async () => {}, publishHookEvent: async () => {}, unregisterSession: () => {} },
  });
  t.after(async () => { await output.stop(); page.dispose(); });
  const shown = () => Array.from({ length: page.buffer.active.length }, (_, y) => page.buffer.active.getLine(y)!.translateToString(true)).join('\n').trim();
  const signOn = () => new Promise<void>(resolve => output.attachScreen('s', screen => page.write(screen, resolve)));
  const over = new Promise<void>(resolve => { runner.once('complete', () => resolve()); runner.once('error', () => resolve()); });
  runner.run('s', `echo last words; ${end}`); await over; await waitUntil(() => output.pump.isIdle());
  await signOn(); assert.match(shown(), /last words/);

  runner.run('s', "echo READY; exec cat"); await waitUntil(() => raw.includes('READY')); output.pump.flush('s');
  await new Promise<void>(resolve => page.write('', resolve));
  const before = shown(); await signOn();
  assert.equal(before, shown(), 'what was typed for this screen goes by itself only when it is the same after signing on again');
  assert.match(before, /READY/);
});
