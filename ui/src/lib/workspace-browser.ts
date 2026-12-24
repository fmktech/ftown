import { openWorkspaceMessage, sealWorkspaceMessage } from '../../../bridge/src/workspace/browser-exchange';
import { coversWorkspaceBrowserView, isWorkspaceGatewayOrigin, type WorkspaceBrowserBookmark, type WorkspaceBrowserDirectory,
  type WorkspaceBrowserInvitation, type WorkspaceBrowserPeer } from '../../../bridge/src/workspace/browser-invitation';
import type { EndpointIdentity } from '@security/protocol';
import type { PasskeySignature } from '@security/ledger/protocol';
import { loadBrowserIdentity, pinApprovedBridge, validatePublicEndpoint } from './browser-identity';
import { browserBridgeOrigin } from './local-browser-client';
import { createPasskey, confirmWorkspacePasskey } from './passkey';

export type WorkspaceBrowserDevice = WorkspaceBrowserPeer & { credentialId: string; label: string;
  directory?: WorkspaceBrowserDirectory; bookmark?: WorkspaceBrowserBookmark };
export interface WorkspaceBrowserUnlock { peer: WorkspaceBrowserPeer; challenge: string }
export interface WorkspaceEnrollment {
  invite: WorkspaceBrowserInvitation;
  label: string;
  nonce: string;
  passkey: { credentialId: string; publicKey: string };
  pending?: { requestId: string; comparison: string; challenge: string };
  proof?: PasskeySignature;
}
const deviceKey = 'ftown.workspace.browser.v1';
export const enrollmentKey = 'ftown.workspace.pending.v1';
const endpointId = /^[A-Za-z0-9_-]{43}$/;
const peerKey = /^[A-Za-z0-9_-]{87}$/;
const bridgeId = /^[A-Za-z0-9_-]{1,200}$/;

function validDirectory(value: WorkspaceBrowserDirectory | undefined): value is WorkspaceBrowserDirectory {
  if (!value || !Number.isSafeInteger(value.generation) || value.generation < 1 || !Number.isSafeInteger(value.revision)
    || value.revision < 0 || typeof value.head !== 'string' || !endpointId.test(value.head) || !Number.isSafeInteger(value.expiresAt) || !Array.isArray(value.peers)
    || value.peers.length > 512) return false;
  return value.peers.every(peer => Array.isArray(peer) && (peer.length === 3 || peer.length === 4)
    && typeof peer[0] === 'string' && typeof peer[1] === 'string' && typeof peer[2] === 'string'
    && bridgeId.test(peer[0]) && endpointId.test(peer[1]) && peerKey.test(peer[2])
    && (peer.length === 3 || isWorkspaceGatewayOrigin(peer[3]!)));
}

export function rememberedWorkspace(): WorkspaceBrowserDevice | null {
  try {
    const value = JSON.parse(localStorage.getItem(deviceKey) ?? 'null') as WorkspaceBrowserDevice | null;
    return value?.endpoint?.ownerId === value?.workspaceId && value?.endpoint?.kind === 'bridge' && value.credentialId && value.bridgeId ? value : null;
  } catch { return null; }
}

export function importWorkspaceGateway(device: WorkspaceBrowserDevice, bookmark: WorkspaceBrowserBookmark): WorkspaceBrowserDevice {
  if (bookmark.workspaceId !== device.workspaceId || !isWorkspaceGatewayOrigin(bookmark.gatewayOrigin))
    throw new Error('This gateway bookmark is invalid for your enrolled workspace.');
  if (!validDirectory(device.directory) || device.directory.expiresAt <= Date.now()
    || !device.directory.peers.some(([, id]) => id === bookmark.endpointId))
    throw new Error('Unlock through a known workspace gateway to verify the selected computer before importing its address.');
  const next = { ...device, bookmark };
  localStorage.setItem(deviceKey, JSON.stringify(next));
  return next;
}

