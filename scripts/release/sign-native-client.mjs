#!/usr/bin/env node
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { domain, openRegular, readSmall } from './verify-native-client.mjs';

async function main([externalKeyPath, manifestPath, signaturePath, ...extra]) {
  if (!signaturePath || extra.length) throw new Error('Usage: node sign-native-client.mjs <private-key.pem> <manifest.json> <manifest.sig>');
  const file = await openRegular(externalKeyPath, 16384);
  let privateKey;
  try {
    const stat = await file.stat();
    if (stat.mode & 0o077 || stat.uid !== process.getuid()) throw new Error('Release signing key must be owner-only');
    privateKey = createPrivateKey(await file.readFile());
  } finally { await file.close(); }
  if (String(createPublicKey(privateKey).asymmetricKeyType) !== 'ml-dsa-87') throw new Error('An ML-DSA-87 signing key is required');
  const manifest = await readSmall(manifestPath, 8192);
  await writeFile(signaturePath, sign(null, Buffer.concat([domain, manifest]), privateKey), { flag: 'wx' });
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
