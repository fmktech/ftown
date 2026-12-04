import { exactRecord, parseSignal, signalId, type SignalFrame } from './rendezvous-wire.js';

export const REMOTE_INVITE_PATH = '/api/workspace/rendezvous/invite';
export const REMOTE_INVITE_TTL_MS = 600_000;

export type RemoteInviteSignal =
  | { type: 'open'; key: string; writer: string; applicant: string; digest: string; expiresAt: number }
  | { type: 'offer' | 'answer'; key: string; slot: string; frame: SignalFrame }
  | { type: 'read-offer' | 'read-answer' | 'cancel'; key: string; slot: string };

export function parseRemoteInviteSignal(value: unknown, now = Date.now()): RemoteInviteSignal | null {
  if (!value || typeof value !== 'object') return null;
  const { type, key } = value as Record<string, unknown>;
  if (!signalId(key)) return null;
  if (type === 'open') {
    if (!exactRecord(value, ['type', 'key', 'writer', 'applicant', 'digest', 'expiresAt']) ||
        !signalId(value.writer) || !signalId(value.applicant) || value.writer === value.applicant ||
        !signalId(value.digest) || typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) ||
        value.expiresAt <= now || value.expiresAt > now + REMOTE_INVITE_TTL_MS) return null;
    return { type, key, writer: value.writer, applicant: value.applicant, digest: value.digest, expiresAt: value.expiresAt };
  }
  const { slot } = value as Record<string, unknown>;
  if (!signalId(slot)) return null;
  if (type === 'offer' || type === 'answer') {
    if (!exactRecord(value, ['type', 'key', 'slot', 'frame'])) return null;
    const frame = parseSignal(value.frame, now);
    return frame?.type === type && frame.id === slot ? { type, key, slot, frame } : null;
  }
  if ((type === 'read-offer' || type === 'read-answer' || type === 'cancel') &&
      exactRecord(value, ['type', 'key', 'slot'])) return { type, key, slot };
  return null;
}

export function remoteBrokerOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password)
    throw new Error('Remote enrollment requires an explicit HTTPS signal broker origin');
  return value;
}