function gatewayCandidates(device: WorkspaceBrowserDevice): WorkspaceBrowserPeer[] {
  const directory = validDirectory(device.directory) ? device.directory : undefined;
  const peers: WorkspaceBrowserPeer[] = [];
  if (!directory || directory.peers.some(([id, endpoint, key]) => id === device.bridgeId
    && endpoint === device.endpoint.id && key === device.endpoint.publicKey)) {
    const { workspaceId, bridgeId, endpoint, port, gatewayOrigin } = device;
    peers.push({ workspaceId, bridgeId, endpoint, port, gatewayOrigin });
  }
  if (!directory || directory.expiresAt <= Date.now()) return peers;
  for (const [id, endpoint, key, gatewayOrigin] of directory.peers) {
    const bookmark = device.bookmark?.workspaceId === device.workspaceId && device.bookmark.endpointId === endpoint ? device.bookmark : undefined;
    const peer = { workspaceId: device.workspaceId, bridgeId: id, port: 443,
      endpoint: { version: 1 as const, kind: 'bridge' as const, ownerId: device.workspaceId, id: endpoint, publicKey: key } };
    if (gatewayOrigin && !peers.some(candidate => candidate.endpoint.id === endpoint && candidate.gatewayOrigin === gatewayOrigin))
      peers.push({ ...peer, gatewayOrigin });
    if (bookmark && isWorkspaceGatewayOrigin(bookmark.gatewayOrigin)) {
      const index = peers.findIndex(candidate => candidate.endpoint.id === endpoint && candidate.gatewayOrigin === bookmark.gatewayOrigin);
      if (index >= 0) peers.splice(index, 1);
      peers.unshift({ ...peer, gatewayOrigin: bookmark.gatewayOrigin });
    }
  }
  return peers;
}

