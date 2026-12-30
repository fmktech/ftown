// @vitest-environment jsdom
import { noteLocalTry } from '@/lib/pq/local-dial';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { WorkspaceSnapshot } from '../../../../../bridge/src/workspace/pq/ledger-core';
import { PqWorkspace } from './PqWorkspace';
import { refreshDeviceRoster, rosterAwaited } from '@/lib/pq/workspace-connection';
import { loadRoster } from '@/lib/pq/ledger-store';
import { WasmLoadError } from '@/lib/pq/wasm';
import { deleteDevice, listDevices, loadDevice } from '@/lib/pq/device-store';
import { SavedDataError } from '@/lib/account-storage';
import { StorageSilentError } from '@/lib/storage-wait';
import { startGuardScript, type StartGuard } from '@/lib/start-guard';

// The map is the first page: its code is asked for as soon as the page is there.
beforeAll(async () => { await import('@/components/map'); }, 60_000);

const device = { workspaceId: 'workspace', key: 'w', state: 'enrolled', label: 'Browser' };
function roster(labels: string[], revision: number) {
  return { workspaceId: device.workspaceId, generation: 1, revision, head: String(revision),
    members: labels.map(label => ({ role: 'bridge', bridgeId: label, id: label, label, rendezvousGrantDigest: label === 'Mac Studio' ? undefined : label })) } as WorkspaceSnapshot;
}
const held = vi.hoisted(() => ({ workspace: {} as Record<string, unknown> }));
const web = vi.hoisted(() => ({ silent: false, back: () => {} }));
vi.mock('@/lib/pq/web-reach', () => ({ askWeb: async () => {}, webSilent: () => web.silent, webTrouble: () => web.silent, onWebReach: () => () => {}, onWebBack: (listener: () => void) => { web.back = listener; return () => {}; } }));
const line = vi.hoisted(() => ({ quiet: vi.fn(async (_signal: AbortSignal): Promise<string> => 'ended'), reader: vi.fn(async () => () => null) }));
vi.mock('jsqr', () => { line.reader(); return { default: () => null }; });
vi.mock('./ConnectedWorkspace', () => ({ BridgeConnectionDialog: ({ onCancel, onConnected, member, opened }: { onCancel(): void; onConnected(workspace: unknown): void; member: { id: string }; opened: { current?: unknown } }) => <dialog open aria-label={`${member.id} ${opened.current ? 'open already' : 'to connect'}`}><button onClick={onCancel}>Cancel</button><button onClick={() => onConnected({ connectAvailable() {}, updateRoster() {}, dispose() {}, hasOpenSession: () => false, terminals: { quiet: line.quiet }, ...held.workspace })}>Connected</button></dialog>, ConnectedWorkspace: ({ onDisconnect }: { onDisconnect(): void }) => <button onClick={onDisconnect}>Disconnect</button> }));
vi.mock('@/lib/pq/device-store', () => ({ listDevices: vi.fn(async () => [{ ok: true, device }]), loadDevice: vi.fn(), deleteDevice: vi.fn(async () => {}) }));
vi.mock('@/lib/pq/wasm', async original => ({ ...await original<object>(), loadPageWasm: async () => ({}) }));
vi.mock('@/lib/pq/ledger-store', () => ({ loadRoster: vi.fn(async () => roster(['Laptop', 'Desktop', 'Server'], 1)) }));
const tabs = vi.hoisted(() => ({ connected: vi.fn(async (_workspace: string) => 0), hold: vi.fn((_workspace: string) => () => {}) }));
vi.mock('@/lib/pq/open-tabs', async actual => { const real = await actual<typeof import('@/lib/pq/open-tabs')>();
  return { ...real, connectedTabs: tabs.connected, holdTab: tabs.hold, onTabClosed: (id: string, closed: () => void, before?: number) => real.onTabClosed(id, closed, before, tabs.connected) }; });
vi.mock('@/lib/pq/workspace-connection', () => ({ refreshDeviceRoster: vi.fn(), rosterAwaited: vi.fn(() => false), AUTHORITATIVE_ROSTER_ERRORS: new Set(['InactiveWorkspaceDevice', 'RosterQuarantinedError']) }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete window.__ftownStart; });

