import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const scripts = dirname(fileURLToPath(import.meta.url));
const invoke = (name, ...args) => run(process.execPath, [join(scripts, name + '-native-client.mjs'), ...args]);

async function signingKey(scratch, label) {
  const key = generateKeyPairSync('ml-dsa-87');
  const pem = join(scratch, label + '.pem');
  const publicKey = join(scratch, label + '.pub.pem');
  const pin = createHash('sha256').update(key.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  await writeFile(pem, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await writeFile(publicKey, key.publicKey.export({ type: 'spki', format: 'pem' }));
  return { pem, publicKey, pin };
}

async function signedRelease(scratch, revision, content, key) {
  const dir = await mkdtemp(join(scratch, 'release-'));
  const file = join(dir, 'ftown-native-fixture-r' + revision);
  await writeFile(file, content);
  await writeFile(file + '.json', JSON.stringify({ format: 1, platform: process.platform, arch: process.arch, revision,
    bytes: Buffer.byteLength(content), filename: basename(file), sha512: createHash('sha512').update(content).digest('hex') }));
  await invoke('sign', key.pem, file + '.json', file + '.sig');
  return [key.publicKey, key.pin, '1', file + '.json', file + '.sig', file];
}

test('parallel updates preserve the highest signed revision, signer and exact release, including after launcher loss', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'ftown-install-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const dir = join(scratch, 'install');
  await mkdir(dir, { mode: 0o700 });
  const launcher = join(dir, 'ftown');
  const owner = await signingKey(scratch, 'owner');
  const other = await signingKey(scratch, 'other');
  const [first, second, third, alternate, foreign] = await Promise.all([
    signedRelease(scratch, 1, 'first', owner), signedRelease(scratch, 2, 'second', owner),
    signedRelease(scratch, 3, 'third', owner), signedRelease(scratch, 3, 'alternative', owner),
    signedRelease(scratch, 4, 'foreign', other),
  ]);
  const install = args => invoke('install', dir, ...args);
  await install(first);
  const upgrades = await Promise.allSettled([install(second), install(third)]);
  assert.equal(upgrades[1].status, 'fulfilled');
  if (upgrades[0].status === 'rejected') assert.match(upgrades[0].reason.message, /prevents rollback/);
  assert.equal(await readFile(launcher, 'utf8'), 'third');
  await assert.rejects(install(alternate), /key or revision conflicts/);
  await assert.rejects(install(foreign), /key or revision conflicts/);
  await rm(launcher);
  await assert.rejects(install(first), /prevents rollback/);
  await invoke('install', '--repair', dir);
  assert.equal(await readFile(launcher, 'utf8'), 'third');
  await chmod(launcher, 0o700);
  await writeFile(launcher, 'damaged');
  await assert.rejects(invoke('install', '--repair', dir), /damaged/);
  await install(third);
  assert.equal(await readFile(launcher, 'utf8'), 'third');

  const damaged = await signedRelease(scratch, 4, 'fourth', owner);
  await writeFile(damaged.at(-1), 'broken');
  await assert.rejects(install(damaged), /does not match/);
  assert.equal(await readFile(launcher, 'utf8'), 'third');
});
