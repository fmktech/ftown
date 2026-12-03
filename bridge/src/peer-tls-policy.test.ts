import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadPeerTlsPolicy } from './peer-tls-policy.js';

test('an authenticated endpoint keeps its minimum transport profile across bridge restarts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-peer-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const local = randomBytes(32).toString('base64url');
  const remote = randomBytes(32).toString('base64url');
  const policy = loadPeerTlsPolicy(dir, local);
  assert.equal(policy.has(remote), false);
  policy.remember(remote);
  assert.equal(loadPeerTlsPolicy(dir, local).has(remote), true);
  assert.equal(loadPeerTlsPolicy(dir, remote).has(remote), false);
  assert.throws(() => loadPeerTlsPolicy(dir, local, 'typo'), /prefer, required or pinned/);
});