it('opens a reachable bridge when connectivity returns and respects cancellation on later roster refreshes', async () => {
  const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
  vi.mocked(refreshDeviceRoster).mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop', 'Desktop', 'Server', 'Mac Studio'], 2), 'Laptop'); enter?.('Laptop'); return true; });
  render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  await screen.findByRole('button', { name: 'Laptop' });
  expect(refreshDeviceRoster).not.toHaveBeenCalled();
  online.mockReturnValue(true);
  await act(async () => { fireEvent(window, new Event('online')); });
  expect(await screen.findByText('Mac Studio · Private network only')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Mac Studio/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await act(async () => { fireEvent(window, new Event('pageshow')); });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the roster on a transient refresh failure and re-enters after a later success', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockRejectedValueOnce(new Error('relay unreachable'))
      .mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop', 'Desktop', 'Server'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    expect(await screen.findByText('Connecting to your computers…')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Laptop' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('tears down only on an authoritative revocation', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  const revoked = Object.assign(new Error('This workspace enrollment is no longer active'), { name: 'InactiveWorkspaceDevice' });
  vi.mocked(refreshDeviceRoster).mockReset().mockRejectedValue(revoked);
  render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  expect((await screen.findByRole('alert')).textContent).toContain('no longer active');
});

it('spaces roster refreshes so app switches and the periodic check stay rare', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop', 'Desktop', 'Server'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    await screen.findByRole('button', { name: 'Laptop' });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i++) {
      await act(async () => { fireEvent(document, new Event('visibilitychange')); fireEvent(window, new Event('pageshow')); await vi.advanceTimersByTimeAsync(20_000); });
    }
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60_000); });
    // Without an open bridge session: at most one broker refresh per 20 minutes.
    expect(vi.mocked(refreshDeviceRoster).mock.calls.length).toBeLessThanOrEqual(4);
  } finally { vi.useRealTimers(); }
});

it('a round the computers left unanswered is repeated after a minute over the open connection, and never leads to the broker', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const answers: unknown[] = [], asked = vi.fn(async () => answers.length ? answers.shift() : 'later');
  held.workspace = { hasOpenSession: () => true, rosterFromOpenSession: asked };
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connected' }));
    expect(await screen.findByRole('button', { name: 'Disconnect' })).toBeTruthy();
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await pass(5 * 60_000 + 500); expect(asked).toHaveBeenCalledTimes(1);
    await pass(50_000); expect(asked).toHaveBeenCalledTimes(1);
    await pass(15_000); expect(asked).toHaveBeenCalledTimes(2);
    answers.push(roster(['Laptop'], 2));
    await pass(61_000); expect(asked).toHaveBeenCalledTimes(3); // answered: every five minutes again
    await pass(4 * 60_000 - 5_000); expect(asked.mock.calls.length).toBeLessThanOrEqual(4);
    await pass(30 * 60_000); // far beyond the 20 minutes after which the broker is asked
    expect(asked.mock.calls.length).toBeGreaterThan(20);
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(1);
  } finally { held.workspace = {}; vi.useRealTimers(); }
});

/** Adds `late.ms` to what the page reads as the time, and leaves the timers where they are: a callback that runs late. */
function lateClock() {
  const late = { ms: 0 }, clock = Date.now.bind(Date);
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock() + late.ms);
  return { late, restore: () => spy.mockRestore() };
}
const passes = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const comesBack = () => act(async () => { fireEvent(document, new Event('visibilitychange')); fireEvent(window, new Event('pageshow')); });

it('asks an open computer every five minutes, also after a check that ran late, and not on a return before that', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { late, restore } = lateClock(), asked = vi.fn(async () => roster(['Laptop'], 2));
  held.workspace = { hasOpenSession: () => true, rosterFromOpenSession: asked };
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connected' }));
    expect(await screen.findByRole('button', { name: 'Disconnect' })).toBeTruthy();
    late.ms = 20;
    await passes(5 * 60_000 + 500); expect(asked).toHaveBeenCalledTimes(1);
    late.ms = 0;
    await passes(5 * 60_000); expect(asked).toHaveBeenCalledTimes(2);
    await passes(4 * 60_000 + 55_000); await comesBack(); expect(asked).toHaveBeenCalledTimes(2);
    await passes(6_000); expect(asked).toHaveBeenCalledTimes(3);
  } finally { held.workspace = {}; restore(); vi.useRealTimers(); }
});

