import { type TestContext, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import xtermHeadless from '@xterm/headless';

import { SCREEN_ENDED, SCREEN_REDRAWN } from './protocol/terminal-screen.js';
import { SessionStore } from './session-store.js';
import { TerminalManager } from './terminal-manager.js';
import { createTerminalOutput, type TerminalOutput, type TerminalOutputDeps } from './terminal-output.js';
import { waitUntil } from './wait-until.test.js';

type Frame = ['data' | 'screen', string];
/** RIS: every screen carries its own full reset in-band. */
const RESET = '\x1bc';

interface Harness {
  output: TerminalOutput;
  runner: EventEmitter & { stopAll(): void };
  /** Sessions whose program runs. */
  running: Set<string>;
  runs: Map<string, string>;
  /** Sessions in tmux, and the redraws asked for. */
  tmux: Set<string>;
  redraws: string[];
  /** Frames published to the session's channel (remote watchers, attached peers). */
  channel: Frame[];
  /** Frames a direct peer receives: nothing until its attach screen is delivered. */
  peer: Frame[];
  attachedPeers: Set<string>;
  remoteWatchers: Set<string>;
  stopAllCalls: number;
  appended: string[];
  emit(data: string, sessionId?: string): void;
  attachPeer(sessionId?: string): void;
}

function makeHarness(overrides: Partial<Pick<TerminalOutputDeps, 'store' | 'terminalManager'>> = {}): Harness {
  const runner = Object.assign(new EventEmitter(), { stopAll: () => { h.stopAllCalls++; }, hasEnded: (sessionId: string) => !h.running.has(sessionId), runOf: (sessionId: string) => h.runs.get(sessionId),
    redraws: (sessionId: string) => h.tmux.has(sessionId), redraw: (sessionId: string) => { h.redraws.push(sessionId); } });
  const h: Harness = {
    output: undefined as unknown as TerminalOutput,
    runner,
    running: new Set(['s1']),
    runs: new Map(),
    tmux: new Set(),
    redraws: [],
    channel: [],
    peer: [],
    attachedPeers: new Set(),
    remoteWatchers: new Set(),
    stopAllCalls: 0,
    appended: [],
    emit: (data, sessionId = 's1') => { runner.emit('data', sessionId, data); },
    attachPeer: (sessionId = 's1') => {
      h.output.attachScreen(sessionId, (screen) => {
        h.attachedPeers.add(sessionId);
        h.peer.push(['screen', screen]);
      });
    },
  };
  h.output = createTerminalOutput({
    store: overrides.store ?? {
      appendTerminalData: async (_sessionId, data) => { h.appended.push(data); },
      loadSession: async () => null,
      saveSession: async () => undefined,
      loadTerminalTail: async () => h.appended.join(''),
      setPendingTerminalFlush: () => undefined,
    },
    terminalManager: overrides.terminalManager ?? new TerminalManager(),
    runner: runner as unknown as TerminalOutputDeps['runner'],
    router: {
      hasAttachedPeers: (sessionId) => h.attachedPeers.has(sessionId),
      publishTerminalData: (sessionId, data) => {
        h.channel.push(['data', data]);
        if (h.attachedPeers.has(sessionId)) h.peer.push(['data', data]);
      },
      publishTerminalScreen: (sessionId, screen) => {
        h.channel.push(['screen', screen]);
        if (h.attachedPeers.has(sessionId)) h.peer.push(['screen', screen]);
      },
    },
    watchRegistry: { hasWatchers: (sessionId) => h.remoteWatchers.has(sessionId) },
    lifecycle: {
      publishSessionUpdate: async () => undefined,
      publishHookEvent: async () => undefined,
      unregisterSession: () => undefined,
    },
  });
  return h;
}

/** An emulator whose state is current as soon as it is written (no async parse). */
function instantEmulator(): TerminalOutputDeps['terminalManager'] {
  const screens = new Map<string, string>();
  return {
    write: (sessionId, data) => { screens.set(sessionId, (screens.get(sessionId) ?? '') + data); },
    end: (sessionId) => { screens.delete(sessionId); },
    has: (sessionId) => screens.has(sessionId),
    lastScreen: () => '',
    forgetLast: () => {},
    serialize: (sessionId) => screens.get(sessionId) ?? '',
    catchUp: () => '',
    whenParsed: (_sessionId, done) => done(),
  };
}

function parsed(h: Harness, sessionId = 's1'): Promise<void> {
  const manager = h.output.pump as unknown as { deps: { terminalManager: TerminalManager } };
  return new Promise((resolve) => manager.deps.terminalManager.whenParsed(sessionId, resolve));
}

/** What a viewer shows after applying frames: a screen replaces, output appends. */
function lastScreenAndAfter(frames: Frame[]): { screen: string; after: string; before: string } {
  const last = frames.map(([kind]) => kind).lastIndexOf('screen');
  assert.notEqual(last, -1, 'no screen frame was delivered');
  const firstScreen = frames.findIndex(([kind]) => kind === 'screen');
  return {
    screen: frames[last][1],
    after: frames.slice(last + 1).map(([, data]) => data).join(''),
    before: frames.slice(0, firstScreen).map(([, data]) => data).join(''),
  };
}

test('a screen dump requested in the same turn as a PTY chunk contains that chunk', async (t) => {
  const h = makeHarness();
  t.after(() => h.output.pump.drain());
  h.emit('OLD ');
  await parsed(h);

  // One loop turn: a chunk arrives and a remote watcher asks for the screen.
  h.emit('SAMETICK');
  h.remoteWatchers.add('s1');
  h.output.publishScreenDump('s1');

  await waitUntil(() => h.channel.some(([kind]) => kind === 'screen'));
  h.emit(' LATER');
  await waitUntil(() => h.channel.at(-1)?.[1] === ' LATER');

  const view = lastScreenAndAfter(h.channel);
  assert.equal(view.before, 'OLD SAMETICK');
  assert.ok(view.screen.includes('OLD SAMETICK'), `screen lost output: ${JSON.stringify(view.screen)}`);
  assert.equal(view.after, ' LATER');
});

test('a direct peer attaching in the same turn as a PTY chunk gets it in its screen, exactly once', async (t) => {
  const h = makeHarness();
  t.after(() => h.output.pump.drain());
  h.emit('OLD ');
  await parsed(h);

  h.emit('SAMETICK');
  h.attachPeer();
  // Still the same turn: this chunk is past the snapshot's cut.
  h.emit(' NEXT');

  await waitUntil(() => h.peer.length > 0);
  h.emit(' LATER');
  await waitUntil(() => h.peer.at(-1)?.[1].endsWith(' LATER') === true);

  assert.equal(h.peer[0][0], 'screen', 'the peer receives nothing before its own snapshot');
  assert.ok(h.peer[0][1].includes('OLD SAMETICK'), `screen lost output: ${JSON.stringify(h.peer[0][1])}`);
  assert.equal(h.peer[0][1].includes('NEXT'), false);
  assert.equal(h.peer.slice(1).map(([, data]) => data).join(''), ' NEXT LATER');
  // Everyone else got every byte exactly once as output.
  assert.equal(h.channel.filter(([kind]) => kind === 'data').map(([, data]) => data).join(''), 'OLD SAMETICK NEXT LATER');
});

test('a screen dump sends coalescing output before the screen and never again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = makeHarness({ terminalManager: instantEmulator() });
  h.emit('pending');
  h.remoteWatchers.add('s1');
  h.output.publishScreenDump('s1');
  assert.deepStrictEqual(h.channel, [['data', 'pending'], ['screen', `${RESET}pending`]]);
  t.mock.timers.tick(250);
  assert.equal(h.channel.length, 2, 'the old coalescing window delivers nothing a second time');
});

