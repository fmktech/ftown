import '../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { endWithBridge, UNREACHABLE } from './program-state.js';
import { SessionResurrection } from './session-resurrection.js';
import type { TmuxLook } from './tmux.js';
import type { Session } from './types.js';

const set = (...ids: string[]) => new Set(ids), NONE: TmuxLook = { here: set(), elsewhere: set() };

/** The start of ftown with these sessions stored as running. `attach`: those that tmux gives back. */
async function start(t: TestContext, sessions: Partial<Session>[], seen: TmuxLook, attach: string[] = []) {
  for (const kind of ['error', 'log', 'warn'] as const) t.mock.method(console, kind, () => {});
  const at = '2026-01-01T00:00:00.000Z', stored = new Map(sessions.map(one => [one.id!, { name: one.id!, command: 'pi', shellType: 'pi', status: 'running', bridgeId: 'b', createdAt: at, updatedAt: at, workingDir: process.env.HOME, ...one } as Session]));
  const order: string[] = [], started: string[] = [], dead: string[] = [], terminal = new Map<string, string>();
  const store = { listSessions: async () => [...stored.values()].map(one => structuredClone(one)), listArchived: async () => [], loadSession: async (id: string) => structuredClone(stored.get(id) ?? null), saveSession: async (one: Session) => { stored.set(one.id, structuredClone(one)); } };
  const runner = { isRunning: (id: string) => started.includes(id), getPreferredRuntime: () => 'tmux', reattach: (id: string) => attach.includes(id), mayHaveProgram: (id: string) => started.includes(id), run: (id: string) => { order.push('start'); started.push(id); } };
  const resurrection = new SessionResurrection({ store, runner, bridgeId: 'b', publishSessionUpdate: async () => {}, wireTerminalInput: () => {}, onSessionDead: async (one: Session) => { dead.push(one.id); },
    sessionFactoryDeps: { store, runner, bridgeId: 'b', userId: 'u', centrifugo: { publishSessionUpdate: async () => {} }, wireTerminalInput: () => {} },
    tmux: { available: () => true, list: () => attach, kill: async () => true }, look: async () => { order.push('look'); return seen; }, writeTerminal: (id: string, text: string) => { terminal.set(id, text); } } as never);
  await resurrection.resurrectSessions();
  return { order, started, dead, terminal, stored, runner, unreachable: [...resurrection.unreachable], set: resurrection.unreachable };
}

test('after a restart of the computer every agent starts again, after one look', async t => {
  const b = await start(t, [{ id: 'a' }, { id: 'b' }, { id: 'c' }], NONE);
  assert.deepEqual(b.order, ['look', 'start', 'start', 'start']);
  assert.deepEqual([b.unreachable, b.dead, b.terminal.size], [[], [], 0]);
});

test('nobody is asked when tmux gives every session back', async t => {
  const b = await start(t, [{ id: 'a' }, { id: 'b' }], NONE, ['a', 'b']);
  assert.deepEqual(b.order, []);
});

test('an agent whose program may still run is neither started a second time nor taken for ended, and says so', async t => {
  for (const seen of [{ ...NONE, unsure: 'tmux server 8 cannot be reached' }, { here: set(), elsewhere: set('lost', 'shell') }, { here: set('lost', 'shell'), elsewhere: set() }]) {
    // A plain terminal cannot go on, so without a guard it would be marked as ended.
    const b = await start(t, [{ id: 'lost' }, { id: 'shell', shellType: 'shell', command: 'zsh' }, { id: 'fine' }], seen, ['fine']);
    assert.deepEqual([b.started, b.dead, b.unreachable], [[], [], ['lost', 'shell']]);
    for (const id of ['lost', 'shell']) {
      assert.equal(b.stored.get(id)!.status, 'running');
      assert.equal(b.terminal.get(id), `\r\n${UNREACHABLE}\r\n`);
    }
    assert.equal(b.terminal.has('fine'), false);
  }
});

test('a session that was just being created is stored as running, so that Stop and Rerun can answer', async t => {
  const b = await start(t, [{ id: 'lost', status: 'pending' }], { ...NONE, unsure: 'x' });
  assert.equal(b.stored.get('lost')!.status, 'running');
});

test('an agent that ran without tmux ended with the ftown before, so it starts again', async t => {
  const b = await start(t, [{ id: 'direct', runtime: 'direct' }, { id: 'lost' }], { ...NONE, unsure: 'x' });
  assert.deepEqual([b.started, b.unreachable], [['direct'], ['lost']]);
});

test('an agent in another server holds back only itself', async t => {
  const b = await start(t, [{ id: 'there' }, { id: 'ended' }, { id: 'shell', shellType: 'shell', command: 'zsh' }], { here: set(), elsewhere: set('there') });
  assert.deepEqual([b.started, b.unreachable, b.dead], [['ended'], ['there'], ['shell']]);
});

test('what ftown cannot reach does not hold up an update, but does again once it has a program here', async t => {
  const b = await start(t, [{ id: 'lost' }], { ...NONE, unsure: 'x' }), live = [{ id: 'lost' }, { id: 'direct', runtime: 'direct' as const }, { id: 'tmux' }];
  assert.equal(endWithBridge(live, set('tmux', 'direct'), b.set, b.runner), 1);
  assert.equal(endWithBridge(live, set('tmux'), set(), b.runner), 2);
  b.started.push('lost');
  assert.equal(endWithBridge(live, set('tmux', 'direct'), b.set, b.runner), 2);
});
