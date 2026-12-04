import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

test('offline native release verification pins the release key, exact artifact and revision floor', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-release-verify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const verifier = fileURLToPath(new URL('./verify-native-client.mjs', import.meta.url));
  const releaseKey = generateKeyPairSync('ml-dsa-87');
  const keyFile = join(dir, 'trust.pem');
  const manifestFile = join(dir, 'manifest.json');
  const signatureFile = join(dir, 'manifest.sig');
  const artifactFile = join(dir, 'ftown-native-test.bundle');
  const spki = releaseKey.publicKey.export({ format: 'der', type: 'spki' });
  const pin = createHash('sha256').update(spki).digest('hex');
  const artifact = Buffer.from('synthetic release artifact');
  const manifest = Buffer.from(JSON.stringify({ format: 1, platform: process.platform, arch: process.arch, revision: 5,
    filename: basename(artifactFile), bytes: artifact.length, sha512: createHash('sha512').update(artifact).digest('hex') }));
  const signature = sign(null, Buffer.concat([Buffer.from('ftown/native-client-release/v1\0'), manifest]), releaseKey.privateKey);
  await Promise.all([
    writeFile(keyFile, releaseKey.publicKey.export({ format: 'pem', type: 'spki' })), writeFile(manifestFile, manifest),
    writeFile(signatureFile, signature), writeFile(artifactFile, artifact),
  ]);

  const verify = (trustedPin, floor) => run(process.execPath, [verifier, keyFile, trustedPin, floor, manifestFile, signatureFile, artifactFile]);
  assert.match((await verify(pin, '5')).stdout, /Verified FTown native client release revision 5/);
  await assert.rejects(verify('0'.repeat(64), '5'), /does not match the trusted ML-DSA-87 fingerprint/);
  await assert.rejects(verify(pin, '6'), /release manifest or rollback/);
  const tampered = Buffer.from(artifact);
  tampered[0] ^= 1;
  await writeFile(artifactFile, tampered);
  await assert.rejects(verify(pin, '5'), /Artifact does not match signed release/);
  await writeFile(manifestFile, Buffer.concat([manifest, Buffer.from('\n')]));
  await assert.rejects(verify(pin, '5'), /Invalid ML-DSA-87 release signature/);
});
