import { createHash, createHmac, randomBytes } from 'node:crypto';

export const RENDEZVOUS_PATH = '/api/workspace/rendezvous';
export const SIGNAL_TTL_MS = 30_000;
const MIN_SIGNAL_CIPHERTEXT_BYTES = 1568 + 12 + 16 + 4627 + 36 + 4;
export const MAX_SIGNAL_CIPHERTEXT_BYTES = 27_000;
export const MAX_RENDEZVOUS_REQUEST_BYTES = 37_000;
export const SIGNAL_BATCH_SIZE = 8;
/** Mailbox credentials: every use still re-checks the grant revision, so a long lifetime only saves credential requests. */
export const BROKER_TOKEN_TTL_MS = 60 * 60_000;
export const BROKER_MAX_GRANT_TTL_MS = 24 * 60 * 60_000;
// Admission tolerates a writer clock ahead of the broker. The store caps access
// at the earlier of the writer's expiry and 24 hours from first admission.
export const BROKER_GRANT_HORIZON_MS = BROKER_MAX_GRANT_TTL_MS + 5 * 60_000;
export const RELAY_MAX_PEERS = 32;
/** Relay tokens for clients that do not ask for the long lifetime. */
export const RELAY_TOKEN_TTL_MS = 5 * 60_000;
/**
 * Relay tokens for clients that send `lifetime: 'long'`. Each renewal is a hosted request per relay connection, so the
 * lifetime bounds the steady-state request rate. The broker re-checks the grant on every renewal and never issues a token
 * past the grant's expiry.
 */
export const RELAY_LONG_TOKEN_TTL_MS = 4 * 60 * 60_000;
/** Long tokens expire together, at multiples of this period, so all renewals share one wake of the hosted database. */
const RELAY_EXPIRY_PERIOD_MS = 3.5 * 60 * 60_000;
const RELAY_MIN_LONG_TTL_MS = RELAY_LONG_TOKEN_TTL_MS - RELAY_EXPIRY_PERIOD_MS;
/** The next shared expiry at least 30 minutes and at most `RELAY_LONG_TOKEN_TTL_MS` away. */
export function relayLongExpiry(now: number): number {
  return Math.ceil((now + RELAY_MIN_LONG_TTL_MS) / RELAY_EXPIRY_PERIOD_MS) * RELAY_EXPIRY_PERIOD_MS;
}
const SHARED_RETRY_PERIOD_MS = 30 * 60_000;
/**
 * A retry delay near `ms`. Short ones are jittered. Long ones end at a shared half-hour mark, so every bridge's rare
 * retries fall together and the hosted database can sleep in between.
 */
export function sharedDelay(ms: number, now = Date.now()): number {
  if (ms < SHARED_RETRY_PERIOD_MS / 2) return Math.round(ms * (0.8 + Math.random() * 0.4));
  return Math.ceil((now + ms / 2) / SHARED_RETRY_PERIOD_MS) * SHARED_RETRY_PERIOD_MS - now + Math.round(Math.random() * 10_000);
}
export const RELAY_NAMESPACE = 'wsr';
const MAX_RELAY_URL_LENGTH = 2048;
const MAX_RELAY_JWT_LENGTH = 4096;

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
export interface BrokerGrant { digest: string; expiresAt: number; only?: string }
export type BrokerRequest =
  | { type: 'grant'; authority: string; peer: string; revision: number; grant: BrokerGrant | null }
  | { type: 'credential'; namespace: string; peer: string; secret: string }
  | { type: 'relay'; namespace: string; peer: string; secret: string; peers: string[]; lifetime?: 'long' }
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
      const scoped = exactRecord(grant, ['digest', 'expiresAt', 'only']);
      if ((!scoped && !exactRecord(grant, ['digest', 'expiresAt'])) || !signalId(grant.digest) ||
          !expires(grant.expiresAt, now, BROKER_GRANT_HORIZON_MS) || (scoped && (!signalId(grant.only) || grant.only === value.peer))) return null;
      const parsed: BrokerGrant = { digest: grant.digest, expiresAt: grant.expiresAt };
      if (scoped) parsed.only = grant.only as string;
      return { type, authority: value.authority, peer: value.peer, revision: value.revision, grant: parsed };
    }
    case 'relay': {
      const long = exactRecord(value, ['type', 'namespace', 'peer', 'secret', 'peers', 'lifetime']) && value.lifetime === 'long';
      if ((!long && !exactRecord(value, ['type', 'namespace', 'peer', 'secret', 'peers'])) || !signalId(value.namespace) || !signalId(value.peer) ||
          !signalId(value.secret) || !Array.isArray(value.peers) || value.peers.length < 1 || value.peers.length > RELAY_MAX_PEERS) return null;
      const peers = value.peers;
      if (!peers.every(peer => signalId(peer) && peer !== value.peer) || new Set(peers).size !== peers.length) return null;
      const parsed: Extract<BrokerRequest, { type: 'relay' }> = { type, namespace: value.namespace, peer: value.peer, secret: value.secret, peers: [...peers] as string[] };
      if (long) parsed.lifetime = 'long';
      return parsed;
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

export interface RelayChannelGrant { peer: string; channel: string; token: string }
export interface RelayResponse { url: string; token: string; expiresAt: number; channels: RelayChannelGrant[] }

// Relay connections are anonymous to Centrifugo, so no legacy namespace grants them anything; channel tokens alone admit them.
export function relayPairChannel(namespace: string, a: string, b: string): string {
  if (!signalId(namespace) || !signalId(a) || !signalId(b) || a === b) throw new Error('A relay channel joins two distinct rendezvous addresses');
  const [low, high] = a < b ? [a, b] : [b, a];
  return `${RELAY_NAMESPACE}:${namespace}.${low}.${high}`;
}

function relayJwt(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_RELAY_JWT_LENGTH && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

function loopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localhost');
}

/** A relay WebSocket URL: wss://, or ws:// only to a loopback host. */
export function relayUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RELAY_URL_LENGTH) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.hash) return null;
  return url.protocol === 'wss:' || (url.protocol === 'ws:' && loopbackHost(url.hostname)) ? url.href : null;
}

/** Accept only the exact user and channels this client asked for, in request order. */
export function parseRelayResponse(
  value: unknown, request: Pick<Extract<BrokerRequest, { type: 'relay' }>, 'namespace' | 'peer' | 'peers'>, now = Date.now(),
): RelayResponse | null {
  if (!exactRecord(value, ['url', 'token', 'expiresAt', 'channels']) || !relayJwt(value.token) ||
      typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= now ||
      value.expiresAt > now + RELAY_LONG_TOKEN_TTL_MS + 5 * 60_000 || !Array.isArray(value.channels) ||
      value.channels.length !== request.peers.length) return null;
  const url = relayUrl(value.url);
  if (!url) return null;
  const channels: RelayChannelGrant[] = [];
  for (const [index, entry] of value.channels.entries()) {
    const peer = request.peers[index];
    if (!exactRecord(entry, ['peer', 'channel', 'token']) || entry.peer !== peer || !relayJwt(entry.token)) return null;
    let channel: string;
    try { channel = relayPairChannel(request.namespace, request.peer, peer); } catch { return null; }
    if (entry.channel !== channel) return null;
    channels.push({ peer, channel, token: entry.token });
  }
  return { url, token: value.token, expiresAt: value.expiresAt, channels };
}
