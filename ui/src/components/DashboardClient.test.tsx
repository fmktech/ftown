// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApprovedBridge, EndpointIdentity } from '@security/protocol';
const mocks = vi.hoisted(() => ({ loadIdentity: vi.fn(), readPins: vi.fn(), connection: vi.fn(), runtime: vi.fn(), replacePins: vi.fn() }));
vi.mock('@/lib/browser-identity', () => ({ loadBrowserIdentity: mocks.loadIdentity, readPinnedBridges: mocks.readPins }));
vi.mock('@/hooks/useCentrifugo', () => ({ useCentrifugo: mocks.connection }));
vi.mock('@/lib/secure-endpoint-runtime', () => ({
  SecureEndpointRuntime: class { constructor(...args: unknown[]) { mocks.runtime(...args); } replacePins(pins: unknown) { mocks.replacePins(pins); } dispose() {} },
}));
vi.mock('./Dashboard', () => ({ Dashboard: () => <section aria-label="Encrypted dashboard" /> }));
import { DashboardClient } from './DashboardClient';

afterEach(cleanup);

const soloOwner = 'solo:bridge-one';
const soloIdentity = { endpoint: { id: "browser-endpoint", kind: "browser", version: 1, publicKey: "browser-public", ownerId: soloOwner }, keyPair: {} } as unknown as EndpointIdentity;
const soloPins: ApprovedBridge[] = [{ bridgeId: 'bridge-one', endpoint: { id: 'bridge-endpoint', ownerId: soloOwner, kind: 'bridge', version: 1, publicKey: 'bridge-public' }, permissions: ['read', 'control', 'admin'] }];
const solo = { ownerId: soloOwner, userId: 'solo', token: 'solo-token', centrifugoUrl: 'ws://lan.test', tokenRefresher: vi.fn(), onUnauthorized: vi.fn() };

it('Solo uses its invitation pins and local token refresher', async () => {
  mocks.loadIdentity.mockResolvedValue(soloIdentity);
  mocks.readPins.mockResolvedValue(soloPins);
  mocks.connection.mockReturnValue({ client: null, status: 'connecting', error: null, transport: null });
  render(<DashboardClient {...solo} />);
  expect(await screen.findByRole('region', { name: 'Encrypted dashboard' })).toBeTruthy();
  expect(mocks.readPins).toHaveBeenCalledWith(soloOwner);
  expect(mocks.runtime).toHaveBeenCalledWith(soloIdentity, soloPins);
  // replacePins runs in a passive effect after the dashboard commits; findByRole can resolve before React
  // flushes it under load, so await the pin-sync signal instead of racing the effect.
  await waitFor(() => expect(mocks.replacePins).toHaveBeenCalledWith(soloPins));
  const options = mocks.connection.mock.calls.at(-1)?.[3] as Record<string, unknown>;
  expect(options).toMatchObject({ tokenRefresher: solo.tokenRefresher, onUnauthorized: solo.onUnauthorized });
});
