import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readPeerPins, readPeerTrust, rebindLocalPins, revokePeerPin, rotatePeerPin, trustPeer } from './peer-pq-trust.js';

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
  assert.throws(() => readPeerPins(dir, other), /another local endpoint/);
  revokePeerPin(dir, local, remote);
  assert.throws(() => trustPeer(dir, local, 'studio', remote, fp), /revoked/);
  assert.equal(readPeerPins(dir, local)[0].revoked, 1);
});


test('rotation compares the full previous binding, preserves revocations on conflict, and permanently retires replaced identities', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-pq-rotation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = () => randomBytes(32).toString('base64url');
  const [local, oldEndpoint, newEndpoint, otherEndpoint, newLocal] = Array.from({ length: 5 }, id);
  const [oldCert, newCert, otherCert, latestCert] = ['11', '22', '33', '44'].map(octet => Array(32).fill(octet).join(':'));
  trustPeer(dir, local, 'studio', oldEndpoint, oldCert);
  trustPeer(dir, local, 'air', otherEndpoint, otherCert);
  revokePeerPin(dir, local, otherEndpoint);
  const rotate = (oldId: string, oldFp: string, newId: string, newFp: string) =>
    rotatePeerPin(dir, local, 'studio', oldId, oldFp, newId, newFp);
  assert.throws(() => rotate(oldEndpoint, oldCert, newEndpoint, otherCert), /conflicts/);
  assert.equal(readPeerTrust(dir, local).retiredFingerprints.size, 0);

  rotate(oldEndpoint, oldCert, oldEndpoint, newCert);
  assert.throws(() => rotate(oldEndpoint, oldCert, newEndpoint, oldCert), /does not match/);
  assert.throws(() => rotate(oldEndpoint, newCert, newEndpoint, oldCert), /retired/);
  rotate(oldEndpoint, newCert, newEndpoint, newCert);
  assert.throws(() => rotate(oldEndpoint, newCert, oldEndpoint, latestCert), /does not match/);
  assert.throws(() => trustPeer(dir, local, 'old-name', oldEndpoint, latestCert), /retired/);
  assert.throws(() => trustPeer(dir, local, 'old-name', id(), oldCert), /retired/);
  assert.throws(() => trustPeer(dir, newLocal, 'old-name', oldEndpoint, oldCert), /another local endpoint/);
  rebindLocalPins(dir, local, newLocal);
  assert.throws(() => readPeerPins(dir, local), /another local endpoint/);
  const trust = readPeerTrust(dir, newLocal);
  assert.ok(trust.retiredEndpoints.has(oldEndpoint));
  assert.ok(trust.retiredFingerprints.has(oldCert));
  assert.equal(trust.pins.find(pin => pin.endpoint === otherEndpoint)?.revoked, 1);
  assert.throws(() => rotatePeerPin(dir, newLocal, 'air', otherEndpoint, otherCert, otherEndpoint, latestCert), /both keys/);
  rotatePeerPin(dir, newLocal, 'air', otherEndpoint, otherCert, id(), latestCert);
  assert.throws(() => trustPeer(dir, newLocal, 'old-air', otherEndpoint, otherCert), /retired/);
});