it('asks over the relay every twenty minutes, however long the open computers were waited for before', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { late, restore } = lateClock();
  let wait = 0;
  held.workspace = { hasOpenSession: () => true, rosterFromOpenSession: async () => { if (wait) await new Promise(done => setTimeout(done, wait)); return undefined; } };
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connected' }));
    expect(await screen.findByRole('button', { name: 'Disconnect' })).toBeTruthy();
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(1);
    await passes(19 * 60_000); expect(refreshDeviceRoster).toHaveBeenCalledTimes(1);
    wait = 4_000; late.ms = 20;
    await passes(70_000); expect(refreshDeviceRoster).toHaveBeenCalledTimes(2);
    wait = 0; late.ms = 0;
    await passes(19 * 60_000); expect(refreshDeviceRoster).toHaveBeenCalledTimes(2);
    await passes(60_000); expect(refreshDeviceRoster).toHaveBeenCalledTimes(3);
  } finally { held.workspace = {}; restore(); vi.useRealTimers(); }
});

it('without an open computer it asks again after twenty minutes, also when the first time was late, and not on a return before that', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { late, restore } = lateClock();
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    late.ms = 20;
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    await screen.findByRole('button', { name: 'Laptop' });
    await passes(500); expect(refreshDeviceRoster).toHaveBeenCalledTimes(1);
    late.ms = 0;
    await passes(19 * 60_000 + 55_000); await comesBack(); expect(refreshDeviceRoster).toHaveBeenCalledTimes(1);
    await passes(6_000); expect(refreshDeviceRoster).toHaveBeenCalledTimes(2);
  } finally { restore(); vi.useRealTimers(); }
});

it('says that it opens while the storage of the device has not answered', async () => {
  vi.mocked(listDevices).mockReturnValueOnce(new Promise(() => {}));
  render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  expect(screen.getByRole('status').textContent).toBe('Opening…');
});

it('reloads for a storage that stays silent, but not over an invitation with a half typed name', async () => {
  const page = { note: vi.fn(), recover: vi.fn(), show: vi.fn(), step: vi.fn() };
  window.__ftownStart = page as unknown as StartGuard;
  vi.mocked(listDevices).mockRejectedValueOnce(new StorageSilentError());
  const { unmount } = render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  await vi.waitFor(() => expect(page.recover).toHaveBeenCalledWith('storage'));
  expect(screen.queryByText('Opening…')).toBeNull();
  unmount();
  page.recover.mockClear();
  vi.mocked(loadDevice).mockRejectedValueOnce(new StorageSilentError());
  render(<PqWorkspace savedGateway={false} invitation={{ workspaceId: 'workspace', inviteId: 'i' } as never} onInvitation={vi.fn()} />);
  await vi.waitFor(() => expect(page.show).toHaveBeenCalledWith('storage'));
  expect(page.recover).not.toHaveBeenCalled();
});

it('a part of the app that does not arrive is asked for until it is there, and nobody is told to pair this browser', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let hidden = false; const looks = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  // The real guard: the app runs, so it no longer acts by itself.
  new Function(startGuardScript('build'))(); window.__ftownStart!.started(); const note = vi.spyOn(window.__ftownStart!, 'note');
  try {
    vi.mocked(listDevices).mockClear().mockRejectedValue(new WasmLoadError('no network'));
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    await act(() => vi.advanceTimersByTimeAsync(180_000));
    // After 1, 3 and 6 s, then every 10 s.
    expect(listDevices).toHaveBeenCalledTimes(21); expect(note).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toBe('Opening…'); expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy(); expect(screen.queryByText(/Scan an invitation/)).toBeNull();
    hidden = true; await act(() => vi.advanceTimersByTimeAsync(120_000)); expect(listDevices).toHaveBeenCalledTimes(21);
    hidden = false; await act(async () => { fireEvent(document, new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(10); }); expect(listDevices).toHaveBeenCalledTimes(22);
    vi.mocked(listDevices).mockResolvedValue([{ ok: true, device }] as never);
    await act(async () => { fireEvent(window, new Event('online')); await vi.advanceTimersByTimeAsync(10); });
    expect(listDevices).toHaveBeenCalledTimes(23); expect(screen.getByRole('button', { name: 'Laptop' })).toBeTruthy();
  } finally { looks.mockRestore(); vi.mocked(listDevices).mockReset().mockResolvedValue([{ ok: true, device }] as never); delete window.__ftownStart; vi.useRealTimers(); }
});

