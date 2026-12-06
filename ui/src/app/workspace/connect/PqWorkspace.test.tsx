// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceSnapshot } from '../../../../../bridge/src/workspace/pq/ledger-core';
import { PqWorkspace } from './PqWorkspace';
import { refreshDeviceRoster } from '@/lib/pq/workspace-connection';

const device = { workspaceId: 'workspace', key: 'w', state: 'enrolled', label: 'Browser' };
function roster(labels: string[], revision: number) {
  return { workspaceId: device.workspaceId, generation: 1, revision, head: String(revision),
    members: labels.map(label => ({ role: 'bridge', bridgeId: label, id: label, label, rendezvousGrantDigest: label === 'Mac Studio' ? undefined : label })) } as WorkspaceSnapshot;
}
vi.mock('./ConnectedWorkspace', () => ({ BridgeConnectionDialog: () => <dialog open />, ConnectedWorkspace: () => null }));
vi.mock('@/lib/pq/device-store', () => ({ listDevices: async () => [{ ok: true, device }] }));
vi.mock('@/lib/pq/wasm', () => ({ loadPageWasm: async () => ({}) }));
vi.mock('@/lib/pq/ledger-store', () => ({ loadRoster: async () => roster(['Laptop', 'Desktop', 'Server'], 1) }));
vi.mock('@/lib/pq/workspace-connection', () => ({ refreshDeviceRoster: vi.fn() }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('shows cached bridges offline, then discovers a newly enrolled bridge while a private-only bridge stays unavailable', async () => {
  const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
  vi.mocked(refreshDeviceRoster).mockImplementation(async (_device, _signal, publish) => publish(roster(['Laptop', 'Desktop', 'Server', 'Mac Studio'], 2), 'Laptop'));
  render(<PqWorkspace savedGateway={false} invitation={null} onInvitation={vi.fn()} />);
  await screen.findByRole('button', { name: 'Laptop' });
  expect(refreshDeviceRoster).not.toHaveBeenCalled();
  online.mockReturnValue(true);
  await act(async () => { fireEvent(window, new Event('online')); });
  expect(await screen.findByText('Mac Studio · Private network only')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Mac Studio/ })).toBeNull();
  expect(screen.getByRole('dialog')).toBeTruthy();
});
