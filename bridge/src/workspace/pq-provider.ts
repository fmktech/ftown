import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, openSync, unlinkSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Node 22 can import ML-DSA keys but its EVP wrapper cannot use them with sign(null).
// The child inherits an anonymous owner-only descriptor. Its directory entry is removed before any key bytes are written.
export function opensslPqSignature(keyPem: string, bytes: Buffer, signature?: Buffer): Buffer | boolean {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-workspace-pq-'));
  const keyPath = join(dir, 'key');
  const fd = openSync(keyPath, 'wx+', 0o600);
  try {
    unlinkSync(keyPath);
    const key = Buffer.from(keyPem);
    try {
      let offset = 0;
      while (offset < key.length) {
        offset += writeSync(fd, key, offset, key.length - offset, offset);
      }
    } finally {
      key.fill(0);
    }
    const input = join(dir, 'message');
    writeFileSync(input, bytes, { mode: 0o600 });
    const args = ['pkeyutl', signature ? '-verify' : '-sign', '-rawin', '-in', input, '-inkey', '/dev/fd/3'];
    if (signature) {
      const file = join(dir, 'signature');
      writeFileSync(file, signature, { mode: 0o600 });
      args.push('-pubin', '-sigfile', file);
    }
    const result = spawnSync('openssl', args, {
      stdio: ['ignore', 'pipe', 'pipe', fd],
      timeout: 8000,
      maxBuffer: 32768,
      windowsHide: true,
    });
    if (signature) return !result.error && result.status === 0;
    if (result.error || result.status !== 0 || result.stdout.length !== 4627)
      throw new Error('Workspace ML-DSA signing requires Node 24.8+ or OpenSSL 3.5+ with pkeyutl');
    return result.stdout;
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}
