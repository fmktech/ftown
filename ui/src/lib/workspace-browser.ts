import { openWorkspaceMessage, sealWorkspaceMessage } from '../../../bridge/src/workspace/browser-exchange';
import type { WorkspaceBrowserInvitation, WorkspaceBrowserPeer } from '../../../bridge/src/workspace/browser-invitation';
import type { EndpointIdentity } from '@security/protocol';
import type { PasskeySignature } from '@security/ledger/protocol';
import { loadBrowserIdentity, pinApprovedBridge, validatePublicEndpoint } from './browser-identity';
import { browserBridgeOrigin } from './local-browser-client';
import { createPasskey, confirmWorkspacePasskey } from './passkey';

export type WorkspaceBrowserDevice = WorkspaceBrowserPeer & { credentialId: string; label: string };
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

export function rememberedWorkspace(): WorkspaceBrowserDevice | null {
  try {
    const value = JSON.parse(localStorage.getItem(deviceKey) ?? 'null') as WorkspaceBrowserDevice | null;
    return value?.endpoint?.ownerId === value?.workspaceId && value?.credentialId && value.bridgeId ? value : null;
  } catch { return null; }
}

async function exchange<T>(identity: EndpointIdentity, peer: WorkspaceBrowserPeer, payload: unknown, signal?: AbortSignal): Promise<T> {
  const requestId = crypto.randomUUID();
  const envelope = await sealWorkspaceMessage(identity, peer.endpoint, peer.bridgeId, 'enroll', payload, requestId);
  const response = await fetch(browserBridgeOrigin(peer) + '/api/workspace/browser', {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: identity.endpoint, envelope }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('Could not reach the workspace bridge. Check the bridge and its allowed browser origin.');
  const { body } = await openWorkspaceMessage(identity, peer.endpoint, peer.bridgeId, 'enrolled', await response.json(), requestId);
  const result = body as { error?: string; result?: T };
  if (result.error === 'strict') throw new Error('strict');
  if (result.error === 'denied' || !Object.hasOwn(result, 'result')) throw new Error('The bridge declined the request. Check membership, invitation expiry and approval.');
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

export async function getWorkspaceUnlockChallenge(device: WorkspaceBrowserDevice, signal: AbortSignal): Promise<string> {
  const identity = await loadBrowserIdentity(device.workspaceId);
  const { challenge } = await exchange<{ challenge: string }>(identity, device, { op: 'unlock-challenge' }, signal);
  return challenge;
}
export async function unlockWorkspace(device: WorkspaceBrowserDevice, challenge: string): Promise<number> {
  const proof = await confirmWorkspacePasskey({ credentialId: device.credentialId, rpId: window.location.hostname, challenge });
  const identity = await loadBrowserIdentity(device.workspaceId);
  const result = await exchange<{ until: number }>(identity, device, { op: 'unlock', challenge, proof });
  if (!Number.isSafeInteger(result.until) || result.until <= Date.now()) throw new Error('The workspace could not be unlocked.');
  return result.until;
}