it('ends its tries with a sentence and a button when no computer answers, and goes on when one does', async () => {
  const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockResolvedValue(false);
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    expect(await screen.findByText('Connecting to your computers…')).toBeTruthy();
    for (const delay of [2_000, 5_000, 15_000]) await act(() => vi.advanceTimersByTimeAsync(delay));
    // One hosted request per computer and try: the tries stay few.
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(4);
    expect(screen.getByRole('status').textContent).toMatch(/No computer answered/);
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Laptop' })).toBeTruthy();
    online.mockReturnValue(false);
    await act(async () => { fireEvent(document, new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(20 * 60_000); });
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(4);
    online.mockReturnValue(true);
    vi.mocked(refreshDeviceRoster).mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    await act(async () => { fireEvent(window, new Event('online')); });
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.queryByText(/No computer answered/)).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('without internet it says so, and how far the way over the own network came for each computer', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true }); web.silent = true;
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async () => { noteLocalTry('Laptop', 'no-answer'); return false; });
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    await screen.findByText('Connecting to your computers…');
    for (const delay of [2_000, 5_000, 15_000]) await act(() => vi.advanceTimersByTimeAsync(delay));
    expect(screen.getByRole('status').textContent).toBe('No internet, and no computer on this network answers. ftown keeps trying.');
    expect(screen.getByText('Connection details')).toBeTruthy();
    expect(screen.getByText(/^Laptop\. Over this network: the computer did not answer at its address \(/)).toBeTruthy();
  } finally { web.silent = false; vi.useRealTimers(); }
});

it('says that a newer list of computers is loading, asks until it is there, and opens nothing before', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, _publish, _enter, loading) => { vi.mocked(rosterAwaited).mockReturnValue(true); loading!(); return false; });
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    expect(await screen.findByText('Loading the list of your computers…')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Laptop' }) as HTMLButtonElement).disabled).toBe(true);
    for (const delay of [2_000, 5_000, 15_000, 30_000, 30_000]) await act(() => vi.advanceTimersByTimeAsync(delay));
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(6);
    expect(screen.getByRole('status').textContent).toBe('Loading the list of your computers…');
    // Back on the page it is asked for at once.
    await act(async () => { fireEvent(window, new Event('pageshow')); });
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(7);
    vi.mocked(rosterAwaited).mockReturnValue(false);
    vi.mocked(refreshDeviceRoster).mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.queryByText('Loading the list of your computers…')).toBeNull();
  } finally { vi.mocked(rosterAwaited).mockReturnValue(false); vi.useRealTimers(); }
});

it('does not reload by itself once an invitation can be pasted next to the list', async () => {
  const page = { note: vi.fn(), recover: vi.fn(), show: vi.fn(), step: vi.fn() };
  window.__ftownStart = page as unknown as StartGuard;
  vi.mocked(loadRoster).mockRejectedValueOnce(new StorageSilentError());
  render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  await vi.waitFor(() => expect(page.show).toHaveBeenCalledWith('storage'));
  expect(page.recover).not.toHaveBeenCalled();
});

it('says that the device is offline only while it is', async () => {
  const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
  render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  online.mockReturnValue(false);
  await act(async () => { fireEvent(document, new Event('visibilitychange')); });
  expect(screen.getByRole('status').textContent).toMatch(/This device is offline/);
  online.mockReturnValue(true);
  await act(async () => { fireEvent(window, new Event('online')); });
  expect(screen.queryByRole('status')).toBeNull();
  // The answer from before is still fresh.
  expect(refreshDeviceRoster).toHaveBeenCalledTimes(1);
});

it('goes on with the session of the computer that answered first, and with one only', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  const session = (id: string) => ({ connection: { id }, controller: new AbortController() }) as never as { controller: AbortController };
  const first = session('Laptop'), second = session('Desktop'), taken: boolean[] = [];
  vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => {
    publish(roster(['Laptop', 'Desktop', 'Server'], 2), 'Laptop');
    taken.push(enter!('Laptop', first as never), enter!('Desktop', second as never));
    return true;
  });
  const page = render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  expect(await screen.findByRole('dialog', { name: 'Laptop open already' })).toBeTruthy();
  expect(taken).toEqual([true, false]);
  expect(first.controller.signal.aborted).toBe(false);
  page.unmount();
  expect(first.controller.signal.aborted).toBe(true); // the dialog here is a stand-in and took nothing
});

it('leaves a computer that somebody has picked meanwhile alone', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  let go: (() => void) | undefined; const taken: boolean[] = [];
  vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => {
    await new Promise<void>(resolve => { go = resolve; });
    publish(roster(['Laptop', 'Desktop', 'Server'], 2), 'Laptop'); taken.push(enter!('Laptop', { controller: new AbortController() } as never));
    return true;
  });
  render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  const button = await screen.findByRole('button', { name: 'Desktop' });
  // The button can be there a moment before the page asks the computers.
  await vi.waitFor(() => expect(go).toBeTruthy());
  fireEvent.click(button);
  await act(async () => { go!(); });
  expect(taken).toEqual([false]);
  expect(screen.getByRole('dialog', { name: 'Desktop to connect' })).toBeTruthy();
});

