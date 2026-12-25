import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalTransportApi } from '../direct-transport/contract';
import { HANDOVER_MS, WorkspaceTerminalTransport } from './workspace-terminal-transport';

function connectedBridge(id: string) {
  const detach = vi.fn();
  return {
    subscribeTerminal: vi.fn<TerminalTransportApi['subscribeTerminal']>(() => detach),
    sendInput: vi.fn(), sendResize: vi.fn(), dispose: vi.fn(),
    getMode: () => 'local' as const, getFallbackReason: () => null,
    onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {},
    getDirectlyReachableBridgeIds: () => [id],
    onDirectCommandBridgesChange(cb) { cb([id]); return () => {}; },
  } satisfies TerminalTransportApi;
}

it('restores the selected owner after loss without sending stale input or interrupting a sibling', () => {
  const router = new WorkspaceTerminalTransport();
  const a = connectedBridge('a'), b = connectedBridge('b'), replacement = connectedBridge('a');
  const screen = { onScreen: vi.fn(), onOutput: vi.fn() };
  const mode = vi.fn(), commands = vi.fn(), reachability = vi.fn();
  router.onModeChange(mode);
  router.onDirectCommandBridgesChange(commands);
  router.onBridgeReachabilityChange(reachability);
  const cancelA = router.subscribeTerminal('selected', 'a', screen);
  router.add('a', a);
  router.add('b', b);
  router.subscribeTerminal('sibling', 'b', screen);
  const oldScreen = a.subscribeTerminal.mock.calls[0][2];
  router.remove('a');
  router.sendInput('selected', 'offline');
  router.sendInput('sibling', 'ok');
  expect(b.sendInput.mock.calls).toEqual([['sibling', 'ok']]);
  expect(a.sendInput).not.toHaveBeenCalled();
  expect(router.getMode('selected')).toBe('unavailable');
  expect(mode).toHaveBeenLastCalledWith('selected', 'unavailable');
  expect(router.getDirectlyReachableBridgeIds()).toEqual(['b']);
  expect(commands).toHaveBeenLastCalledWith(['b']);
  expect(reachability).toHaveBeenLastCalledWith('a', false);

  router.add('a', replacement);
  oldScreen.onScreen('retired');
  replacement.subscribeTerminal.mock.calls[0][2].onScreen('restored');
  expect(screen.onScreen.mock.calls).toEqual([['restored']]);
  expect(mode).toHaveBeenLastCalledWith('selected', 'local');
  router.sendResize('selected', 90, 30);
  expect(replacement.sendResize.mock.calls).toEqual([['selected', 90, 30]]);
  expect(b.subscribeTerminal).toHaveBeenCalledTimes(1);

  router.subscribeTerminal('selected', 'b', screen);
  cancelA(); // Cleanup from a prior mount with the same session ID.
  router.sendInput('selected', 'new owner');
  expect(b.sendInput).toHaveBeenLastCalledWith('selected', 'new owner');
  expect(replacement.sendInput).not.toHaveBeenCalled();
  router.dispose();
  router.sendInput('selected', 'after disposal');
  expect(b.sendInput).toHaveBeenCalledTimes(2);
  for (const child of [a, b, replacement]) expect(child.dispose).toHaveBeenCalledTimes(1);
});

describe('a planned change of connection', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function planned() {
    const router = new WorkspaceTerminalTransport(), settled = Promise.withResolvers<boolean>(), wire: string[] = [];
    const bridge = (name: string) => {
      let mode: 'connecting' | 'local' = name === 'old' ? 'local' : 'connecting', changed: (id: string, mode: 'local') => void = () => {};
      return { ...connectedBridge('a'), sendInput: vi.fn((_id: string, data: string) => { wire.push(`${name} ${data}`); }), getMode: () => mode,
        onModeChange: (cb: typeof changed) => { changed = cb; return () => {}; }, attached: () => { mode = 'local'; changed('s', 'local'); } };
    };
    const old = { ...bridge('old'), inputSettled: () => settled.promise }, next = bridge('new');
    router.add('a', old); router.subscribeTerminal('s', 'a', { onScreen() {}, onOutput() {} });
    const change = vi.fn(() => router.add('a', next));
    return { router, settled, wire, old, next, bridge, change, type: (...input: string[]) => { for (const data of input) router.sendInput('s', data); } };
  }

  it('sends each input once and in order: first over the old connection, then over the new one', async () => {
    const c = planned();
    c.type('1');
    const done = c.router.handover('a', c.change), pieces = ['p'.repeat(100_000), 'q'.repeat(100_000), 'r'];
    c.type('2', ...pieces, '\x03', '3');
    await vi.advanceTimersByTimeAsync(1_000); expect(c.change).not.toHaveBeenCalled();
    c.settled.resolve(true); await done;
    c.type('4'); // the new terminal is still attaching
    expect(c.wire).toEqual(['old 1']);
    c.next.attached(); c.type('5');
    const all = ['old 1', 'new 2', ...pieces.map(piece => `new ${piece}`), 'new \x03', 'new 3', 'new 4', 'new 5']; // Ctrl-C at its place, at the same moment
    expect(c.wire).toEqual(all);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.wire).toEqual(all);
    c.router.dispose();
  });

  it.each([
    ['the old connection ends unconfirmed', async (c: ReturnType<typeof planned>) => { c.settled.resolve(false); await vi.advanceTimersByTimeAsync(1); }],
    ['the old connection never confirms', async () => { await vi.advanceTimersByTimeAsync(HANDOVER_MS); }],
    ['the new terminal does not attach in time', async (c: ReturnType<typeof planned>) => { c.settled.resolve(true); await vi.advanceTimersByTimeAsync(HANDOVER_MS); }],
    ['the new connection is gone before it was used', async (c: ReturnType<typeof planned>) => { c.change.mockImplementation(() => {}); c.settled.resolve(true); await vi.advanceTimersByTimeAsync(1); }],
    ['the new connection fails and another one follows', async (c: ReturnType<typeof planned>) => { c.settled.resolve(true); await vi.advanceTimersByTimeAsync(1); const third = c.bridge('third'); c.router.add('a', third); third.attached(); }],
  ] as const)('drops held input and never sends it later when %s', async (_name, fail) => {
    const c = planned();
    const done = c.router.handover('a', c.change);
    c.type('x', 'paste');
    await fail(c); await done;
    c.next.attached();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.wire).toEqual([]);
    c.type('y'); expect(c.wire).toHaveLength(1); // later input is normal again
    c.router.dispose();
  });

  it('holds nothing when a connection is lost instead of changed', () => {
    const c = planned();
    c.router.remove('a'); c.type('x');
    c.router.add('a', c.next); c.next.attached();
    expect(c.wire).toEqual([]);
    c.router.dispose();
  });
});