test('a peer attach does not replay coalescing output after the attach screen', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = makeHarness({ terminalManager: instantEmulator() });
  h.emit('pending');
  h.attachPeer();
  t.mock.timers.tick(250);
  assert.deepStrictEqual(h.peer, [['screen', `${RESET}pending`]]);
  h.emit('next');
  t.mock.timers.tick(16);
  assert.deepStrictEqual(h.peer, [['screen', `${RESET}pending`], ['data', 'next']]);
});

test('a session nobody watches coalesces for 250 ms; a direct peer or a remote watcher restores 16 ms', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = makeHarness({ terminalManager: instantEmulator() });
  h.emit('a');
  t.mock.timers.tick(16);
  assert.deepStrictEqual(h.channel, []);
  t.mock.timers.tick(234);
  assert.deepStrictEqual(h.channel, [['data', 'a']]);

  h.attachedPeers.add('s1');
  h.emit('b');
  t.mock.timers.tick(16);
  assert.deepStrictEqual(h.channel.at(-1), ['data', 'b']);

  h.attachedPeers.clear();
  h.remoteWatchers.add('s1');
  h.emit('c');
  t.mock.timers.tick(16);
  assert.deepStrictEqual(h.channel.at(-1), ['data', 'c']);

  h.remoteWatchers.clear();
  h.emit('d');
  t.mock.timers.tick(16);
  assert.equal(h.channel.length, 3);
});

