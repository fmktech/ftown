import { expect, it, vi } from 'vitest';
import type { TerminalTransportApi } from '../direct-transport/contract';
import { WorkspaceTerminalTransport } from './workspace-terminal-transport';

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
