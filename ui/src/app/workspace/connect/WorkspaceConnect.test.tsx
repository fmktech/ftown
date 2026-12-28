// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { workspaceBrowserLink } from '../../../../../bridge/src/workspace/browser-invitation';
import { WorkspaceConnect } from './WorkspaceConnect';
import * as browser from '@/lib/workspace-browser';
import { createWorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';
import { pairStorageKey } from './PqWorkspace';
import { loadDevice } from '@/lib/pq/device-store';
import { StorageSilentError } from '@/lib/storage-wait';
import { WasmLoadError } from '@/lib/pq/wasm';
import type { StartGuard } from '@/lib/start-guard';

const router = { replace: (url: string) => window.history.replaceState(null, '', url) };
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/lib/pq/device-store', async original => ({ ...await original<object>(), loadDevice: vi.fn() }));
vi.mock('@/components/LocalDashboard', () => ({ LocalDashboard: ({ workspacePeer }: { workspacePeer: { bridgeId: string } }) =>
  <div>Connected dashboard for {workspacePeer.bridgeId}</div> }));
vi.mock('@/lib/workspace-browser', () => ({
  enrollmentKey: 'pending', rememberedWorkspace: vi.fn(), checkBrowserPolicy: vi.fn(), createWorkspaceCredential: vi.fn(),
  beginBrowserEnrollment: vi.fn(), submitWorkspaceEnrollment: vi.fn(), checkWorkspaceApproval: vi.fn(),
  getWorkspaceUnlockChallenge: vi.fn(), unlockWorkspace: vi.fn(), importWorkspaceGateway: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); sessionStorage.clear(); window.history.replaceState(null, '', '/'); });

const workspaceId = 'A'.repeat(43);
const writer = { bridgeId: 'writer', endpoint: { version: 1 as const, id: 'B'.repeat(43), ownerId: workspaceId,
  kind: 'bridge' as const, publicKey: 'B'.repeat(87) } };
const device = { workspaceId, ...writer, credentialId: 'credential', label: 'Phone', port: 38888, gatewayOrigin: 'https://bridge.vpn.test' };
function openInvite() {
  const url = workspaceBrowserLink(window.location.origin, device.port, { workspaceId, writer, origin: window.location.origin,
    inviteId: crypto.randomUUID(), secret: 'C'.repeat(43), expiresAt: Date.now() + 60_000, role: 'browser', policy: 'standard' }, device.gatewayOrigin);
  window.history.replaceState(null, '', url);
  return render(<WorkspaceConnect />);
}

it('offers the installed client when the authenticated bridge requires strict access', async () => {
  vi.mocked(browser.checkBrowserPolicy).mockRejectedValue(new Error('strict'));
  openInvite();
  expect(await screen.findByRole('heading', { name: 'Open the installed FTown client' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Create passkey' })).toBeNull();
  expect(browser.createWorkspaceCredential).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('');
});

it('resumes an unconfirmed remote passkey after reload and unlocks only after the writer approves it', async () => {
  vi.mocked(browser.checkBrowserPolicy).mockResolvedValue();
  const pending = { requestId: 'request', challenge: 'D'.repeat(43), comparison: 'ABCDE12345' };
  vi.mocked(browser.createWorkspaceCredential).mockImplementation(async (invite, label) => ({ invite, label, nonce: 'N'.repeat(43),
    passkey: { credentialId: device.credentialId, publicKey: 'P'.repeat(87) } }));
  vi.mocked(browser.beginBrowserEnrollment).mockImplementation(async attempt => ({ ...attempt, pending }));
  vi.mocked(browser.submitWorkspaceEnrollment).mockImplementation(async (attempt, persist) => {
    const next = { ...attempt, proof: { authenticatorData: 'data', clientDataJSON: 'json', signature: 'sig' } };
    persist(next); return next;
  });
  let approve!: (value: typeof device) => void;
  vi.mocked(browser.checkWorkspaceApproval).mockReturnValue(new Promise(resolve => { approve = resolve; }));
  const alternate = { ...device, bridgeId: 'alternate', gatewayOrigin: 'https://alternate.vpn.test' };
  const selection = { peer: alternate, challenge: 'challenge' };
  vi.mocked(browser.getWorkspaceUnlockChallenge).mockResolvedValue(selection);
  vi.mocked(browser.unlockWorkspace).mockResolvedValue({ until: Date.now() + 60_000, device });
  const mounted = openInvite();
  const create = await screen.findByRole('button', { name: 'Create passkey' });
  await vi.waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(create);
  await screen.findByRole('button', { name: 'Confirm with passkey' });
  mounted.unmount();
  render(<WorkspaceConnect />);
  const confirm = await screen.findByRole('button', { name: 'Confirm with passkey' });
  await vi.waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(confirm);
  expect((await screen.findByLabelText('Confirmation code')).textContent).toBe(pending.comparison);
  expect(screen.queryByRole('button', { name: 'Unlock with passkey' })).toBeNull();
  approve(device);
  const unlock = await screen.findByRole('button', { name: 'Unlock with passkey' });
  await vi.waitFor(() => expect((unlock as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(unlock);
  expect(await screen.findByText('Connected dashboard for alternate')).toBeDefined();
  expect(browser.createWorkspaceCredential).toHaveBeenCalledTimes(1);
  expect(browser.unlockWorkspace).toHaveBeenCalledWith(device, selection);
});

it('clears a retired account pairing fragment and directs the owner to request a workspace invitation', async () => {
  window.history.replaceState(null, '', '/workspace/connect#req=old-account-link');
  render(<WorkspaceConnect />);
  expect((await screen.findByRole('alert')).textContent).toMatch(/request a new browser invitation/i);
  expect(window.location.hash).toBe('');
  expect(browser.checkBrowserPolicy).not.toHaveBeenCalled();
});

it('returns to the unlock page when the unlock ends, also after the clock was set back', async () => {
  vi.mocked(browser.rememberedWorkspace).mockReturnValue(device);
  vi.mocked(browser.getWorkspaceUnlockChallenge).mockResolvedValue({ peer: device, challenge: 'challenge' });
  const until = Date.now() + 60_000;
  vi.mocked(browser.unlockWorkspace).mockResolvedValue({ until, device });
  window.history.replaceState(null, '', '/?gateway=1');
  render(<WorkspaceConnect />);
  const unlock = await screen.findByRole('button', { name: 'Unlock with passkey' });
  await vi.waitFor(() => expect((unlock as HTMLButtonElement).disabled).toBe(false));
  vi.useFakeTimers({ now: until - 60_000 });
  try {
    await act(async () => { fireEvent.click(unlock); });
    expect(screen.getByText(/Connected dashboard/)).toBeDefined();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    vi.setSystemTime(Date.now() - 140);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText(/Connected dashboard/)).toBeDefined();
    await act(() => vi.advanceTimersByTimeAsync(140));
    expect(screen.queryByText(/Connected dashboard/)).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('keeps an invitation in progress when the storage of the browser does not answer', async () => {
  const recover = vi.fn();
  window.__ftownStart = { note: vi.fn(), recover } as unknown as StartGuard;
  try {
    const id = 'A'.repeat(43);
    // Expired, but this device may still collect its approval.
    const raw = new URL(createWorkspacePairingLink({ version: 1, workspaceId: id, namespace: id, writerId: id, writerKeyDigest: id, secret: id,
      inviteId: crypto.randomUUID(), expiresAt: Date.now() - 60_000, origin: window.location.origin })).hash;
    sessionStorage.setItem(pairStorageKey(), raw);
    vi.mocked(loadDevice).mockRejectedValue(new StorageSilentError());
    render(<WorkspaceConnect />);
    await vi.waitFor(() => expect(recover).toHaveBeenCalledWith('storage'));
    expect(sessionStorage.getItem(pairStorageKey())).toBe(raw);
    expect(screen.queryByRole('alert')).toBeNull();
  } finally { delete window.__ftownStart; }
});

it('keeps the invitation while a part of the app does not arrive, and asks for it again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const id = 'A'.repeat(43);
    const raw = new URL(createWorkspacePairingLink({ version: 1, workspaceId: id, namespace: id, writerId: id, writerKeyDigest: id, secret: id,
      inviteId: crypto.randomUUID(), expiresAt: Date.now() - 60_000, origin: window.location.origin })).hash;
    sessionStorage.setItem(pairStorageKey(), raw);
    vi.mocked(loadDevice).mockRejectedValue(new WasmLoadError('no network'));
    render(<WorkspaceConnect />);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(vi.mocked(loadDevice).mock.calls.length).toBeGreaterThan(6);
    expect(sessionStorage.getItem(pairStorageKey())).toBe(raw); expect(screen.queryByRole('alert')).toBeNull(); expect(screen.getByRole('status').textContent).toBe('Opening workspace…');
  } finally { vi.useRealTimers(); }
});
