import { createHash, createHmac, randomBytes } from 'node:crypto';

export const RENDEZVOUS_PATH = '/api/workspace/rendezvous';
export const SIGNAL_TTL_MS = 30_000;
const MIN_SIGNAL_CIPHERTEXT_BYTES = 1568 + 12 + 16 + 4627 + 36 + 4;
export const MAX_SIGNAL_CIPHERTEXT_BYTES = 27_000;
export const MAX_RENDEZVOUS_REQUEST_BYTES = 37_000;
export const SIGNAL_BATCH_SIZE = 8;
export const BROKER_TOKEN_TTL_MS = 5 * 60_000;
export const BROKER_MAX_GRANT_TTL_MS = 24 * 60 * 60_000;
// Admission tolerates a writer clock ahead of the broker. The store caps access
// at the earlier of the writer's expiry and 24 hours from first admission.
export const BROKER_GRANT_HORIZON_MS = BROKER_MAX_GRANT_TTL_MS + 5 * 60_000;

export type SignalKind = 'offer' | 'answer';
export interface SignalFrame {
  type: SignalKind;
  from: string;
  to: string;
  id: string;
  expiresAt: number;
  sealed: string;
}

export type SignalReceipt = Pick<SignalFrame, 'from' | 'id'>;
export type BrokerRequest =
  | { type: 'grant'; authority: string; peer: string; revision: number; grant: { digest: string; expiresAt: number } | null }
  | { type: 'credential'; namespace: string; peer: string; secret: string }
  | { type: 'signal'; frame: SignalFrame }
  | { type: 'poll'; kind: SignalKind; received: SignalReceipt[] };

// Reject aliases with surplus bits as well as overlong or non-base64url text.
export function decodeSignalBytes(value: unknown, min: number, max = min): Buffer | null {
  if (typeof value !== 'string' || value.length < Math.ceil(min * 4 / 3) || value.length > Math.ceil(max * 4 / 3) ||
      !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length >= min && bytes.length <= max && bytes.toString('base64url') === value ? bytes : null;
}

export function signalId(value: unknown): value is string {
  return decodeSignalBytes(value, 32) !== null;
}

export function newSignalId(): string {
  return randomBytes(32).toString('base64url');
}

export function rendezvousNamespace(authority: string): string {
  return createHash('sha256').update('ftown/rendezvous/namespace/v1\0').update(authority).digest('base64url');
}

export function rendezvousAuthority(writerPem: string, workspaceId: string): string {
  return createHmac('sha256', writerPem).update('ftown/workspace/rendezvous/writer/v1\0').update(workspaceId).digest('base64url');
}

export function rendezvousCapabilityDigest(secret: string): string {
  return createHash('sha256').update('ftown/rendezvous/capability/v1\0').update(secret).digest('base64url');
}

export function rendezvousAddress(namespace: string, memberId: string): string {
  return createHash('sha256').update(JSON.stringify(['ftown/rendezvous/address/v1', namespace, memberId])).digest('base64url');
}

export function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function expires(value: unknown, now: number, ttl: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > now && value <= now + ttl;
}

export function parseSignal(value: unknown, now = Date.now()): SignalFrame | null {
  if (!exactRecord(value, ['type', 'from', 'to', 'id', 'expiresAt', 'sealed']) ||
      (value.type !== 'offer' && value.type !== 'answer') || !signalId(value.from) || !signalId(value.to) ||
      value.from === value.to || !signalId(value.id) || !expires(value.expiresAt, now, SIGNAL_TTL_MS) ||
      !decodeSignalBytes(value.sealed, MIN_SIGNAL_CIPHERTEXT_BYTES, MAX_SIGNAL_CIPHERTEXT_BYTES)) return null;
  return { type: value.type, from: value.from, to: value.to, id: value.id, expiresAt: value.expiresAt, sealed: value.sealed as string };
}

export function parseBrokerRequest(value: unknown, now = Date.now()): BrokerRequest | null {
  if (!value || typeof value !== 'object') return null;
  const type = (value as Record<string, unknown>).type;
  switch (type) {
    case 'grant': {
      if (!exactRecord(value, ['type', 'authority', 'peer', 'revision', 'grant']) || !signalId(value.authority) ||
          !signalId(value.peer) || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1) return null;
      const grant = value.grant;
      if (grant === null) return { type, authority: value.authority, peer: value.peer, revision: value.revision, grant };
      if (!exactRecord(grant, ['digest', 'expiresAt']) || !signalId(grant.digest) || !expires(grant.expiresAt, now, BROKER_GRANT_HORIZON_MS)) return null;
      return { type, authority: value.authority, peer: value.peer, revision: value.revision, grant: { digest: grant.digest, expiresAt: grant.expiresAt } };
    }
    case 'credential':
      if (!exactRecord(value, ['type', 'namespace', 'peer', 'secret']) || !signalId(value.namespace) || !signalId(value.peer) || !signalId(value.secret)) return null;
      return { type, namespace: value.namespace, peer: value.peer, secret: value.secret };
    case 'signal': {
      if (!exactRecord(value, ['type', 'frame'])) return null;
      const frame = parseSignal(value.frame, now);
      return frame && { type, frame };
    }
    case 'poll': {
      if (!exactRecord(value, ['type', 'kind', 'received']) || (value.kind !== 'offer' && value.kind !== 'answer') ||
          !Array.isArray(value.received) || value.received.length > SIGNAL_BATCH_SIZE) return null;
      const received: SignalReceipt[] = [];
      for (const receipt of value.received) {
        if (!exactRecord(receipt, ['from', 'id']) || !signalId(receipt.from) || !signalId(receipt.id)) return null;
        received.push({ from: receipt.from, id: receipt.id });
      }
      return { type, kind: value.kind, received };
    }
    default: return null;
  }
}