async function exchange<T>(identity: EndpointIdentity, peer: WorkspaceBrowserPeer, payload: unknown, signal?: AbortSignal): Promise<T> {
  const requestId = crypto.randomUUID();
  const envelope = await sealWorkspaceMessage(identity, peer.endpoint, peer.bridgeId, 'enroll', payload, requestId);
  const response = await fetch(browserBridgeOrigin(peer) + '/api/workspace/browser', {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: identity.endpoint, envelope }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('Could not reach the workspace computer. Check the computer and its allowed browser origin.');
  const { body } = await openWorkspaceMessage(identity, peer.endpoint, peer.bridgeId, 'enrolled', await response.json(), requestId);
  const result = body as { error?: string; result?: T };
  if (result.error === 'strict') throw new Error('strict');
  if (result.error === 'denied' || !Object.hasOwn(result, 'result')) throw new Error('The computer declined the request. Check membership, invitation expiry and approval.');
  return result.result as T;
}

export async function checkBrowserPolicy(invite: WorkspaceBrowserInvitation, signal: AbortSignal): Promise<void> {
  await validatePublicEndpoint(invite.endpoint);
  const identity = await loadBrowserIdentity(invite.workspaceId);
  const access = await exchange<{ policy: string }>(identity, invite, { op: 'policy' }, signal);
  if (access.policy !== 'standard') throw new Error('strict');
}
export async function createWorkspaceCredential(invite: WorkspaceBrowserInvitation, label: string): Promise<WorkspaceEnrollment> {
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const passkey = await createPasskey({ rpId: new URL(invite.origin).hostname, rpName: 'FTown workspace', handle: nonce, userName: label });
  return { invite, label, nonce: btoa(String.fromCharCode(...nonce)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''), passkey };
}

export async function beginBrowserEnrollment(attempt: WorkspaceEnrollment): Promise<WorkspaceEnrollment> {
  const { invite, label, nonce, passkey } = attempt;
  const identity = await loadBrowserIdentity(invite.workspaceId);
  const credentials = { inviteId: invite.inviteId, secret: invite.secret };
  const rpId = new URL(invite.origin).hostname;
  const pending = attempt.pending ?? await exchange<{ requestId: string; comparison: string; challenge: string; workspaceId: string }>(identity, invite, {
    op: 'begin', ...credentials, nonce, member: { id: identity.endpoint.id, role: 'browser', label, endpoint: identity.endpoint,
      ...passkey, authPublicKey: passkey.publicKey, origin: invite.origin, rpId },
  });
  return { ...attempt, pending };
}
export async function submitWorkspaceEnrollment(attempt: WorkspaceEnrollment, persist: (next: WorkspaceEnrollment) => void): Promise<WorkspaceEnrollment> {
  const { pending, invite, passkey } = attempt;
  if (!pending) throw new Error('No pending enrollment');
  const proof = attempt.proof ?? await confirmWorkspacePasskey({ credentialId: passkey.credentialId, rpId: new URL(invite.origin).hostname, challenge: pending.challenge });
  const next = { ...attempt, proof };
  persist(next);
  const identity = await loadBrowserIdentity(invite.workspaceId);
  const result = await exchange<{ comparison: string }>(identity, invite, { op: 'proof', inviteId: invite.inviteId,
    secret: invite.secret, requestId: pending.requestId, proof });
  if (result.comparison !== pending.comparison) throw new Error('The confirmation code changed. Request a new invitation.');
  return next;
}

export async function checkWorkspaceApproval(attempt: WorkspaceEnrollment, signal: AbortSignal): Promise<WorkspaceBrowserDevice | null> {
  if (!attempt.pending) throw new Error('No pending enrollment');
  const { invite } = attempt;
  const identity = await loadBrowserIdentity(invite.workspaceId);
  const receipt = await exchange<{ status: string; endpointId?: string }>(identity, invite,
    { op: 'receipt', inviteId: invite.inviteId, secret: invite.secret, requestId: attempt.pending.requestId }, signal);
  if (receipt.status === 'pending') return null;
  if (receipt.status !== 'approved' || receipt.endpointId !== identity.endpoint.id) throw new Error('Invalid approval receipt');
  const device = { workspaceId: invite.workspaceId, bridgeId: invite.bridgeId, endpoint: invite.endpoint, port: invite.port, gatewayOrigin: invite.gatewayOrigin,
    credentialId: attempt.passkey.credentialId, label: attempt.label };
  await pinApprovedBridge(invite.workspaceId, { bridgeId: invite.bridgeId, endpoint: invite.endpoint, permissions: ['read', 'control'] });
  localStorage.setItem(deviceKey, JSON.stringify(device));
  sessionStorage.removeItem(enrollmentKey);
  return device;
}

export async function getWorkspaceUnlockChallenge(device: WorkspaceBrowserDevice, signal: AbortSignal): Promise<WorkspaceBrowserUnlock> {
  const identity = await loadBrowserIdentity(device.workspaceId);
  const peers = gatewayCandidates(device);
  const minimum = validDirectory(device.directory) ? { generation: device.directory.generation, revision: device.directory.revision,
    head: device.directory.head } : undefined;
  const command = { op: 'unlock-challenge', ...(minimum ? { minimum } : {}) };
  for (let start = 0; start < peers.length;) {
    signal.throwIfAborted();
    // A manually imported address gets the first attempt. Automatic probes are bounded and carry no assertion or application operation.
    const count = start === 0 && device.bookmark?.gatewayOrigin === peers[0].gatewayOrigin ? 1 : 4;
    const batch = peers.slice(start, start + count);
    start += count;
    const controller = new AbortController();
    const attempt = AbortSignal.any([signal, controller.signal]);
    let declineStrict!: (reason: Error) => void;
    const strict = new Promise<never>((_, reject) => { declineStrict = reject; });
    try {
      const candidates = Promise.any(batch.map(async peer => {
        await validatePublicEndpoint(peer.endpoint);
        attempt.throwIfAborted();
        try {
          const { challenge } = await exchange<{ challenge: string }>(identity, peer, command, attempt);
          attempt.throwIfAborted();
          if (typeof challenge !== 'string' || !endpointId.test(challenge)) throw new Error('Invalid workspace unlock challenge.');
          return { peer, challenge };
        } catch (failure) {
          if (failure instanceof Error && failure.message === 'strict') declineStrict(failure);
          throw failure;
        }
      }));
      return await Promise.race([strict, candidates]);
    } catch (failure) {
      if (!(failure instanceof AggregateError)) throw failure;
    } finally { controller.abort(); }
  }
  signal.throwIfAborted();
  throw new Error('Could not reach a verified workspace gateway. Check the computers, private network, and gateway certificates.');
}
export async function unlockWorkspace(device: WorkspaceBrowserDevice, { peer, challenge }: WorkspaceBrowserUnlock): Promise<{ until: number; device: WorkspaceBrowserDevice }> {
  if (!gatewayCandidates(device).some(candidate => candidate.workspaceId === peer.workspaceId && candidate.bridgeId === peer.bridgeId
    && candidate.endpoint.id === peer.endpoint.id && candidate.endpoint.publicKey === peer.endpoint.publicKey
    && candidate.gatewayOrigin === peer.gatewayOrigin && candidate.port === peer.port))
    throw new Error('The gateway is no longer eligible. Check your workspace gateways again.');
  const proof = await confirmWorkspacePasskey({ credentialId: device.credentialId, rpId: window.location.hostname, challenge });
  const identity = await loadBrowserIdentity(device.workspaceId);
  const result = await exchange<{ until: number; directory?: WorkspaceBrowserDirectory }>(identity, peer, { op: 'unlock', challenge, proof });
  if (!Number.isSafeInteger(result.until) || result.until <= Date.now()) throw new Error('The workspace could not be unlocked.');
  const directory = result.directory;
  if ((device.directory || directory !== undefined) && (!validDirectory(directory) || result.until > directory.expiresAt
    || (validDirectory(device.directory) && !coversWorkspaceBrowserView(directory, device.directory))
    || !directory.peers.some(([id, endpoint, key]) => id === peer.bridgeId && endpoint === peer.endpoint.id && key === peer.endpoint.publicKey)))
    throw new Error('The gateway did not provide current verified workspace membership.');
  await pinApprovedBridge(device.workspaceId, { bridgeId: peer.bridgeId, endpoint: peer.endpoint, permissions: ['read', 'control'] }, !!directory);
  const updated = { ...device, directory };
  localStorage.setItem(deviceKey, JSON.stringify(updated));
  return { until: result.until, device: updated };
}
