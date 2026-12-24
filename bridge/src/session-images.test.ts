import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SESSION_IMAGE_CHUNK_BYTES, SESSION_IMAGE_MAX_BYTES, pastedImagePaths, sessionImageType } from './protocol/session-images.js';
import { SessionImageError, SessionImages, type SessionImageLimits } from './session-images.js';
import { SessionStore } from './session-store.js';
import type { Session } from './types.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (bytes: number) => Buffer.concat([PNG, randomBytes(bytes - PNG.length)]);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const code = (expected: string) => (error: unknown) => error instanceof SessionImageError && error.code === expected;

async function setup(t: TestContext, limits: Partial<SessionImageLimits> = {}, now?: () => number) {
  const dataDir = await mkdtemp(join(tmpdir(), 'session-images-'));
  const store = new SessionStore(dataDir);
  const add = (id: string) => store.saveSession({ id, bridgeId: 'bridge', name: id, command: 'claude', status: 'running', createdAt: '', updatedAt: '' } as Session);
  await add('one'); await add('two');
  const images = new SessionImages(store, { limits, now });
  t.after(async () => { images.close(); await rm(dataDir, { recursive: true, force: true }); });
  const chunk = (bytes: Buffer, offset: number, fields: Record<string, unknown> = {}) => images.upload({ sessionId: 'one', uploadId: '', sha256: sha(bytes),
    totalBytes: bytes.length, offset, dataBase64: bytes.subarray(offset, offset + SESSION_IMAGE_CHUNK_BYTES).toString('base64'), ...fields } as Parameters<SessionImages['upload']>[0]);
  const send = async (bytes: Buffer, fields: Record<string, unknown> = {}) => {
    const uploadId = randomUUID(); let last;
    for (let offset = 0; offset < bytes.length; offset += SESSION_IMAGE_CHUNK_BYTES) last = await chunk(bytes, offset, { uploadId, ...fields });
    assert.ok(last?.state === 'complete');
    return { path: last.path, uploadId };
  };
  return { dataDir, store, images, chunk, send };
}

