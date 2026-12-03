import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readPeerPins, revokePeerPin, trustPeer } from './peer-pq-trust.js';

test('independent peer pins are idempotent, unique per local identity, and survive revocation without rollback', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-pq-pins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = () => randomBytes(32).toString('base64url');
  const local = id(), remote = id(), other = id();
  const fp = Array(32).fill('AB').join(':');
  const next = Array(32).fill('03').join(':');
  trustPeer(dir, local, 'studio', remote, fp);
  trustPeer(dir, local, 'studio', remote, fp.toLowerCase());
  assert.throws(() => trustPeer(dir, local, 'air', other, fp), /conflicts/);
  assert.throws(() => trustPeer(dir, local, 'studio', other, next), /conflicts/);
  assert.throws(() => trustPeer(dir, local, 'air', remote, next), /conflicts/);
  assert.deepEqual(readPeerPins(dir, local), [{ bridge: 'studio', endpoint: remote, fingerprint: fp, revoked: 0 }]);
  assert.deepEqual(readPeerPins(dir, other), []);
  revokePeerPin(dir, local, remote);
  assert.throws(() => trustPeer(dir, local, 'studio', remote, fp), /revoked/);
  assert.equal(readPeerPins(dir, local)[0].revoked, 1);
});