it('a start page that has given up goes on by itself when the internet is back, also when that comes during a try', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const go = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockResolvedValue(false);
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    await screen.findByText('Connecting to your computers…');
    for (const delay of [2_000, 5_000, 15_000]) await go(delay);
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(4); await go(120_000); expect(refreshDeviceRoster).toHaveBeenCalledTimes(4);
    let end = (_: boolean) => {};
    vi.mocked(refreshDeviceRoster).mockReturnValueOnce(new Promise(resolve => { end = resolve; }));
    await act(async () => web.back()); expect(refreshDeviceRoster).toHaveBeenCalledTimes(5);
    await act(async () => web.back()); expect(refreshDeviceRoster).toHaveBeenCalledTimes(5);
    vi.mocked(refreshDeviceRoster).mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    await act(async () => { end(false); await vi.advanceTimersByTimeAsync(0); });
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(6); expect(await screen.findByRole('dialog', { name: /^Laptop/ })).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it('without internet a start page goes on looking in the own network only, and says so', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true }); web.silent = true;
  const go = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); }), ways = () => vi.mocked(refreshDeviceRoster).mock.calls.map(call => call[5]);
  try {
    vi.mocked(refreshDeviceRoster).mockReset().mockResolvedValue(false);
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    await screen.findByText('Connecting to your computers…');
    for (const delay of [2_000, 5_000, 15_000]) await go(delay);
    expect(ways()).toEqual(['any', 'any', 'any', 'any']);
    await go(30_000); await go(30_000);
    expect(ways().slice(4)).toEqual(['local', 'local']); expect(screen.getByRole('status').textContent).toContain('ftown keeps trying');
    vi.mocked(refreshDeviceRoster).mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    await go(30_000); expect(await screen.findByRole('dialog', { name: /^Laptop/ })).toBeTruthy();
  } finally { web.silent = false; vi.useRealTimers(); }
});

const TOO_MANY = /open in too many tabs/;
it.each([
  ['refused', 2, TOO_MANY], ['refused', 1, /No computer answered/], [false, 4, /No computer answered/],
] as const)('no way in: answer %s with %i other connected tabs says %s', async (answer, others, text) => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    tabs.connected.mockResolvedValue(others); tabs.hold.mockClear();
    vi.mocked(refreshDeviceRoster).mockReset().mockResolvedValue(answer);
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    await vi.waitFor(() => expect(refreshDeviceRoster).toHaveBeenCalledOnce());
    for (const delay of [2_000, 5_000, 15_000]) await act(() => vi.advanceTimersByTimeAsync(delay));
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(4);
    expect(screen.getByRole('status').textContent).toMatch(text);
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(tabs.hold).not.toHaveBeenCalled(); // this tab is not connected
  } finally { vi.useRealTimers(); tabs.connected.mockResolvedValue(0); }
});

it('counts as a connected tab from the connection to its end', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  const free = vi.fn(); tabs.hold.mockReset().mockReturnValue(free);
  vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
  render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  const connected = await screen.findByRole('button', { name: 'Connected' });
  expect(tabs.hold).not.toHaveBeenCalled();
  fireEvent.click(connected);
  const leave = await screen.findByRole('button', { name: 'Disconnect' });
  expect(tabs.hold.mock.calls).toEqual([['workspace']]); expect(free).not.toHaveBeenCalled();
  fireEvent.click(leave);
  await vi.waitFor(() => expect(free).toHaveBeenCalledOnce());
});

it('a tab too many opens by itself once another one is closed, and asks no computer until then', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    tabs.connected.mockResolvedValue(4);
    vi.mocked(refreshDeviceRoster).mockReset().mockResolvedValue('refused');
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    await vi.waitFor(() => expect(refreshDeviceRoster).toHaveBeenCalledOnce());
    for (const delay of [2_000, 5_000, 15_000]) await act(() => vi.advanceTimersByTimeAsync(delay));
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
    expect(screen.getByRole('status').textContent).toMatch(TOO_MANY);
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(4);
    vi.mocked(refreshDeviceRoster).mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    tabs.connected.mockResolvedValue(3);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(5);
    expect(screen.queryByText(TOO_MANY)).toBeNull();
  } finally { vi.useRealTimers(); tabs.connected.mockResolvedValue(0); }
});