test('terminal.log readers see output that is still coalescing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-terminal-output-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new SessionStore(dir);
  const h = makeHarness({ store, terminalManager: instantEmulator() });
  h.emit('not flushed yet');
  assert.equal(await store.loadTerminalLog('s1'), 'not flushed yet');
});

test('stop detaches the runner and persists every pending buffer before resolving', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const releases: Array<() => void> = [];
  const stored: string[] = [];
  const h = makeHarness({
    terminalManager: instantEmulator(),
    store: {
      appendTerminalData: (sessionId, data) => new Promise<void>((resolve) => {
        releases.push(() => { stored.push(`${sessionId}:${data}`); resolve(); });
      }),
      loadSession: async () => null,
      saveSession: async () => undefined,
      loadTerminalTail: async () => '',
      setPendingTerminalFlush: () => undefined,
    },
  });
  h.emit('one', 's1');
  h.emit('two', 's2');

  let stopped = false;
  const stopping = h.output.stop().then(() => { stopped = true; });
  assert.equal(h.stopAllCalls, 1);
  assert.equal(releases.length, 2, 'pending output was handed to the store without waiting for a timer');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  for (const release of releases) release();
  await stopping;
  assert.deepStrictEqual(stored, ['s1:one', 's2:two']);
});

test('the runner lifecycle is wired: exit flushes the session', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = makeHarness({ terminalManager: instantEmulator() });
  t.mock.method(console, 'log', () => undefined);
  h.emit('last words');
  h.runner.emit('complete', 's1');
  assert.deepStrictEqual(h.appended, ['last words']);
});

test('a chunk that arrives while a peer waits for its attach screen is not delayed by the unwatched window', async (t) => {
  const h = makeHarness();
  t.after(() => h.output.pump.drain());
  h.emit('OLD ');
  await parsed(h);
  await h.output.pump.drain();

  h.attachPeer();
  h.emit('DURING');
  await waitUntil(() => h.peer.some(([kind, data]) => kind === 'data' && data === 'DURING'));
  assert.deepStrictEqual(h.peer.map(([kind]) => kind), ['screen', 'data']);
});

test('a viewer that resets on a screen while earlier output is still queued ends up with the screen only', async (t) => {
  const h = makeHarness();
  t.after(() => h.output.pump.drain());
  h.remoteWatchers.add('s1');
  h.emit('$ echo pasted');
  h.output.publishScreenDump('s1');
  await waitUntil(() => h.channel.some(([kind]) => kind === 'screen'));
  assert.equal(h.channel[0][0], 'data', 'coalescing output goes out just before the screen');
  for (const [kind, data] of h.channel) if (kind === 'screen') assert.ok(data.startsWith(RESET));

  // The UI's handlers (Terminal.tsx): output -> write; screen -> reset() then
  // write. reset() is synchronous, writes are parsed later, so all frames of
  // one burst are applied before the terminal has parsed any of them.
  const viewer = new xtermHeadless.Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  t.after(() => viewer.dispose());
  let last: Promise<void> = Promise.resolve();
  for (const [kind, data] of h.channel) {
    if (kind === 'screen') viewer.reset();
    last = new Promise((resolve) => viewer.write(data, resolve));
  }
  await last;
  assert.equal(viewer.buffer.active.getLine(0)?.translateToString(true), '$ echo pasted');
  assert.equal(viewer.buffer.active.cursorX, '$ echo pasted'.length);
  assert.equal(viewer.buffer.active.cursorY, 0);
});

test('a screen says whether tmux draws the terminal again, and the redraw is asked for after it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = makeHarness({ terminalManager: instantEmulator() });
  h.emit('text');
  h.attachPeer();
  assert.deepEqual(h.peer, [['screen', `${RESET}text`]]);
  h.tmux.add('s1');
  h.redraws.length = 0;
  const attached: string[] = [];
  h.output.attachScreen('s1', (screen) => { attached.push(screen, `redraws ${h.redraws.length}`); });
  assert.deepEqual(attached, [`${RESET}${SCREEN_REDRAWN}text`, 'redraws 0']);
  assert.deepEqual(h.redraws, ['s1']);
  h.channel.length = 0;
  h.output.publishScreenDump('s1');
  assert.deepEqual(h.channel, [['screen', `${RESET}${SCREEN_REDRAWN}text`]]);
  assert.deepEqual(h.redraws, ['s1', 's1']);
});

/** What a page shows after `frames`, which came as ordinary output. */
async function pageOf(t: TestContext, frames: string[]) {
  const page = new xtermHeadless.Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  t.after(() => page.dispose());
  await new Promise<void>(resolve => page.write(frames.join(''), resolve));
  return Array.from({ length: 3 }, (_, y) => page.buffer.active.getLine(page.buffer.active.baseY + y)!.translateToString(true));
}

