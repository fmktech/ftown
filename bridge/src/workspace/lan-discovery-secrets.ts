import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeLanPairSecret } from './lan-discovery-wire.js';

/** A discovery key is scoped to the exact pair of PQ certificate pins. The lower endpoint provisions it. */
export function openLanDiscoverySecrets(directory: string, scope: string, localId: string, localFingerprint: string) {
  const cache = new Map<string, string | undefined>();
  function pathFor(peerId: string, fingerprint: string): string {
    const binding = createHash('sha256').update(JSON.stringify([scope, localId, localFingerprint, peerId, fingerprint])).digest('hex');
    return join(directory, `discovery-${binding}.key`);
  }
  function get(peerId: string, fingerprint: string): string | undefined {
    const path = pathFor(peerId, fingerprint);
    if (cache.has(path)) return cache.get(path);
    let value: string | undefined;
    try {
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
      try {
        const info = fstatSync(fd);
        if (info.isFile() && info.size === 43 && (process.platform === 'win32' || (info.mode & 0o077) === 0)) {
          const text = readFileSync(fd, 'utf8');
          if (decodeLanPairSecret(text)) value = text;
        }
      } finally { closeSync(fd); }
    } catch { /* A pair without a readable key can use a cached or manual address. */ }
    cache.set(path, value);
    return value;
  }
  function save(peerId: string, fingerprint: string, secret: string): boolean {
    const path = pathFor(peerId, fingerprint);
    if (get(peerId, fingerprint) === secret) return true;
    const temporary = path + '-' + randomUUID();
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try { writeFileSync(fd, secret); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, path);
      if (process.platform !== 'win32') {
        const dirFd = openSync(directory, 'r');
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      }
    } catch { return false; }
    finally { try { rmSync(temporary, { force: true }); } catch { /* A failed cleanup leaves only an owner-private file. */ } }
    cache.set(path, secret);
    return true;
  }
  return {
    get,
    offer(peerId: string, fingerprint: string): string | undefined {
      if (localId >= peerId) return;
      const existing = get(peerId, fingerprint);
      if (existing) return existing;
      const secret = randomBytes(32).toString('base64url');
      if (save(peerId, fingerprint, secret)) return secret;
    },
    accept(peerId: string, fingerprint: string, secret: unknown): void {
      if (peerId < localId && typeof secret === 'string' && decodeLanPairSecret(secret)) save(peerId, fingerprint, secret);
    },
  };
}
