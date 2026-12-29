// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { WorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';
import { beginPair } from '@/lib/pq/pair-device';
import { ConnectionProblem } from '@/lib/pq/connection-problem';
import { PqWorkspace } from './PqWorkspace';

// The map is the first page: its code is asked for as soon as the page is there.
beforeAll(async () => { await import('@/components/map'); }, 60_000);

const device = { workspaceId: 'workspace', key: 'w', state: 'pending', label: 'Browser', appContext: 'browser', signing: { backend: 'native' } };
vi.mock('./ConnectedWorkspace', () => ({ BridgeConnectionDialog: () => null, ConnectedWorkspace: () => null }));
vi.mock('@/lib/pq/device-store', () => ({ listDevices: async () => [], loadDevice: async () => null, updateDevice: async (_id: string, change: object) => ({ ...device, ...change }) }));
vi.mock('@/lib/pq/wasm', async original => ({ ...await original<object>(), loadPageWasm: async () => ({}) }));
vi.mock('@/lib/pq/ledger-store', () => ({ loadRoster: async () => null }));
vi.mock('@/lib/pq/workspace-connection', () => ({ refreshDeviceRoster: vi.fn(), rosterAwaited: () => false, AUTHORITATIVE_ROSTER_ERRORS: new Set() }));
vi.mock('@/lib/pq/pair-device', () => ({ prepareDevice: async () => device, selectAccount: async () => ({ inviteId: 'invite' }), beginPair: vi.fn(), provePair: vi.fn(), waitForApproval: vi.fn() }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('says that it waits for a new invitation, and after ten seconds that the invitation itself may be the reason', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let known!: (error: Error) => void, waiting: ((waiting: boolean) => void) | undefined;
  vi.mocked(beginPair).mockImplementation((_invite, _device, _pending, _signal, onWaiting) => { waiting = onWaiting; return new Promise((_resolve, reject) => { known = reject; }); });
  const invitation = { workspaceId: 'workspace', inviteId: 'invite', origin: location.origin, expiresAt: Date.now() + 600_000 } as unknown as WorkspacePairingLink;
  render(<PqWorkspace savedGateway={false} invitation={invitation} onInvitation={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Prepare device' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Use existing workspace passkey' }));
  await vi.waitFor(() => expect(beginPair).toHaveBeenCalledOnce());
  const status = () => screen.getByRole('status').textContent;
  expect(status()).toBe('Connecting…');
  act(() => waiting!(true));
  expect(status()).toMatch(/Waiting until the server knows this invitation/);
  expect(status()).not.toMatch(/cancelled/);
  // Every further try reports again and must not start the ten seconds anew.
  for (let second = 0; second < 11; second++) await act(async () => { waiting!(true); await vi.advanceTimersByTimeAsync(1_000); });
  expect(status()).toMatch(/Waiting until the server knows this invitation.*used, cancelled or expired.*create a new invitation/);
  // Known now, but the step goes on.
  act(() => waiting!(false));
  expect(status()).toBe('Connecting…');
  await act(async () => { known(new ConnectionProblem('The server does not know this invitation.')); });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('alert').textContent).toMatch(/does not know/);
});
