import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  generateKeyPairSync, hkdfSync, randomBytes, type KeyObject, type KeyPairKeyObjectResult,
} from 'node:crypto';
import * as nativeCrypto from 'node:crypto';
import { signPq, verifyPq } from './authority.js';
import { decodeSignalBytes, exactRecord, MAX_SIGNAL_CIPHERTEXT_BYTES, newSignalId, parseSignal, rendezvousCapabilityDigest, type SignalFrame } from './rendezvous-wire.js';

const ML_KEM_BYTES = 1568;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ML_DSA_BYTES = 4627;
const MAX_SDP_BYTES = 20_000;
const { encapsulate, decapsulate } = nativeCrypto as typeof nativeCrypto & {
  encapsulate(key: KeyObject): { ciphertext: Buffer; sharedKey: Buffer };
  decapsulate(key: KeyObject, ciphertext: Buffer): Buffer;
};

export interface RendezvousDescription { pairId: string; sdp: string }
export type SignalHeader = Omit<SignalFrame, 'sealed'>;

export function workspaceRendezvousCryptoAvailable(): boolean {
  return typeof encapsulate === 'function' && typeof decapsulate === 'function';
}

function createRendezvousEncryptionKey(): { publicKey: string; privateKey: string } {
  const generate = generateKeyPairSync as unknown as (algorithm: 'ml-kem-1024') => KeyPairKeyObjectResult;
  const pair = generate('ml-kem-1024');
  return {
    publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    privateKey: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}

export function createRendezvousIdentity() {
  const secret = newSignalId();
  return { ...createRendezvousEncryptionKey(), secret, digest: rendezvousCapabilityDigest(secret) };
}

function kemPublicKey(value: string) {
  const der = decodeSignalBytes(value, 1590);
  if (!der) throw new Error('Invalid rendezvous encryption key');
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (String(key.asymmetricKeyType) !== 'ml-kem-1024' || !key.export({ format: 'der', type: 'spki' }).equals(der)) {
    throw new Error('Invalid rendezvous encryption key');
  }
  return key;
}

function description(value: unknown): RendezvousDescription | null {
  if (!exactRecord(value, ['pairId', 'sdp']) || typeof value.pairId !== 'string' ||
      !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(value.pairId) ||
      typeof value.sdp !== 'string' || Buffer.byteLength(value.sdp) > MAX_SDP_BYTES ||
      !/^v=0\r?\n/.test(value.sdp) || /\r(?!\n)/.test(value.sdp) ||
      /(?:^|\n)\s*a=candidate:[^\r\n]*\btyp\s+relay\b/i.test(value.sdp)) return null;
  return { pairId: value.pairId, sdp: value.sdp };
}

/** What a sealed body is for. It is part of the signed and encrypted context, so a body of one kind never opens as another. */
type SealedKind = 'rendezvous/description' | 'membership/renewal';

function associatedData(kind: SealedKind, workspaceId: string, frame: SignalHeader): Buffer {
  return Buffer.from(JSON.stringify([
    `ftown/workspace/${kind}/v1`, workspaceId, frame.type, frame.from, frame.to, frame.id, frame.expiresAt,
  ]));
}

function signingInput(aad: Buffer, body: Buffer): Buffer {
  return createHash('sha512').update(aad).update(body).digest();
}

function cipherKey(secret: Buffer, aad: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha512', secret, Buffer.alloc(0), aad, 32));
}

function seal(kind: SealedKind, workspaceId: string, frame: SignalHeader, body: Buffer, signingKey: string, recipientKey: string): SignalFrame {
  const aad = associatedData(kind, workspaceId, frame);
  const signature = decodeSignalBytes(signPq(signingKey, signingInput(aad, body)), ML_DSA_BYTES);
  if (!signature) throw new Error('Invalid rendezvous signing key');
  const { ciphertext, sharedKey } = encapsulate(kemPublicKey(recipientKey));
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', cipherKey(sharedKey, aad), nonce);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(signature), cipher.update(body), cipher.final()]);
  const payload = Buffer.concat([ciphertext, nonce, cipher.getAuthTag(), encrypted]);
  if (payload.length > MAX_SIGNAL_CIPHERTEXT_BYTES) throw new Error('Sealed workspace signal exceeds limit');
  return { ...frame, sealed: payload.toString('base64url') };
}

function open(kind: SealedKind, workspaceId: string, candidate: SignalFrame, decryptionKey: string, senderKey: string): Buffer | null {
  const frame = parseSignal(candidate);
  if (!frame) return null;
  const overhead = ML_KEM_BYTES + NONCE_BYTES + TAG_BYTES;
  const payload = decodeSignalBytes(frame.sealed, overhead + ML_DSA_BYTES + 1, MAX_SIGNAL_CIPHERTEXT_BYTES);
  if (!payload) return null;
  const aad = associatedData(kind, workspaceId, frame);
  try {
    const secret = decapsulate(createPrivateKey(decryptionKey), payload.subarray(0, ML_KEM_BYTES));
    const nonceEnd = ML_KEM_BYTES + NONCE_BYTES;
    const cipher = createDecipheriv('aes-256-gcm', cipherKey(secret, aad), payload.subarray(ML_KEM_BYTES, nonceEnd));
    cipher.setAAD(aad);
    cipher.setAuthTag(payload.subarray(nonceEnd, overhead));
    const clear = Buffer.concat([cipher.update(payload.subarray(overhead)), cipher.final()]);
    const body = clear.subarray(ML_DSA_BYTES);
    if (!verifyPq(senderKey, signingInput(aad, body), clear.subarray(0, ML_DSA_BYTES).toString('base64url'))) return null;
    return body;
  } catch { return null; }
}

export function sealRendezvousDescription(
  workspaceId: string, frame: SignalHeader, content: RendezvousDescription, signingKey: string, recipientKey: string,
): SignalFrame {
  const parsed = description(content);
  if (!parsed) throw new Error('Invalid rendezvous description');
  return seal('rendezvous/description', workspaceId, frame, Buffer.from(parsed.pairId + parsed.sdp), signingKey, recipientKey);
}

export function openRendezvousDescription(
  workspaceId: string, candidate: SignalFrame, decryptionKey: string, senderKey: string,
): RendezvousDescription | null {
  const body = open('rendezvous/description', workspaceId, candidate, decryptionKey, senderKey);
  return body && description({ pairId: body.subarray(0, 36).toString('utf8'), sdp: body.subarray(36).toString('utf8') });
}

/** A message about the signed member list. The caller checks the value: this proves only who sent it and keeps it from the relay. */
export function sealMembershipMessage(
  workspaceId: string, frame: SignalHeader, content: unknown, signingKey: string, recipientKey: string,
): SignalFrame {
  return seal('membership/renewal', workspaceId, frame, Buffer.from(JSON.stringify(content)), signingKey, recipientKey);
}

export function openMembershipMessage(
  workspaceId: string, candidate: SignalFrame, decryptionKey: string, senderKey: string,
): unknown {
  const body = open('membership/renewal', workspaceId, candidate, decryptionKey, senderKey);
  if (!body) return null;
  try { return JSON.parse(body.toString('utf8')) as unknown; } catch { return null; }
}
