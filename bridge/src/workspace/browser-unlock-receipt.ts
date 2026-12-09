import { randomBytes } from 'node:crypto';
import { challenge, signPq, verifyPq } from './authority.js';
import { WORKSPACE_BROWSER_UNLOCK_MS } from './browser-unlock-lifetime.js';
import { COMPATIBLE_UNLOCK_NONCE_MARKER, WORKSPACE_UNLOCK_NONCE_PREFIX, type WorkspaceUnlockReceipt } from './pq/session-protocol.js';

const domain = 'pq-browser-workspace-unlock-v1';

// Both the authenticator and the issuing bridge sign the nonce. Its timestamp
// and generation remain verifiable on every bridge without contacting the issuer.
export function unlockNonce(now: number, generation: number): string {
  const bytes = randomBytes(32);
  if (generation <= 0xffff_ffff && now >= 0 && now < 2 ** 48) {
    bytes.write(WORKSPACE_UNLOCK_NONCE_PREFIX, 0, 'ascii');
    bytes.writeUIntBE(Math.floor(now), 6, 6);
    bytes.writeUInt32BE(generation, 12);
    bytes.write(COMPATIBLE_UNLOCK_NONCE_MARKER, 16, 'ascii');
  }
  return bytes.toString('base64url');
}

export function nonceDeadline(nonce: string, generation: number, now: number, lifetimeMs = WORKSPACE_BROWSER_UNLOCK_MS): number | null {
  const bytes = Buffer.from(nonce, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== nonce ||
      !bytes.subarray(0, 6).equals(Buffer.from(WORKSPACE_UNLOCK_NONCE_PREFIX)) || bytes.readUInt32BE(12) !== generation) return null;
  const issuedAt = bytes.readUIntBE(6, 6);
  const expiresAt = issuedAt + lifetimeMs;
  // Allow small differences between the issuing and receiving bridge clocks.
  if (issuedAt > now + 60_000 || expiresAt <= now) return null;
  return expiresAt;
}

export function issueUnlockReceipt(key: string, body: WorkspaceUnlockReceipt['body']): WorkspaceUnlockReceipt {
  return { body, signature: signPq(key, challenge(domain, body)) };
}

export function validUnlockReceipt(receipt: WorkspaceUnlockReceipt, issuerKey: string, now: number): boolean {
  const { body } = receipt;
  const maximum = nonceDeadline(body.nonce, body.generation, now);
  return maximum !== null && body.expiresAt > now && body.expiresAt <= maximum &&
    verifyPq(issuerKey, challenge(domain, body), receipt.signature);
}
