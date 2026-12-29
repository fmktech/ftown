/** What a viewer gets on opening a session that runs in a real tmux, on a server of its own. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import xterm from '@xterm/headless';
import { ProcessRunner } from './claude-runner.js';
import { runMark, SCREEN_REDRAWN, SCREEN_RESET } from './protocol/terminal-screen.js';
import { TerminalManager } from './terminal-manager.js';
import { createTerminalOutput } from './terminal-output.js';
import { isTmuxAvailable } from './tmux.js';
import { waitUntil } from './wait-until.test.js';

const skip = !isTmuxAvailable() && process.env.CI !== 'true' ? 'tmux is not installed' : false;

/** The states a screen text does not carry. xterm has no public name for them. */
function states(terminal: InstanceType<typeof xterm.Terminal>) {
  const core = (terminal as unknown as { _core: {
    coreService: { isCursorHidden: boolean; decPrivateModes: { cursorStyle?: string } };
  } & Record<'coreMouseService' | 'mouseStateService', { activeEncoding: string } | undefined> })._core;
  return { mouse: terminal.modes.mouseTrackingMode, format: (core.coreMouseService ?? core.mouseStateService)!.activeEncoding,
    hidden: core.coreService.isCursorHidden, cursor: core.coreService.decPrivateModes.cursorStyle };
}

// tmux says nothing about the shape of a cursor that is hidden, so each state has a program of its own.
for (const [name, sequence, cursor] of [
  ['a hidden cursor', '\\x1b[?25l', { hidden: true, cursor: undefined }],
  ['a bar cursor', '\\x1b[6 q', { hidden: false, cursor: 'bar' }],
] as const) test(`opening a session at the size it has brings ${name} and the mouse state, and its program sees no change of size`, { skip, timeout: 60_000 }, async t => {
  // Files of a session are found by its id, also by another run on this computer.
  const id = randomUUID();
  const root = await mkdtemp(join(tmpdir(), 'ftown-redraw-'));
  // The runner writes tmux's options into the home folder, which must not be the real one.
  const previous = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, HOME: process.env.HOME };
  Object.assign(process.env, { TMUX_TMPDIR: root, HOME: root });
  const runner = new ProcessRunner(), manager = new TerminalManager(), viewers: InstanceType<typeof xterm.Terminal>[] = [];
  const toViewers = (_id: string, data: string) => { for (const viewer of viewers) viewer.write(data); };
  let raw = '';
  runner.on('data', (_id, data) => { raw += data; });
  const output = createTerminalOutput({
    store: { appendTerminalData: async () => {}, loadSession: async () => null, saveSession: async () => {}, loadTerminalTail: async () => '', setPendingTerminalFlush: () => {} },
    terminalManager: manager, runner, watchRegistry: { hasWatchers: () => false },
    router: { hasAttachedPeers: () => viewers.length > 0, publishTerminalData: toViewers, publishTerminalScreen: toViewers },
    lifecycle: { publishSessionUpdate: async () => {}, publishHookEvent: async () => {}, unregisterSession: () => {} },
  });
  t.after(async () => {
    await output.stop();
    try { execFileSync('tmux', ['-L', 'ftown', 'kill-server'], { env: process.env, stdio: 'ignore' }); } catch { /* It never started. */ }
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  // Mouse with movement in the SGR format. A change of size would be written on the screen.
  await writeFile(join(root, 'program.cjs'), `
    process.stdout.write('${sequence}\\x1b[?1002h\\x1b[?1006h');
    process.stdout.on('resize', () => console.log('RESIZED'));
    console.log('READY');
    setInterval(() => {}, 1e9);
  `);
  manager.resize(id, 80, 24);
  runner.run(id, `'${process.execPath}' '${join(root, 'program.cjs')}'`, { workingDir: root, cols: 80, rows: 24 });
  const wanted = { mouse: 'drag', format: 'SGR', ...cursor };
  const open = () => new xterm.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  // Opened while the tmux client is still starting: it draws everything for this viewer too.
  const early = open(), earlyScreens: string[] = [];
  output.attachScreen(id, screen => { earlyScreens.push(screen); early.write(screen); viewers.push(early); });
  assert.deepEqual(earlyScreens, [SCREEN_RESET + SCREEN_REDRAWN + runMark(runner.runOf(id)!)]);
  const own = open();
  runner.on('data', (_id, data) => own.write(data));
  await waitUntil(() => raw.includes('READY') && [own, early].every(viewer => JSON.stringify(states(viewer)) === JSON.stringify(wanted)));

  const direct = open(), screens: string[] = [];
  output.attachScreen(id, screen => { screens.push(screen); direct.write(screen); viewers.push(direct); });
  await waitUntil(() => screens.length === 1 && JSON.stringify(states(direct)) === JSON.stringify(wanted));
  assert.ok(screens[0].startsWith(SCREEN_RESET + SCREEN_REDRAWN));

  // A full screen for everyone replaces what this viewer had, and brings the same.
  const relayed = open();
  viewers.push(relayed);
  output.publishScreenDump(id);
  await waitUntil(() => [direct, relayed].every(viewer => JSON.stringify(states(viewer)) === JSON.stringify(wanted)));
  for (const viewer of [direct, relayed]) assert.equal(viewer.buffer.active.getLine(0)?.translateToString(true), 'READY');

  // Opened again, now that tmux has long finished what it draws when a client attaches.
  const again = open();
  output.attachScreen(id, screen => { again.write(screen); viewers.push(again); });
  await waitUntil(() => JSON.stringify(states(again)) === JSON.stringify(wanted));
  assert.doesNotMatch(raw, /RESIZED/);
});
