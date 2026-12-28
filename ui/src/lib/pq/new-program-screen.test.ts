import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InputWriters } from '../../../../bridge/src/direct-transport/input-writers';
import type { TerminalDataHandlers } from '../direct-transport/contract';
import { PeerInputs } from '../direct-transport/peer-inputs';
import { WorkspaceTerminalTransport } from './workspace-terminal-transport';

/** A program is started again: which screen the person typed on decides whether the text follows by itself. */
const S = 'session';
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

async function typedOn(which: 'old' | 'new'): Promise<{ got: string[]; waiting: number }> {
  let start = 1, screen = 'OLD', handlers!: TerminalDataHandlers, waiting = 0;
  const got: string[] = [], line = {};
  const computer = new InputWriters({ write: (_id, data) => { got.push(`${start}:${data}`); return true; }, startOf: () => start });
  const page: PeerInputs = new PeerInputs(answer => { setTimeout(answer, 1); }, message => {
    if (message.kind === 'attach') {
      const written = computer.attach(line, 'device', message);
      queueMicrotask(() => { if (written) page.message(written); setTimeout(() => { screen = start === 1 ? 'OLD' : 'NEW'; handlers.onScreen(screen); }, 5); });
    }
    if (message.kind === 'input') { const written = computer.input(line, 'device', message); if (written) queueMicrotask(() => page.message(written)); }
  });
  page.message({ kind: 'capabilities', commands: false, numberedInput: true, outputConfirms: true });
  const bridge = { subscribeTerminal: (_session: string, _bridge: string, to: TerminalDataHandlers) => { handlers = to; page.attach(S, to); return () => {}; },
    sendInput: (_session: string, data: string, typed?: boolean) => page.input(S, data, typed), sendResize() {}, dispose() {}, getMode: () => 'local', getFallbackReason: () => null,
    onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {}, getDirectlyReachableBridgeIds: () => ['a'], onDirectCommandBridgesChange: () => () => {} };
  const router = new WorkspaceTerminalTransport(); router.add('a', bridge as never);
  router.showTerminal(S, 'a', { screen: () => screen, drawn: done => done(), heldInput: held => { waiting = held?.characters ?? 0; }, unsent() {}, loading() {} });
  router.subscribeTerminal(S, 'a', { onScreen() {}, onOutput() {} });
  const later = (ms: number) => vi.advanceTimersByTimeAsync(ms), prints = async () => { screen = 'NEW'; handlers.onOutput('NEW'); await later(5); };
  await later(20); router.sendInput(S, 'one\r', true); await later(20);
  start = 2; const told = computer.startedAnew(line, S)!; page.message(told); computer.refusalRead(line, told);
  if (which === 'new') await prints();
  router.sendInput(S, 'two', true); router.sendInput(S, '\r', true); await later(5);
  if (which === 'old') await prints();
  await later(3000); const seen = { got, waiting }; router.dispose();
  return seen;
}

it('text typed on the new screen goes to the new program by itself', async () => {
  const { got, waiting } = await typedOn('new'); expect(got[0]).toBe('1:one\r');
  expect(got.slice(1).every(input => input.startsWith('2:'))).toBe(true); expect(got.slice(1).map(input => input.slice(2)).join('')).toBe('two\r'); expect(waiting).toBe(0);
});

it('text typed while the old screen still stood waits for the person', async () => {
  expect(await typedOn('old')).toEqual({ got: ['1:one\r'], waiting: 4 });
});
