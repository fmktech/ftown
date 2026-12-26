import { ConnectionProblem } from './connection-problem';
import { fromBase64Url, toBase64Url, toHex } from '../../../../bridge/src/workspace/pq/bytes';
import { ledgerChallenge, mlDsa87Spki, type AccountCredential } from '../../../../bridge/src/workspace/pq/ledger-core';
import type { WorkspacePairingLink } from '../../../../bridge/src/workspace/pq/pairing-link';
import { confirmWorkspacePasskey, createPasskey, identifyPasskey } from '../passkey';
import { detectPqCapabilities, requiredForDevice } from './capabilities';
import { createDevice, loadDevice, updateDevice, type StoredDevice } from './device-store';
import { deviceSigner } from './device-signer';
import { verifyRoster, acceptRosterUpdate } from './ledger-store';
import { relayCapabilityDigest } from '../../../../bridge/src/workspace/pq/relay-identity';
import { openPair } from './workspace-connection';
import { loadPageWasm } from './wasm';

export interface PendingPair {
  inviteId: string; nonce: string; credentialId: string; accountId: string; credential?: AccountCredential;
  writerPublicKey?: string; requestId?: string; comparison?: string; challenge?: string; verified?: boolean;
}
export async function prepareDevice(invite: WorkspacePairingLink, label: string) {
  const wasm = await loadPageWasm();
  const existing = await loadDevice(invite.workspaceId, wasm);
  if (existing?.state === 'enrolled') throw new ConnectionProblem('This installation is already enrolled in this workspace');
  if (existing) return existing;
  const capability = requiredForDevice(await detectPqCapabilities());
  if (!capability.ok) throw new ConnectionProblem('This installation requires ' + capability.missing.join(', '));
  return (await createDevice({ workspaceId: invite.workspaceId, label, backend: capability.backend, wasm })).device;
}
export async function selectAccount(invite: WorkspacePairingLink, label: string, existing: boolean): Promise<PendingPair> {
  const handle = crypto.getRandomValues(new Uint8Array(32));
  const rpId = new URL(invite.origin).hostname;
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  if (existing) {
    const found = await identifyPasskey({ rpId });
    fromBase64Url(found.handle, 32);
    return { inviteId: invite.inviteId, accountId: found.handle, credentialId: found.credentialId, nonce };
  }
  const credential = await createPasskey({ rpId, rpName: 'FTown workspace', userName: label, handle });
  return { inviteId: invite.inviteId, accountId: toBase64Url(handle), credentialId: credential.credentialId, credential, nonce };
}
export async function beginPair(invite: WorkspacePairingLink, device: StoredDevice, pending: PendingPair, signal: AbortSignal, onWaiting?: (waiting: boolean) => void) {
  const wasm = await loadPageWasm();
  const member = { role: 'pq-browser', label: device.label, id: device.endpoint.endpoint.id, endpoint: device.endpoint.endpoint,
    publicKey: device.publicKey, keyProtection: device.signing.backend, appContext: device.appContext,
    rendezvousGrantDigest: relayCapabilityDigest(wasm, device.relaySecret), account: pending.accountId };
  const link = await openPair(invite, signal, onWaiting);
  try {
    const { result } = await link.session.request('begin', { inviteId: invite.inviteId, secret: invite.secret, nonce: pending.nonce, member,
      ...(pending.credential ? { credential: pending.credential } : {}) });
    const reply = result as { challenge: string; comparison: string; generation: number; workspaceId: string; writerId: string;
      writerPublicKey: string; writerNonce: string; requestId: string };
    if (reply.workspaceId !== invite.workspaceId || reply.writerId !== invite.writerId) throw new ConnectionProblem('Unexpected enrollment writer');
    const bytes = ledgerChallenge(wasm, 'enroll', { workspaceId: invite.workspaceId, generation: reply.generation, writerId: invite.writerId,
      writerPublicKey: reply.writerPublicKey, inviteId: invite.inviteId, role: member.role, writerNonce: reply.writerNonce,
      nonce: pending.nonce, member, requestId: reply.requestId, ...(pending.credential ? { credential: pending.credential } : {}) });
    if (reply.challenge !== toBase64Url(bytes) || reply.comparison !== toHex(bytes.subarray(0, 5)).toUpperCase()) throw new ConnectionProblem('Enrollment comparison failed');
    return { ...pending, writerPublicKey: reply.writerPublicKey, challenge: reply.challenge, comparison: reply.comparison, requestId: reply.requestId };
  } finally { await link.close(); }
}
export async function provePair(invite: WorkspacePairingLink, device: StoredDevice, pending: PendingPair, signal: AbortSignal, onWaiting?: (waiting: boolean) => void) {
  const account = await confirmWorkspacePasskey({ rpId: new URL(invite.origin).hostname, credentialId: pending.credentialId, challenge: pending.challenge! });
  const signature = await deviceSigner(device, await loadPageWasm()).sign(fromBase64Url(pending.challenge, 32));
  const link = await openPair(invite, signal, onWaiting);
  try {
    const { result } = await link.session.request('proof', { inviteId: invite.inviteId, secret: invite.secret, requestId: pending.requestId,
      proof: { account, device: toBase64Url(signature), credentialId: pending.credentialId } });
    if ((result as { comparison?: string }).comparison !== pending.comparison) throw new ConnectionProblem('Enrollment comparison changed');
    return { ...pending, verified: true };
  } finally { await link.close(); }
}
export async function waitForApproval(invite: WorkspacePairingLink, device: StoredDevice, pending: PendingPair, signal: AbortSignal) {
  const wasm = await loadPageWasm();
  const link = await openPair(invite, signal);
  try {
    while (!signal.aborted) {
      const { result, roster } = await link.session.request('receipt', { inviteId: invite.inviteId, secret: invite.secret, requestId: pending.requestId });
      const receipt = result as { status: string; memberId?: string };
      if (receipt.status === 'approved') {
        const snapshot = verifyRoster(roster, invite.workspaceId, wasm);
        const own = snapshot.members.find(m => m.id === device.endpoint.endpoint.id);
        const writer = snapshot.members.find(m => m.id === invite.writerId);
        if ((roster as import('../../../../bridge/src/workspace/pq/ledger-core').WorkspaceBundle).delegation.body.writerPublicKey !== pending.writerPublicKey ||
            snapshot.leaseUntil <= Date.now() || receipt.memberId !== own?.id || own?.role !== 'pq-browser' ||
            own.account !== pending.accountId || own.publicKey !== device.publicKey || own.endpoint.publicKey !== device.endpoint.endpoint.publicKey ||
            own.keyProtection !== device.signing.backend || own.appContext !== device.appContext ||
            own.rendezvousGrantDigest !== relayCapabilityDigest(wasm, device.relaySecret) || snapshot.browserDevices?.origin !== invite.origin ||
            snapshot.rendezvousNamespace !== invite.namespace || snapshot.writerId !== invite.writerId || !writer ||
            toBase64Url(wasm.sha256(mlDsa87Spki(writer.publicKey))) !== invite.writerKeyDigest) throw new ConnectionProblem('Unexpected enrollment receipt');
        await acceptRosterUpdate(invite.workspaceId, roster, wasm);
        return updateDevice(invite.workspaceId, { state: 'enrolled', account: { id: pending.accountId, credentialIds: [pending.credentialId] }, pending: undefined }, wasm);
      }
      if (receipt.status !== 'pending') throw new ConnectionProblem('Enrollment receipt unavailable');
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    throw new ConnectionProblem('Enrollment closed');
  } finally { await link.close(); }
}
