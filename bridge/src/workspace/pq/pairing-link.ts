import { fromBase64Url, fromUtf8, toBase64Url, utf8 } from './bytes.js';
import { validAccountOrigin } from './ledger-core.js';

/** Everything a browser needs to start enrollment. It travels only in the URL fragment. */
export interface WorkspacePairingLink {
  version: 1;
  workspaceId: string;
  namespace: string;
  writerId: string;
  /** Base64url SHA-256 of the writer's ML-DSA-87 SubjectPublicKeyInfo DER bytes. */
  writerKeyDigest: string;
  inviteId: string;
  secret: string;
  expiresAt: number;
  origin: string;
}

const PREFIX = '#pair=';
const MAX_FRAGMENT = 1024;
const KEYS = ['e', 'i', 'k', 'n', 'o', 's', 'v', 'w', 'wr'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function id32(value: unknown): value is string {
  try {
    fromBase64Url(value, 32);
    return true;
  } catch {
    return false;
  }
}
function pageOrigin(origin: unknown): origin is string {
  if (typeof origin !== 'string') return false;
  try {
    return validAccountOrigin(origin, new URL(origin).hostname);
  } catch {
    return false;
  }
}
function check(link: WorkspacePairingLink, origin: string, now: number): WorkspacePairingLink {
  if (
    link.version !== 1 ||
    !id32(link.workspaceId) ||
    !id32(link.namespace) ||
    !id32(link.writerId) ||
    !id32(link.writerKeyDigest) ||
    !id32(link.secret) ||
    typeof link.inviteId !== 'string' ||
    !UUID.test(link.inviteId) ||
    !Number.isSafeInteger(link.expiresAt) ||
    link.expiresAt <= now ||
    !pageOrigin(link.origin) ||
    link.origin !== origin
  )
    throw new Error('Invalid workspace pairing link');
  return link;
}

export function createWorkspacePairingLink(link: WorkspacePairingLink): string {
  check(link, link.origin, 0);
  const fragment =
    PREFIX +
    toBase64Url(
      utf8(
        JSON.stringify({
          v: link.version,
          w: link.workspaceId,
          n: link.namespace,
          wr: link.writerId,
          k: link.writerKeyDigest,
          i: link.inviteId,
          s: link.secret,
          e: link.expiresAt,
          o: link.origin,
        }),
      ),
    );
  if (fragment.length > MAX_FRAGMENT) throw new Error('Workspace pairing link is too long');
  return link.origin + '/workspace/connect' + fragment;
}

export function parseWorkspacePairingLink(hash: string, origin: string, now = Date.now()): WorkspacePairingLink {
  if (typeof hash !== 'string' || hash.length > MAX_FRAGMENT || !hash.startsWith(PREFIX))
    throw new Error('Invalid workspace pairing link');
  let value: unknown;
  try {
    value = JSON.parse(fromUtf8(fromBase64Url(hash.slice(PREFIX.length), 1, MAX_FRAGMENT)));
  } catch {
    throw new Error('Invalid workspace pairing link');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid workspace pairing link');
  const keys = Object.keys(value).sort();
  if (keys.length !== KEYS.length || keys.some((key, index) => key !== KEYS[index]))
    throw new Error('Invalid workspace pairing link');
  const v = value as Record<(typeof KEYS)[number], unknown>;
  return check(
    {
      version: v.v as 1,
      workspaceId: v.w as string,
      namespace: v.n as string,
      writerId: v.wr as string,
      writerKeyDigest: v.k as string,
      inviteId: v.i as string,
      secret: v.s as string,
      expiresAt: v.e as number,
      origin: v.o as string,
    },
    origin,
    now,
  );
}
