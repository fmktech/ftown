// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceDashboard } from '@/lib/pq/workspace-dashboard';
import { ConnectedWorkspace } from './ConnectedWorkspace';

vi.mock('@/components/Dashboard', () => ({ Dashboard: ({ notice }: { notice: ReactNode }) => <>{notice}<textarea aria-label="Message" /></> }));
vi.mock('./InviteDevice', () => ({ InviteDevice: () => null }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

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
