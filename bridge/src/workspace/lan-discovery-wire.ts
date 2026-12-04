import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { importPublicKey } from '../security/crypto.js';
import type { EndpointPublic } from '../security/protocol.js';

const DOMAIN = 'ftown-workspace-lan-discovery-v1';
const QUERY = 1;
const ANSWER = 2;
const NONCE_BYTES = 16;
const QUERY_PREFIX_BYTES = 1 + NONCE_BYTES + 6;
const ANSWER_PREFIX_BYTES = 1 + NONCE_BYTES + 12;
const MAX_QUERY_AGE_MS = 30_000;
const MAX_CLOCK_SKEW_MS = 15_000;
export const LAN_QUERY_REPLAY_MS = MAX_QUERY_AGE_MS + MAX_CLOCK_SKEW_MS;

export interface LanDiscoverySource { address: string; port: number }

interface DiscoveryKeys { query: Buffer; answer: Buffer }

export function decodeLanPairSecret(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return;
  const secret = Buffer.from(value, 'base64url');
  if (secret.toString('base64url') === value) return secret;
}

export function deriveLanPairKeys(workspaceId: string, localId: string, remoteId: string, secret: Buffer, source = 'pinned-tls'): DiscoveryKeys {
  const pair = [localId, remoteId].sort();
  const keys = Buffer.from(hkdfSync('sha256', secret, workspaceId, JSON.stringify([DOMAIN, source, ...pair]), 64));
  return { query: keys.subarray(0, 32), answer: keys.subarray(32) };
}

export async function deriveLanDiscoveryKeys(workspaceId: string, localId: string, privateKey: CryptoKey, peer: EndpointPublic): Promise<DiscoveryKeys> {
  const publicKey = await importPublicKey(peer.publicKey);
  const secret = Buffer.from(await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
  try {
    return deriveLanPairKeys(workspaceId, localId, peer.id, secret, 'ecdh');
  } finally {
    secret.fill(0);
  }
}

function boundSource(senderId: string, source: LanDiscoverySource): Buffer {
  return Buffer.from(JSON.stringify([senderId, source.address, source.port]));
}

export function createLanQuery(keys: DiscoveryKeys, senderId: string, source: LanDiscoverySource, now: number) {
  const prefix = Buffer.alloc(QUERY_PREFIX_BYTES);
  prefix[0] = QUERY;
  const nonce = randomBytes(NONCE_BYTES);
  nonce.copy(prefix, 1);
  prefix.writeUIntBE(now, 1 + NONCE_BYTES, 6);
  const tag = createHmac('sha256', keys.query).update(prefix).update(boundSource(senderId, source)).digest();
  return { nonce, frame: Buffer.concat([prefix, tag]) };
}

export function parseLanQuery(frame: Buffer, now: number) {
  if (frame.length !== QUERY_PREFIX_BYTES + 32 || frame[0] !== QUERY) return;
  const issuedAt = frame.readUIntBE(1 + NONCE_BYTES, 6);
  if (issuedAt < now - MAX_QUERY_AGE_MS || issuedAt > now + MAX_CLOCK_SKEW_MS) return;
  return { nonce: frame.subarray(1, 1 + NONCE_BYTES), prefix: frame.subarray(0, QUERY_PREFIX_BYTES), tag: frame.subarray(QUERY_PREFIX_BYTES) };
}

export function matchesLanQuery(keys: DiscoveryKeys, query: NonNullable<ReturnType<typeof parseLanQuery>>, senderId: string, source: LanDiscoverySource): boolean {
  const expected = createHmac('sha256', keys.query).update(query.prefix).update(boundSource(senderId, source)).digest();
  return timingSafeEqual(expected, query.tag);
}

export function createLanAnswer(keys: DiscoveryKeys, nonce: Buffer, senderId: string, source: LanDiscoverySource, listenerPort: number): Buffer {
  const iv = randomBytes(12);
  const prefix = Buffer.concat([Buffer.from([ANSWER]), nonce, iv]);
  const cipher = createCipheriv('aes-256-gcm', keys.answer, iv);
  cipher.setAAD(Buffer.concat([prefix, boundSource(senderId, source)]));
  const port = Buffer.alloc(2);
  port.writeUInt16BE(listenerPort);
  return Buffer.concat([prefix, cipher.update(port), cipher.final(), cipher.getAuthTag()]);
}

export function lanAnswerNonce(frame: Buffer): string | undefined {
  if (frame.length === ANSWER_PREFIX_BYTES + 2 + 16 && frame[0] === ANSWER) return frame.toString('base64url', 1, 1 + NONCE_BYTES);
}

export function openLanAnswer(keys: DiscoveryKeys, frame: Buffer, senderId: string, source: LanDiscoverySource): number | undefined {
  try {
    const iv = frame.subarray(1 + NONCE_BYTES, ANSWER_PREFIX_BYTES);
    const cipher = createDecipheriv('aes-256-gcm', keys.answer, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.concat([frame.subarray(0, ANSWER_PREFIX_BYTES), boundSource(senderId, source)]));
    cipher.setAuthTag(frame.subarray(ANSWER_PREFIX_BYTES + 2));
    const port = Buffer.concat([cipher.update(frame.subarray(ANSWER_PREFIX_BYTES, ANSWER_PREFIX_BYTES + 2)), cipher.final()]).readUInt16BE();
    return port || undefined;
  } catch {
    return;
  }
}