test('a page that missed output is brought up to date exactly at a cut in the stream', async (t) => {
  const h = makeHarness();
  t.after(() => h.output.pump.drain());
  h.emit('\x1b[?1049h\x1b[2J\x1b[Hfirst'); await parsed(h);
  const seen: string[] = [];
  h.output.catchUp('s1', screen => { seen.push(screen); h.attachedPeers.add('s1'); });
  h.emit('\r\nsecond'); // after the cut: must come behind it, and only once
  await waitUntil(() => h.peer.length > 0);
  assert.equal(seen.length, 1);
  assert.deepEqual(await pageOf(t, ['\x1b[Hold text', ...seen, ...h.peer.map(([, data]) => data)]), ['first', 'second', '']);
});

test('a page is not brought up to date in the middle of a control sequence', async (t) => {
  const h = makeHarness();
  t.after(() => h.output.pump.drain());
  h.emit('red \x1b[3'); await parsed(h);
  const seen: string[] = [];
  h.output.catchUp('s1', screen => { seen.push(screen); h.attachedPeers.add('s1'); });
  await parsed(h); await parsed(h);
  assert.equal(seen.length, 0);
  h.emit('1mtext');
  await waitUntil(() => seen.length > 0);
  h.output.pump.flush('s1');
  assert.deepEqual(await pageOf(t, [...seen, ...h.peer.map(([, data]) => data)]), ['red text', '', '']);
});

test('a program that stops inside a control sequence does not keep the page waiting for ever', async (t) => {
  const h = makeHarness();
  t.after(() => h.output.pump.drain());
  h.emit('text \x1b]0;never ended'); await parsed(h);
  const seen: string[] = [];
  h.output.catchUp('s1', screen => { seen.push(screen); });
  await waitUntil(() => seen.length > 0);
  assert.deepEqual(await pageOf(t, seen), ['text ', '', '']);
});

test('a page that signs on after a program has ended with an error gets its last screen, also in the very moment of the end', async (t) => {
  const h = makeHarness();
  t.after(() => h.output.pump.drain());
  h.emit('$ make\r\nfatal: disk full');
  h.running.clear(); h.runner.emit('error', 's1', new Error('Process exited with code 1'));
  h.attachPeer(); // the emulator has not read the last output yet
  await waitUntil(() => h.peer.length > 0);
  await waitUntil(() => h.output.pump.isIdle());
  h.attachPeer();
  await waitUntil(() => h.peer.length > 1);
  for (const [kind, screen] of h.peer) { assert.equal(kind, 'screen'); assert.ok(screen.startsWith(RESET + '\x1b]7717;ended\x07')); assert.deepEqual((await pageOf(t, [screen])).slice(0, 2), ['$ make', 'fatal: disk full']); }
});

test('the last screen is never shown for the program that runs now', async (t) => {
  const h = makeHarness();
  t.after(() => h.output.pump.drain());
  h.emit('old'); h.runner.emit('error', 's1', new Error('Process exited with code 1'));
  await waitUntil(() => h.output.pump.isIdle());
  h.attachPeer();
  await waitUntil(() => h.peer.length > 0);
  assert.deepEqual(h.peer, [['screen', RESET]]);
  h.running.clear(); h.runner.emit('starting', 's1'); h.attachPeer(); // gone with the start, not with the first output
  await waitUntil(() => h.peer.length > 1);
  assert.deepEqual(h.peer[1], ['screen', `${RESET}\x1b]7717;ended\x07`]);
});

test('every screen names the run: for a page that signs on, for all watchers, and after a gap', async t => {
  const h = makeHarness(), mark = '\x1b]7717;run=one\x07';
  t.after(() => h.output.pump.drain());
  h.runs.set('s1', 'one'); h.emit('$ '); await parsed(h);
  h.attachPeer(); await waitUntil(() => h.peer.length > 0);
  assert.ok(h.peer.at(-1)![1].startsWith(RESET + mark), JSON.stringify(h.peer));
  h.output.publishScreenDump('s1'); await waitUntil(() => h.peer.filter(([kind]) => kind === 'screen').length > 1);
  for (const [kind, screen] of h.peer) if (kind === 'screen') assert.ok(screen.startsWith(RESET + mark));
  const caught: string[] = []; h.output.catchUp('s1', screen => caught.push(screen)); await waitUntil(() => caught.length > 0);
  assert.ok(caught[0]!.includes(mark));
});
