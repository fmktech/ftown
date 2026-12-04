import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPeerPqIdentity } from './peer-pq-identity.js';
import { rotatePeerPin, trustPeer } from './peer-pq-trust.js';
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
  assert.equal(loadPeerTlsPolicy(dir, remote).has(remote), true);
  assert.throws(() => loadPeerTlsPolicy(dir, local, 'typo'), /prefer, required or pinned/);
});

test('a restarted bridge keeps retired endpoints and certificates out of first-contact routes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-peer-policy-rotate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [local, oldId, current, unknown] = Array.from({ length: 4 }, () => randomBytes(32).toString('base64url'));
  const oldCert = Array(32).fill('11').join(':'), replacement = Array(32).fill('22').join(':');
  await createPeerPqIdentity(dir);
  trustPeer(dir, local, 'studio', oldId, oldCert);
  rotatePeerPin(dir, local, 'studio', oldId, oldCert, current, replacement);
  const trust = loadPeerTlsPolicy(dir, local, 'prefer').independentTrust!;
  assert.equal(trust.accepts!('other', unknown), true);
  assert.equal(trust.accepts!('other', oldId), false);
  assert.equal(trust.acceptsFingerprint!(unknown, oldCert), false);
  assert.equal(trust.acceptsFingerprint!(unknown, replacement), false);
  assert.equal(trust.acceptsFingerprint!(current, replacement), true);
  assert.throws(() => loadPeerTlsPolicy(dir, unknown, 'prefer'), /another local endpoint/);
});
