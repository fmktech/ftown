// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceComputer, WorkspaceDashboard } from '@/lib/pq/workspace-dashboard';
import { BridgeConnectionDialog, ConnectedWorkspace } from './ConnectedWorkspace';
import { openDeviceSession, type OpenedSession } from '@/lib/pq/workspace-connection';

vi.mock('@/components/Dashboard', () => ({ Dashboard: ({ notice, leaveLabel }: { notice: ReactNode; leaveLabel?: string }) => <>{notice}<textarea aria-label="Message" /><button>{leaveLabel}</button></> }));
vi.mock('@/lib/pq/workspace-connection', async actual => ({ ...await actual<typeof import('@/lib/pq/workspace-connection')>(), openDeviceSession: vi.fn(() => new Promise(() => {})) }));
vi.mock('./InviteDevice', () => ({ InviteDevice: () => null }));
const tabs = vi.hoisted(() => ({ connected: 0 }));
vi.mock('@/lib/pq/open-tabs', async actual => ({ ...await actual<typeof import('@/lib/pq/open-tabs')>(), connectedTabs: async () => tabs.connected }));
const web = vi.hoisted(() => ({ silent: false, tell: new Set<() => void>() }));
vi.mock('@/lib/pq/web-reach', () => ({ askWeb: vi.fn(async () => {}), webSilent: () => web.silent, onWebReach: (fn: () => void) => { web.tell.add(fn); return () => { web.tell.delete(fn); }; } }));
afterEach(() => { cleanup(); vi.useRealTimers(); web.silent = false; });

it('offers a reload after twenty seconds without any computer, and leaves the dashboard as it is', async () => {
  vi.useFakeTimers();
  let computers = [{ online: true }];
  const listeners = new Set<() => void>();
  const workspace = { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, snapshot: () => computers,
    getRoster: () => null, device: { workspaceId: 'w', endpoint: { endpoint: { id: 'e' } } } } as unknown as WorkspaceDashboard;
  const online = (value: boolean) => act(() => { computers = [{ online: value }]; for (const listener of listeners) listener(); });
  const wait = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));
  render(<ConnectedWorkspace workspace={workspace} onDisconnect={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Return to computers' })).toBeTruthy();
  const typed = screen.getByLabelText<HTMLTextAreaElement>('Message');
  typed.value = 'half a sentence';
  online(false); await wait(15); online(true); online(false); await wait(19);
  expect(screen.queryByRole('status')).toBeNull();
  await wait(1);
  expect(screen.getByRole('status').textContent).toMatch(/No computer answers/);
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(screen.getByLabelText('Message')).toBe(typed);
  expect(typed.value).toBe('half a sentence');
  online(true);
  expect(screen.queryByRole('status')).toBeNull();
});

it('goes on with an open session only for the computer it belongs to', async () => {
  HTMLDialogElement.prototype.showModal ??= () => {}; HTMLDialogElement.prototype.close ??= () => {};
  for (const id of ['air', 'studio']) {
    vi.mocked(openDeviceSession).mockClear();
    const controller = new AbortController(), onClose = vi.fn();
    const connection = { snapshot: { accounts: [] }, session: { onClose, onLocked() {}, unlockState: { unlocked: false } }, close() {} };
    const opened = { current: { bridgeId: 'air', connection, controller } as unknown as OpenedSession };
    render(<BridgeConnectionDialog device={{ workspaceId: 'w' } as never} member={{ id, label: id } as never} opened={opened} onConnected={vi.fn()} onCancel={vi.fn()} />);
    await act(async () => {});
    // What is done in it does not count against the agent that the map waits for (lib/person.ts).
    expect(document.querySelector('dialog')!.dataset.beside).toBe('');
    expect(openDeviceSession).toHaveBeenCalledTimes(id === 'air' ? 0 : 1);
    expect(onClose).toHaveBeenCalledTimes(id === 'air' ? 1 : 0);
    expect(controller.signal.aborted).toBe(id !== 'air');
    expect(opened.current).toBeUndefined();
    cleanup();
  }
});

it('says that there is no internet, and whether computers on this network can be reached', async () => {
  vi.useFakeTimers();
  let computers: Partial<WorkspaceComputer>[] = [{ label: 'New', online: true, nearby: true }, { label: 'Asleep', online: false, nearby: true }];
  const listeners = new Set<() => void>();
  const workspace = { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, snapshot: () => computers,
    getRoster: () => null, device: { workspaceId: 'w', endpoint: { endpoint: { id: 'e' } } } } as unknown as WorkspaceDashboard;
  const internet = (there: boolean) => act(() => { web.silent = !there; for (const fn of web.tell) fn(); });
  render(<ConnectedWorkspace workspace={workspace} onDisconnect={vi.fn()} />);
  expect(screen.queryByRole('status')).toBeNull();
  internet(false);
  expect(screen.getByRole('status').textContent).toBe('No internet. Computers on this network stay reachable.');
  const show = (next: typeof computers) => act(() => { computers = next; for (const fn of listeners) fn(); });
  const old = { label: 'Old', online: true, nearby: false };
  show([...computers, old]);
  expect(screen.getByRole('status').textContent).toBe('No internet. Only these stay reachable, if they are on this network: New, Asleep.');
  show([old, { label: 'Asleep', online: false, nearby: true }]);
  expect(screen.getByRole('status').textContent).toBe('No internet. Only these stay reachable, if they are on this network: Asleep.');
  show([old]);
  expect(screen.getByRole('status').textContent).toBe('No internet. ftown does not know yet how to reach your computers over this network.');
  internet(true);
  expect(screen.queryByRole('status')).toBeNull();
  internet(false);
  show([{ online: false, localTry: { at: 1, step: 'no-answer' } }, { online: false, localTry: { at: 1, step: 'no-address' } }]);
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(screen.getByRole('status').textContent).toBe('No internet, and no computer on this network answers. ftown keeps trying.');
  show([{ online: false, localTry: { at: 1, step: 'no-address' } }, { online: false }]); // nobody was asked
  expect(screen.getByRole('status').textContent).toBe('No internet. ftown does not know yet how to reach your computers over this network. It keeps trying.');
});

const TOO_MANY = 'ftown is open in too many tabs of this browser. Close one, then try again.', OTHERWISE = 'Could not connect to this computer. Try again.';
it.each([
  // From the dashboard this tab is a connected one itself, from the start page it is not.
  ['the dashboard', 'Session refused: unknown', 3, TOO_MANY], ['the dashboard', 'Session refused: unknown', 2, OTHERWISE],
  ['the start page', 'Session refused: unknown', 2, TOO_MANY], ['the start page', 'Session refused: unknown', 1, OTHERWISE],
  ['the dashboard', 'Carrier closed', 9, OTHERWISE],
])('the dialog of a computer, from %s: "%s" with %i connected tabs', async (from, message, connected, text) => {
  tabs.connected = connected;
  vi.mocked(openDeviceSession).mockRejectedValueOnce(new Error(message));
  const workspace = from === 'the dashboard' ? { reserveConnection: () => true } as unknown as WorkspaceDashboard : undefined;
  render(<BridgeConnectionDialog device={{ workspaceId: 'w' } as never} member={{ id: 'air', label: 'air' } as never} workspace={workspace} onConnected={vi.fn()} onCancel={vi.fn()} />);
  expect((await screen.findByRole('alert', { hidden: true })).textContent).toBe(text);
  expect(screen.getByRole('button', { name: 'Retry', hidden: true })).toBeTruthy();
});
