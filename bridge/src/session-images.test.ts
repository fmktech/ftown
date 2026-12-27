import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SESSION_IMAGE_CHUNK_BYTES, SESSION_IMAGE_MAX_BYTES, SESSION_IMAGE_UNIT_BYTES, pastedImagePaths, sessionImageType } from './protocol/session-images.js';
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
  t.after(async () => { images.close(); await images.cleaned(); await rm(dataDir, { recursive: true, force: true }); });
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
  assert.deepEqual(await chunk(bytes, SESSION_IMAGE_CHUNK_BYTES * 2, { uploadId }), { state: 'partial', received: 5 });
  assert.deepEqual(await chunk(bytes, 0, { uploadId }), { state: 'partial', received: SESSION_IMAGE_CHUNK_BYTES + 5 });
  assert.deepEqual(await chunk(bytes, 0, { uploadId }), { state: 'partial', received: SESSION_IMAGE_CHUNK_BYTES + 5 }, 'a repeated chunk is harmless');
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

/** Whole units `from` to `to` of the image as one piece. */
const units = (bytes: Buffer, from: number, to: number) => ({ dataBase64: bytes.subarray(from * SESSION_IMAGE_UNIT_BYTES, to * SESSION_IMAGE_UNIT_BYTES).toString('base64') });
const at = (unit: number) => unit * SESSION_IMAGE_UNIT_BYTES;

test('pieces are any row of units: another split after a silence, and the first copy that arrives late', async t => {
  const { chunk } = await setup(t); const bytes = png(at(14) + 7); const uploadId = randomUUID();
  assert.deepEqual(await chunk(bytes, at(1), { uploadId, ...units(bytes, 1, 3) }), { state: 'partial', received: at(2) });
  assert.deepEqual(await chunk(bytes, 0, { uploadId, ...units(bytes, 0, 1) }), { state: 'partial', received: at(3) });
  assert.deepEqual(await chunk(bytes, 0, { uploadId, ...units(bytes, 0, 12) }), { state: 'partial', received: at(12) }, 'known units count once');
  assert.deepEqual(await chunk(bytes, at(14), { uploadId, ...units(bytes, 14, 15) }), { state: 'partial', received: at(12) + 7 }, 'the last unit is shorter');
  const done = await chunk(bytes, at(12), { uploadId, ...units(bytes, 12, 15) }); assert.ok(done.state === 'complete');
  assert.deepEqual(await readFile(done.path), bytes); assert.deepEqual(await chunk(bytes, at(3), { uploadId, ...units(bytes, 3, 4) }), done, 'any unit again gives the same answer');
});

test('a piece of broken units, too long or past the end is refused', async t => {
  const { chunk } = await setup(t); const bytes = png(at(14) + 7);
  const piece = (from: number, length: number) => ({ dataBase64: Buffer.alloc(length, 1).toString('base64'), offset: from });
  for (const fields of [piece(0, SESSION_IMAGE_UNIT_BYTES - 1), piece(at(1), SESSION_IMAGE_UNIT_BYTES + 3), piece(0, at(13)), piece(at(14), 8), piece(at(14), 6), piece(at(13), at(2)), piece(0, 0), piece(100, SESSION_IMAGE_UNIT_BYTES)]) {
    await assert.rejects(chunk(bytes, 0, { uploadId: randomUUID(), ...fields }), code('invalid'), JSON.stringify([fields.offset, fields.dataBase64.length]));
  }
});

test('a cancelled upload frees its place, and a piece of it that comes late does not begin it again', async t => {
  let now = 1; const { images, chunk } = await setup(t, { sessionUploads: 1 }, () => now); const bytes = png(at(3)); const [first, second] = [randomUUID(), randomUUID()];
  await chunk(bytes, 0, { uploadId: first, ...units(bytes, 0, 1) });
  images.cancel({ sessionId: 'two', uploadId: first }); await assert.rejects(chunk(bytes, 0, { uploadId: second, ...units(bytes, 0, 1) }), code('busy'), 'only its own session cancels it');
  images.cancel({ sessionId: 'one', uploadId: first });
  await assert.rejects(chunk(bytes, at(1), { uploadId: first, ...units(bytes, 1, 2) }), code('invalid'));
  await chunk(bytes, 0, { uploadId: second, ...units(bytes, 0, 1) });
  images.cancel({ sessionId: 'one', uploadId: randomUUID() }); // unknown: no error
  now += 2 * 60_000 + 1; images.cancel({ sessionId: 'one', uploadId: second }); assert.equal((await chunk(bytes, 0, { uploadId: first, ...units(bytes, 0, 1) })).state, 'partial', 'forgotten after two minutes');
});