test('an image is recognised by its first bytes only', () => {
  assert.equal(sessionImageType(PNG), 'png');
  assert.equal(sessionImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpg');
  assert.equal(sessionImageType(Buffer.from('GIF89a..')), 'gif');
  assert.equal(sessionImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
  for (const other of ['', 'RIFF\0\0\0\0WAVEfmt ', '<svg xmlns=', '%PDF-1.7', 'GIF90a']) assert.equal(sessionImageType(Buffer.from(other)), null);
});

test('pasted paths are separated by spaces, with shell characters escaped', () => {
  assert.equal(pastedImagePaths(['/a/b.png', "/My Data/it's (1).png"]), "/a/b.png /My\\ Data/it\\'s\\ \\(1\\).png");
  assert.throws(() => pastedImagePaths(['/a\n/b.png']));
});

test('chunks in any order become one private file, named by the bridge, in the data directory', async t => {
  const { dataDir, chunk } = await setup(t);
  const bytes = png(SESSION_IMAGE_CHUNK_BYTES * 2 + 5); const uploadId = randomUUID();
  assert.deepEqual(await chunk(bytes, SESSION_IMAGE_CHUNK_BYTES * 2, { uploadId }), { state: 'partial' });
  assert.deepEqual(await chunk(bytes, 0, { uploadId }), { state: 'partial' });
  assert.deepEqual(await chunk(bytes, 0, { uploadId }), { state: 'partial' }, 'a repeated chunk is harmless');
  const done = await chunk(bytes, SESSION_IMAGE_CHUNK_BYTES, { uploadId });
  assert.ok(done.state === 'complete');
  assert.ok(done.path.startsWith(join(dataDir, 'sessions', 'one', 'pasted-images') + '/'));
  assert.match(done.path, /\/image-[a-f0-9]{16}\.png$/);
  assert.deepEqual(await readFile(done.path), bytes);
  assert.equal((await stat(done.path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(done.path))).mode & 0o777, 0o700);
  assert.deepEqual(await chunk(bytes, 0, { uploadId }), done, 'a retry after a lost answer gets the same file');
  assert.equal((await readdir(dirname(done.path))).length, 1);
});

test('wrong size, hash, type or payload stores nothing', async t => {
  const { dataDir, chunk } = await setup(t);
  const bytes = png(100); const uploadId = randomUUID();
  await assert.rejects(chunk(bytes, 0, { uploadId, sha256: 'a'.repeat(64) }), code('corrupt'));
  await assert.rejects(chunk(Buffer.from('#!/bin/sh\necho hi'), 0, { uploadId: randomUUID() }), code('unsupported_type'));
  await assert.rejects(chunk(bytes, 0, { uploadId: randomUUID(), totalBytes: SESSION_IMAGE_MAX_BYTES + 1 }), code('too_large'));
  for (const fields of [{ totalBytes: 99 }, { totalBytes: 0 }, { offset: 3 }, { offset: -SESSION_IMAGE_CHUNK_BYTES }, { dataBase64: '!!!!' }, { dataBase64: 5 },
    { sha256: 'A'.repeat(64) }, { uploadId: '../../x' }, { sessionId: '../two' }]) {
    await assert.rejects(chunk(bytes, 0, { uploadId: randomUUID(), ...fields }), code('invalid'), JSON.stringify(fields));
  }
  assert.equal(existsSync(join(dataDir, 'sessions', 'one', 'pasted-images')), false);
});

test('a file that is not an image is refused at its first chunk, not after the whole upload', async t => {
  const { chunk } = await setup(t);
  const bytes = Buffer.alloc(SESSION_IMAGE_CHUNK_BYTES * 2, 'text'); const uploadId = randomUUID();
  await assert.rejects(chunk(bytes, 0, { uploadId }), code('unsupported_type'));
});

test('a folder for images that is a link is refused, and nothing is written behind it', async t => {
  const { dataDir, send } = await setup(t);
  const outside = join(dataDir, 'outside'); await mkdir(outside, { mode: 0o755 });
  await symlink(outside, join(dataDir, 'sessions', 'one', 'pasted-images'));
  t.mock.method(console, 'error', () => {});
  await assert.rejects(send(png(100)), code('storage'));
  assert.deepEqual(await readdir(outside), []);
});

test('one upload cannot change its size or hash between chunks', async t => {
  const { chunk } = await setup(t);
  const bytes = png(SESSION_IMAGE_CHUNK_BYTES + 5); const uploadId = randomUUID();
  await chunk(bytes, 0, { uploadId });
  await assert.rejects(chunk(png(SESSION_IMAGE_CHUNK_BYTES + 6), SESSION_IMAGE_CHUNK_BYTES, { uploadId }), code('invalid'));
});

test('uploads in progress are limited per session and per bridge; an abandoned one frees its place', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chunk } = await setup(t, { sessionUploads: 1, bridgeUploads: 2, idleMs: 1_000 });
  const bytes = png(SESSION_IMAGE_CHUNK_BYTES + 5);
  const start = (sessionId: string) => chunk(bytes, 0, { sessionId, uploadId: randomUUID() });
  await start('one');
  await assert.rejects(start('one'), code('busy'));
  await start('two');
  await assert.rejects(start('three'), code('busy'));
  t.mock.timers.tick(1_001);
  await start('one'); await start('two');
});

test('stored bytes per session stay under the limit: the oldest files make room', async t => {
  let clock = Date.now();
  const { send } = await setup(t, { sessionBytes: 250 }, () => clock);
  const paths: string[] = [];
  for (let n = 0; n < 3; n++) { paths.push((await send(png(100))).path); clock += 1_000; await utimes(paths[n], clock / 1000, clock / 1000); }
  assert.deepEqual(paths.map(existsSync), [false, true, true]);
});

test('files go with the session, and by age', async t => {
  let clock = Date.now();
  const { store, images, send, dataDir } = await setup(t, { maxAgeMs: 10_000 }, () => clock);
  const old = await send(png(100)); await utimes(old.path, clock / 1000 - 60, clock / 1000 - 60);
  const fresh = await send(png(100));
  const other = await send(png(100), { sessionId: 'two' });
  await images.sweep();
  assert.deepEqual([old, fresh, other].map(file => existsSync(file.path)), [false, true, true]);
  await store.deleteSession('two');
  assert.equal(existsSync(other.path), false);
  await assert.rejects(send(png(100), { sessionId: 'two' }), code('session_unavailable'));
  assert.equal(existsSync(join(dataDir, 'sessions', 'two')), false, 'a late upload does not bring the folder back');
});

test('finished uploads can be found again by their own session only', async t => {
  const { images, send } = await setup(t);
  const { path, uploadId } = await send(png(100));
  assert.deepEqual(images.finished('one', [uploadId]), [path]);
  assert.equal(images.finished('two', [uploadId]), null);
  assert.equal(images.finished('one', [uploadId, randomUUID()]), null);
});
