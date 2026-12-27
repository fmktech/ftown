// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceDashboard } from '@/lib/pq/workspace-dashboard';
import { BridgeConnectionDialog, ConnectedWorkspace } from './ConnectedWorkspace';
import { openDeviceSession, type OpenedSession } from '@/lib/pq/workspace-connection';

vi.mock('@/components/Dashboard', () => ({ Dashboard: ({ notice }: { notice: ReactNode }) => <>{notice}<textarea aria-label="Message" /></> }));
vi.mock('@/lib/pq/workspace-connection', async actual => ({ ...await actual<typeof import('@/lib/pq/workspace-connection')>(), openDeviceSession: vi.fn(() => new Promise(() => {})) }));
vi.mock('./InviteDevice', () => ({ InviteDevice: () => null }));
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
    expect(openDeviceSession).toHaveBeenCalledTimes(id === 'air' ? 0 : 1);
    expect(onClose).toHaveBeenCalledTimes(id === 'air' ? 1 : 0);
    expect(controller.signal.aborted).toBe(id !== 'air');
    expect(opened.current).toBeUndefined();
    cleanup();
  }
});

it('says that there is no internet, and whether computers on this network can be reached', async () => {
  vi.useFakeTimers();
  let computers = [{ online: true }, { online: false }];
  const listeners = new Set<() => void>();
  const workspace = { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, snapshot: () => computers,
    getRoster: () => null, device: { workspaceId: 'w', endpoint: { endpoint: { id: 'e' } } } } as unknown as WorkspaceDashboard;
  const internet = (there: boolean) => act(() => { web.silent = !there; for (const fn of web.tell) fn(); });
  render(<ConnectedWorkspace workspace={workspace} onDisconnect={vi.fn()} />);
  expect(screen.queryByRole('status')).toBeNull();
  internet(false);
  expect(screen.getByRole('status').textContent).toBe('No internet. Computers on this network stay reachable.');
  internet(true);
  expect(screen.queryByRole('status')).toBeNull();
  internet(false);
  act(() => { computers = [{ online: false }, { online: false }]; for (const fn of listeners) fn(); });
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(screen.getByRole('status').textContent).toBe('No internet, and no computer on this network answers. ftown keeps trying.');
});