test('remembers only the last 256 cancelled uploads', async t => {
  const { images, chunk } = await setup(t); const bytes = png(at(2)); const first = randomUUID(); images.cancel({ sessionId: 'one', uploadId: first });
  for (let i = 0; i < 255; i++) images.cancel({ sessionId: 'one', uploadId: randomUUID() });
  await assert.rejects(chunk(bytes, 0, { uploadId: first, ...units(bytes, 0, 1) }), code('invalid')); images.cancel({ sessionId: 'one', uploadId: randomUUID() });
  assert.equal((await chunk(bytes, 0, { uploadId: first, ...units(bytes, 0, 1) })).state, 'partial');
});

test('cancelling does nothing once the image is stored', async t => {
  const { images, send, chunk } = await setup(t); const bytes = png(100); const { path, uploadId } = await send(bytes);
  images.cancel({ sessionId: 'one', uploadId }); assert.deepEqual(images.finished('one', [uploadId]), [path]); assert.deepEqual(await chunk(bytes, 0, { uploadId }), { state: 'complete', path });
  const other = randomUUID(), finishing = chunk(bytes, 0, { uploadId: other }); images.cancel({ sessionId: 'one', uploadId: other }); assert.equal((await finishing).state, 'complete');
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
  for (let n = 0; n < 3; n++) { paths.push((await send(png(100))).path); clock += 7_200_000; await utimes(paths[n], clock / 1000, clock / 1000); }
  assert.deepEqual(paths.map(existsSync), [false, true, true]);
});

test('the limit per session keeps images from the last hour too: eleven of 10 MB in a row all stay, an older one goes', async t => {
  const { send } = await setup(t);
  const old = await send(png(100)); const before = Date.now() / 1000 - 3_700; await utimes(old.path, before, before);
  const bytes = png(SESSION_IMAGE_MAX_BYTES); const row = [];
  for (let n = 0; n < 11; n++) row.push(await send(bytes));
  assert.deepEqual([old, ...row].map(file => existsSync(file.path)), [false, ...row.map(() => true)]);
});

test('stored bytes of all sessions stay under the limit of the computer: the oldest go first, whatever their session', async t => {
  const clock = Date.now(); const minutes = (n: number) => clock / 1000 - n * 60;
  const { send, store, images } = await setup(t, { computerBytes: 250 }, () => clock);
  const oldest = await send(png(100), { sessionId: 'two' }); await utimes(oldest.path, minutes(300), minutes(300));
  const older = await send(png(100)); await utimes(older.path, minutes(200), minutes(200));
  const newest = await send(png(100));
  await images.cleaned();
  assert.deepEqual([oldest, older, newest].map(file => existsSync(file.path)), [false, true, true]);
  // A session of its own does not protect a file, and the limit also counts what this bridge stored before it was restarted.
  const restarted = new SessionImages(store, { limits: { computerBytes: 150 }, now: () => clock });
  await restarted.sweep();
  assert.deepEqual([older, newest].map(file => existsSync(file.path)), [false, true]);
  images.close(); restarted.close();
});

test('an image from the last hour is kept above the limit of the computer, and goes later', async t => {
  let clock = Date.now();
  const { send, images } = await setup(t, { computerBytes: 150 }, () => clock);
  const old = await send(png(100)); await utimes(old.path, clock / 1000 - 3_601, clock / 1000 - 3_601);
  const recent = await send(png(100), { sessionId: 'two' }); await utimes(recent.path, clock / 1000 - 3_500, clock / 1000 - 3_500);
  const last = await send(png(100));
  await images.cleaned();
  assert.deepEqual([old, recent, last].map(file => existsSync(file.path)), [false, true, true]);
  clock += 200_000; await images.sweep();
  assert.deepEqual([recent, last].map(file => existsSync(file.path)), [false, true]);
});

test('a paste does not wait for old images to be deleted, and does not fail with it', async t => {
  const { send, store, images } = await setup(t, { computerBytes: 50 });
  const errors = t.mock.method(console, 'error', () => {});
  let fail!: () => void; const held = new Promise<string[]>((_resolve, reject) => { fail = () => reject(new Error('unreadable')); });
  const listed = t.mock.method(store, 'sessionIds', () => held);
  assert.equal(existsSync((await send(png(100))).path), true);
  await send(png(100)); await send(png(100));
  fail(); await images.cleaned();
  assert.equal(errors.mock.callCount(), 2);
  assert.equal(listed.mock.callCount(), 2, 'pastes during a cleanup share the next one');
});

test('cleaning up never follows a link out of the session folder', async t => {
  const clock = Date.now();
  const { dataDir, images } = await setup(t, { computerBytes: 1, maxAgeMs: 10_000 }, () => clock);
  const outside = join(dataDir, 'outside'); await mkdir(outside);
  const picture = join(outside, 'image-mine.png'); await writeFile(picture, png(100)); await utimes(picture, clock / 1000 - 7_200, clock / 1000 - 7_200);
  await symlink(outside, join(dataDir, 'sessions', 'one', 'pasted-images'));
  await images.sweep();
  assert.equal(existsSync(picture), true);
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
