import { afterEach, expect, it, vi } from 'vitest';
import { generateEndpoint } from '@security/crypto';
import { openWorkspaceMessage, sealWorkspaceMessage } from '../../../bridge/src/workspace/browser-exchange';
import { parseWorkspaceBrowserBookmark, workspaceBrowserBookmarkLink, type WorkspaceBrowserDirectory } from '../../../bridge/src/workspace/browser-invitation';
import { loadBrowserIdentity } from './browser-identity';
import { confirmWorkspacePasskey } from './passkey';
import { getWorkspaceUnlockChallenge, importWorkspaceGateway, rememberedWorkspace, unlockWorkspace, type WorkspaceBrowserDevice } from './workspace-browser';

vi.mock('./browser-identity', async importOriginal => ({ ...await importOriginal<typeof import('./browser-identity')>(),
  loadBrowserIdentity: vi.fn(), pinApprovedBridge: vi.fn() }));
vi.mock('./passkey', () => ({ confirmWorkspacePasskey: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

const workspaceId = 'W'.repeat(43);
const dashboard = 'https://workspace.example';
const writerOrigin = 'https://writer.vpn.example:8443';
const alternateOrigin = 'https://alternate.vpn.example:8443';

it.each([true, false])('uses the cached workspace identity for the alternate gateway (advertised origin: %s)', async advertised => {
  const [browser, writer, alternate] = await Promise.all([generateEndpoint(workspaceId, 'browser'),
    generateEndpoint(workspaceId, 'bridge'), generateEndpoint(workspaceId, 'bridge')]);
  vi.mocked(loadBrowserIdentity).mockResolvedValue(browser);
  vi.mocked(confirmWorkspacePasskey).mockResolvedValue({ authenticatorData: 'data', clientDataJSON: 'json', signature: 'signature' });
  const memory = new Map<string, string>();
  vi.stubGlobal('window', { location: new URL(dashboard) });
  vi.stubGlobal('localStorage', { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value) });

  const device: WorkspaceBrowserDevice = { workspaceId, bridgeId: 'writer', endpoint: writer.endpoint, port: 443,
    gatewayOrigin: writerOrigin, credentialId: 'enrolled-passkey', label: 'Laptop' };
  const expiry = Date.now() + 60_000;
  const alternatePeer: WorkspaceBrowserDirectory['peers'][number] = ['alternate', alternate.endpoint.id, alternate.endpoint.publicKey];
  if (advertised) alternatePeer.push(alternateOrigin);
  const directory: WorkspaceBrowserDirectory = { generation: 1, revision: 2, head: 'H'.repeat(43), expiresAt: expiry,
    peers: [['writer', writer.endpoint.id, writer.endpoint.publicKey, writerOrigin], alternatePeer] };
  let writerOnline = true;
  const unlocks: string[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const direct = new URL(url);
    expect(direct.pathname).toBe('/api/workspace/browser');
    expect(init.credentials).toBe('omit');
    if (!writerOnline && direct.origin === writerOrigin) throw new TypeError('Writer stopped');
    const gateway = direct.origin === writerOrigin ? writer : alternate;
    expect(direct.origin).toBe(gateway === writer ? writerOrigin : alternateOrigin);
    const id = gateway === writer ? 'writer' : 'alternate';
    const { envelope } = JSON.parse(String(init.body));
    const { body, requestId } = await openWorkspaceMessage(gateway, browser.endpoint, id, 'enroll', envelope);
    const command = body as { op: string; minimum?: unknown };
    if (command.op === 'unlock-challenge' && !writerOnline)
      expect(command.minimum).toEqual({ generation: directory.generation, revision: directory.revision, head: directory.head });
    if (command.op === 'unlock') unlocks.push(id);
    const result = command.op === 'unlock-challenge' ? { challenge: (gateway === writer ? 'W' : 'A').repeat(43) }
      : { until: expiry, directory };
    return Response.json(await sealWorkspaceMessage(gateway, browser.endpoint, id, 'enrolled', { result }, requestId));
  });
  vi.stubGlobal('fetch', fetchMock);

  const warm = await getWorkspaceUnlockChallenge(device, new AbortController().signal);
  await unlockWorkspace(device, warm);
  writerOnline = false;
  let cached = rememberedWorkspace()!;
  if (!advertised) {
    await expect(getWorkspaceUnlockChallenge(cached, new AbortController().signal)).rejects.toThrow('verified workspace gateway');
    const bookmark = { workspaceId, endpointId: alternate.endpoint.id, gatewayOrigin: alternateOrigin };
    expect(() => importWorkspaceGateway(cached, { ...bookmark, workspaceId: 'F'.repeat(43) })).toThrow('invalid for your enrolled workspace');
    expect(() => importWorkspaceGateway(cached, { ...bookmark, endpointId: 'F'.repeat(43) })).toThrow('verify the selected computer');
    const url = new URL(workspaceBrowserBookmarkLink(dashboard, bookmark));
    cached = importWorkspaceGateway(cached, parseWorkspaceBrowserBookmark(url.hash));
  }
  const selected = await getWorkspaceUnlockChallenge(cached, new AbortController().signal);
  expect(selected.peer.endpoint.id).toBe(alternate.endpoint.id);
  expect(selected.peer.gatewayOrigin).toBe(alternateOrigin);
  await unlockWorkspace(cached, selected);
  expect(unlocks).toEqual(['writer', 'alternate']);
  expect(confirmWorkspacePasskey).toHaveBeenLastCalledWith({ credentialId: device.credentialId, rpId: 'workspace.example', challenge: selected.challenge });
});
