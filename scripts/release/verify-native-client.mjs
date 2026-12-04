#!/usr/bin/env node
import { createHash, createPublicKey, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const domain = Buffer.from('ftown/native-client-release/v1\0', 'utf8');
const spkiPrefix = Buffer.from('30820a32300b060960864801650304031303820a2100', 'hex');
export const maxArtifactBytes = 1024 ** 3;

export async function openRegular(path, maxBytes) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw new Error('Invalid verification input file');
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function readSmall(path, maxBytes) {
  const file = await openRegular(path, maxBytes);
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, end: maxBytes })) {
      bytes += chunk.length;
      chunks.push(chunk);
    }
    if (!bytes || bytes > maxBytes) throw new Error('Invalid verification input size');
    return Buffer.concat(chunks, bytes);
  } finally { await file.close(); }
}

export async function verifyNativeClient([keyPath, fingerprint, minimumRevision, manifestPath, signaturePath, artifactPath, ...extra]) {
  if (!artifactPath || extra.length || !/^[a-f0-9]{64}$/.test(fingerprint) || !/^[1-9]\d{0,14}$/.test(minimumRevision)) {
    throw new Error('Usage: node verify-native-client.mjs <release-public-key.pem> <pinned-spki-sha256> <minimum-revision> <manifest.json> <manifest.sig> <artifact>');
  }
  const [keyBytes, manifestBytes, signature] = await Promise.all([
    readSmall(keyPath, 8192), readSmall(manifestPath, 8192), readSmall(signaturePath, 4627),
  ]);
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/.test(keyBytes.toString('ascii'))) {
    throw new Error('Expected an ML-DSA-87 release public key');
  }
  const key = createPublicKey(keyBytes);
  const spki = key.export({ format: 'der', type: 'spki' });
  if (spki.length !== spkiPrefix.length + 2592 || !spki.subarray(0, spkiPrefix.length).equals(spkiPrefix)
    || createHash('sha256').update(spki).digest('hex') !== fingerprint) throw new Error('Release key does not match the trusted ML-DSA-87 fingerprint');
  if (signature.length !== 4627 || !verify(null, Buffer.concat([domain, manifestBytes]), key, signature)) {
    throw new Error('Invalid ML-DSA-87 release signature');
  }

  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (!manifest || typeof manifest !== 'object' || Object.keys(manifest).sort().join(',') !== 'arch,bytes,filename,format,platform,revision,sha512'
    || manifest.format !== 1 || !Number.isSafeInteger(manifest.revision) || manifest.revision < Number(minimumRevision)
    || manifest.revision > 999_999_999_999_999 || manifest.platform !== process.platform || manifest.arch !== process.arch
    || typeof manifest.filename !== 'string' || !/^ftown-native-[a-zA-Z0-9._-]{1,120}$/.test(manifest.filename)
    || manifest.filename !== basename(artifactPath) || !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 1 || manifest.bytes > maxArtifactBytes
    || typeof manifest.sha512 !== 'string' || !/^[a-f0-9]{128}$/.test(manifest.sha512)) {
    throw new Error('Unexpected native client release manifest or rollback');
  }

  const artifact = await openRegular(artifactPath, manifest.bytes);
  try {
    const hash = createHash('sha512');
    let bytes = 0;
    for await (const chunk of artifact.createReadStream({ autoClose: false, end: manifest.bytes })) {
      bytes += chunk.length;
      hash.update(chunk);
    }
    if (bytes !== manifest.bytes || hash.digest('hex') !== manifest.sha512) throw new Error('Artifact does not match signed release');
  } finally { await artifact.close(); }
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  verifyNativeClient(process.argv.slice(2)).then(manifest => {
    console.log(`Verified FTown native client release revision ${manifest.revision}.`);
  }).catch(error => {
    console.error(`FTown release verification failed: ${error.message}`);
    process.exitCode = 1;
  });
}
