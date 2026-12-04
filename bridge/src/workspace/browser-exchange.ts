import { open, parseSecureEnvelope, seal } from '../security/crypto.js';
import type { EndpointIdentity, EndpointPublic, SecureEnvelope } from '../security/protocol.js';

export async function sealWorkspaceMessage(identity: EndpointIdentity, peer: EndpointPublic, bridgeId: string,
  purpose: 'enroll' | 'enrolled', body: unknown, requestId: string): Promise<SecureEnvelope> {
  const now = Date.now();
  return seal(identity, peer, { type: 'ftown_encrypted', version: 1, createdAt: now, expiresAt: now + 60_000,
    purpose, bridgeId, channel: 'workspace-browser-v1', ownerId: identity.endpoint.ownerId,
    senderId: identity.endpoint.id, recipientId: peer.id, receiverEpoch: null, messageId: requestId },
    new TextEncoder().encode(JSON.stringify(body)));
}

export async function openWorkspaceMessage(identity: EndpointIdentity, peer: EndpointPublic, bridgeId: string,
  purpose: 'enroll' | 'enrolled', packet: unknown, expectedId?: string): Promise<{ requestId: string; body: unknown }> {
  const envelope = parseSecureEnvelope(packet);
  const now = Date.now();
  if (envelope.expiresAt < now || envelope.createdAt > now + 5_000 || envelope.expiresAt - envelope.createdAt > 60_000
    || (expectedId !== undefined && envelope.messageId !== expectedId)) throw new Error('Invalid workspace exchange');
  const bytes = await open(identity, peer, envelope, { ownerId: identity.endpoint.ownerId, bridgeId,
    recipientId: identity.endpoint.id, channel: 'workspace-browser-v1', purpose });
  return { requestId: envelope.messageId, body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
}
