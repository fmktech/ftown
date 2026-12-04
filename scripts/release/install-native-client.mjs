#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readlink, realpath, rename, rm, symlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { maxArtifactBytes, openRegular, verifyNativeClient } from './verify-native-client.mjs';

const release = /^\.ftown-native\/versions\/([a-f0-9]{64})\.([1-9]\d{0,14})\.([a-f0-9]{128})$/;
async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Use an owner-only installation directory');
}
async function syncDirectory(path) {
  const fd = await open(path, 'r');
  try { await fd.sync(); } finally { await fd.close(); }
}
function newest(left, right) {
  if (!left) return right;
  if (!right) return left;
  if (left.pin !== right.pin || (left.revision === right.revision && left.digest !== right.digest))
    throw new Error('Installed release key or revision conflicts with the proposed release');
  return left.revision > right.revision ? left : right;
}
async function current(root, db) {
  const recorded = db.prepare('SELECT pin, revision, digest FROM selected WHERE id=1').get() ?? null;
  if (recorded && !release.test(targetOf(recorded))) throw new Error('Invalid recorded release state');
  let target;
  try { target = await readlink(join(root, 'ftown')); }
  catch (error) { if (error.code === 'ENOENT') return recorded; throw error; }
  const parts = release.exec(target);
  if (!parts) throw new Error('The existing ftown launcher belongs to another installation');
  return newest(recorded, { pin: parts[1], revision: Number(parts[2]), digest: parts[3] });
}
const targetOf = r => '.ftown-native/versions/' + r.pin + '.' + r.revision + '.' + r.digest;
async function publish(root, db, selected) {
  const name = join(root, '.ftown-native', 'next-launcher');
  try {
    await rm(name, { force: true });
    await symlink(targetOf(selected), name);
    await rename(name, join(root, 'ftown'));
  } finally { await rm(name, { force: true }); }
  await syncDirectory(root);
  db.prepare('INSERT OR REPLACE INTO selected(id,pin,revision,digest) VALUES (1,?,?,?)').run(selected.pin, selected.revision, selected.digest);
  db.exec('COMMIT');
}
async function stage(source, destination) {
  const input = await openRegular(source, maxArtifactBytes);
  try {
    const output = await open(destination, 'wx', 0o700);
    try {
      const size = (await input.stat()).size;
      await pipeline(input.createReadStream({ end: size - 1, autoClose: true }), output.createWriteStream({ autoClose: true }));
    } finally { await output.close(); }
  } finally { await input.close(); }
}
async function main(args) {
  const repairing = args[0] === '--repair';
  if (repairing ? args.length !== 2 : args.length !== 7)
    throw new Error('Usage: node install-native-client.mjs <private-install-dir> <public-key.pem> <pinned-spki-sha256> <minimum-revision> <manifest.json> <manifest.sig> <artifact> or --repair <private-install-dir>');
  const destination = resolve(args[repairing ? 1 : 0]);
  await privateDirectory(destination);
  const root = await realpath(destination);
  await syncDirectory(dirname(root));
  const metadata = join(root, '.ftown-native');
  await privateDirectory(metadata);
  const versions = join(metadata, 'versions');
  await privateDirectory(versions);
  const lock = join(metadata, 'installation.sqlite');
  const lockFd = await open(lock, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CREAT, 0o600);
  try {
    const info = await lockFd.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Unsafe installation state');
  } finally { await lockFd.close(); }
  const db = new DatabaseSync(lock);
  const scratch = join(metadata, 'staging');
  const artifactName = /^ftown-native-[A-Za-z0-9._-]{1,120}$/;
  let candidate;
  try {
    db.exec('PRAGMA busy_timeout=30000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    db.exec('CREATE TABLE IF NOT EXISTS selected(id INTEGER PRIMARY KEY CHECK(id=1),pin TEXT NOT NULL, revision INTEGER NOT NULL,digest TEXT NOT NULL)');
    const prior = await current(root, db);
    // A single installer owns the staging area. An interruption before activation leaves the previous executable usable.
    await privateDirectory(scratch);
    for (const name of await readdir(scratch)) {
      if (artifactName.test(name)) await rm(join(scratch, name), { force: true });
    }
    let selected;
    if (repairing) {
      if (!prior) throw new Error('No verified release to repair; install the signed artifact');
      const file = await openRegular(join(root, targetOf(prior)), maxArtifactBytes);
      try {
        const hash = createHash('sha512');
        for await (const chunk of file.createReadStream()) hash.update(chunk);
        if (hash.digest('hex') !== prior.digest) throw new Error('Installed release is damaged; reinstall the signed artifact');
      } finally { await file.close(); }
      selected = prior;
    } else {
      const [, key, pin, floor, manifest, signature, source] = args;
      const name = basename(source);
      if (!artifactName.test(name)) throw new Error('Invalid native client artifact name');
      candidate = join(scratch, name);
      await stage(source, candidate);
      const verified = await verifyNativeClient([key, pin, floor, manifest, signature, candidate]);
      selected = { pin, revision: verified.revision, digest: verified.sha512 };
      if (newest(prior, selected).revision !== selected.revision) throw new Error('Installed revision prevents rollback');
      await chmod(candidate, 0o500);
      const fd = await open(candidate, 'r');
      try { await fd.sync(); } finally { await fd.close(); }
      await rename(candidate, join(root, targetOf(selected)));
      candidate = undefined;
      await syncDirectory(versions);
    }
    // Keep the activated version and its immediate predecessor. Clean only files named by this release key.
    for (const name of await readdir(versions)) {
      const parsed = release.exec('.ftown-native/versions/' + name);
      if (parsed && parsed[1] === selected.pin && Number(parsed[2]) < (prior?.revision ?? 0)) {
        await rm(join(versions, name));
      }
    }
    await syncDirectory(metadata);
    await publish(root, db, selected);
    console.log('Installed FTown native client revision ' + selected.revision + ' at ' + join(root, 'ftown'));
  } finally {
    try { if (candidate) await rm(candidate, { force: true }); }
    finally { db.close(); }
  }
}
main(process.argv.slice(2)).catch(error => { console.error('FTown native install failed: ' + error.message); process.exitCode = 1; });