it('says after the first refusal that there are too many tabs, and goes on trying behind it', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    tabs.connected.mockResolvedValue(4);
    vi.mocked(refreshDeviceRoster).mockReset().mockResolvedValue('refused');
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    expect(await screen.findByText(TOO_MANY)).toBeTruthy();
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Connecting to your computers…')).toBeNull();
    // Another tab is closed before the tries are over: no wait for the next one.
    tabs.connected.mockResolvedValue(3);
    vi.mocked(refreshDeviceRoster).mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(refreshDeviceRoster).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole('dialog')).toBeTruthy();
  } finally { vi.useRealTimers(); tabs.connected.mockResolvedValue(0); }
});

it('two tabs wait: the one that was slower for the first place tries again for the next', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    tabs.connected.mockResolvedValue(4);
    vi.mocked(refreshDeviceRoster).mockReset().mockResolvedValue('refused');
    render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    expect(await screen.findByText(TOO_MANY)).toBeTruthy();
    // One is closed. This tab tries, but the other waiting tab was faster: four are connected again.
    tabs.connected.mockResolvedValueOnce(3).mockResolvedValue(4);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    for (const delay of [2_000, 5_000, 15_000]) await act(() => vi.advanceTimersByTimeAsync(delay));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByRole('status').textContent).toMatch(TOO_MANY);
    const before = vi.mocked(refreshDeviceRoster).mock.calls.length;
    tabs.connected.mockResolvedValue(3); // now one more is closed: there is a place
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(vi.mocked(refreshDeviceRoster).mock.calls.length).toBeGreaterThan(before);
  } finally { vi.useRealTimers(); tabs.connected.mockResolvedValue(0); }
});

it('loads the QR reader quietly once the workspace is open and its line is free, and stops asking when it is left', async () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
  const asked = new Promise<void>(resolve => { line.reader.mockImplementationOnce(async () => { resolve(); return () => null; }); });
  let free!: (end: string) => void; line.quiet.mockReset().mockImplementation(() => new Promise<string>(resolve => { free = resolve; }));
  vi.mocked(refreshDeviceRoster).mockReset().mockImplementation(async (_device, _signal, publish, enter) => { publish(roster(['Laptop'], 2), 'Laptop'); enter?.('Laptop'); return true; });
  try {
    const view = render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
    const connected = await screen.findByRole('button', { name: 'Connected' }); expect(line.quiet).not.toHaveBeenCalled();
    fireEvent.click(connected); await screen.findByRole('button', { name: 'Disconnect' });
    expect(line.quiet).toHaveBeenCalledTimes(1); await act(async () => { free('busy'); }); expect(line.quiet).toHaveBeenCalledTimes(2); expect(line.reader).not.toHaveBeenCalled();
    await act(async () => { free('quiet'); }); await asked; expect(line.reader).toHaveBeenCalledTimes(1); expect(line.quiet).toHaveBeenCalledTimes(2);
    const signal = line.quiet.mock.calls[0][0]; expect(signal.aborted).toBe(false); view.unmount(); expect(signal.aborted).toBe(true);
  } finally { line.quiet.mockReset().mockResolvedValue('ended'); }
});

it('asks before it removes the key of this installation, and hands on the answer about shared data', async () => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false); vi.spyOn(console, 'error').mockImplementation(() => undefined);
  render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  const ask = async () => fireEvent.click(await screen.findByRole('button', { name: 'Remove local enrollment', hidden: true }));
  const answer = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name, hidden: true })); });
  const said = vi.mocked(deleteDevice);
  await ask(); expect(screen.getByRole('dialog', { hidden: true }).textContent).toContain('boards, project lists, sessions and replies not sent yet');
  await answer('Cancel'); expect(said).not.toHaveBeenCalled(); expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
  await ask(); await answer('Clear'); expect(said.mock.calls).toEqual([['workspace', true]]);
  said.mockRejectedValueOnce(new SavedDataError());
  await ask(); fireEvent.click(screen.getByRole('checkbox', { hidden: true })); await answer('Clear'); expect(said.mock.calls[1]).toEqual(['workspace', false]);
  expect((await screen.findByRole('alert')).textContent).toContain('could not be cleared');
  await ask(); await answer('Clear'); expect(said).toHaveBeenCalledTimes(3); // the way to try again is still there
});
