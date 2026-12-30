import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { PREVIEW_CHUNK_BYTES, PREVIEW_MAX_WAIT_MS } from './protocol/session-preview.js';
import { PREVIEW_MAX_WAITERS } from './session-preview-source.js';
import { SessionController, type SessionStoreLike } from './session-controller.js';
import type { Session } from './types.js';
import { createCommandHandler, type CommandRpcDeps } from './command-rpc.js';
import type { Command, CommandResponse } from './types.js';
import { runSessions } from './sessions-commands.js';
import { secureFixture } from './security/bridge/fixtures.test.js';
import { steadyClock } from './steady-clock.test.js';
import { waitUntil } from './wait-until.test.js';

function makeFakeStore(initial: Session[] = []): SessionStoreLike & { sessions: Map<string, Session>; saved: Session[] } {
  const sessions = new Map(initial.map((s) => [s.id, s]));
  const saved: Session[] = [];
  return {
    sessions,
    saved,
    loadSession: async (id) => sessions.get(id) ?? null,
    saveSession: async (session) => {
      saved.push({ ...session });
      sessions.set(session.id, session);
    },
    listSessions: async () => [...sessions.values()],
    clearTerminalLog: async () => {},
  };
}

function setup(initial: Session[] = []) {
  const store = makeFakeStore(initial);
  const published: Session[] = [];
  const controller = new SessionController({
    store,
    runner: { stop: () => false },
    publishSessionUpdate: async (session) => { published.push({ ...session }); },
    removeSession: async (sessionId) => store.sessions.get(sessionId) ?? null,
    withSessionWrite: (_sessionId, task) => task(),
  });
  return { controller, store, published };
}

function makeSession(root: string, overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1', name: 'test', command: 'shell', bridgeId: 'bridge-1', status: 'completed',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), workingDir: root,
    ...overrides,
  };
}

test('status polls reuse the validated revision after payload expiry and detect file replacement', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-revision-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'page.html');
  const original = '<p>one</p>'.repeat(1024);
  const replacement = '<p>two</p>'.repeat(1024);
  await writeFile(path, original);
  const { controller } = setup([makeSession(root)]);
  const registered = await controller.setPreview('sess-1', [path]);
  assert.ok(registered.ok && registered.session.preview);
  const { id, files: [file] } = registered.session.preview;
  const handle = await open(path);
  const reads = t.mock.method(Object.getPrototypeOf(handle), 'read');
  await handle.close();
  // A file that has just been written is read again each time.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() + 60_000 });
  const first = await controller.getPreviewStatus('sess-1', id, file.id);
  assert.ok(first.ok && first.preview.state === 'ready' && first.preview.gzipBytes);
  const count = reads.mock.callCount();
  assert.ok(count > 0);
  t.mock.timers.tick(24 * 60 * 60 * 1_000);
  const idle = await controller.getPreviewStatus('sess-1', id, file.id, first.preview.revision);
  assert.ok(idle.ok && idle.preview.state === 'unchanged');
  assert.deepEqual(await controller.getPreviewStatus('sess-1', id, file.id), first);
  assert.equal(reads.mock.callCount(), count, 'unchanged file contents must not be reread');
  const chunk = await controller.getPreviewChunk('sess-1', id, file.id, first.preview.revision, 0, 'gzip');
  assert.ok(chunk.ok && chunk.preview.state === 'chunk');
  assert.equal(gunzipSync(Buffer.from(chunk.preview.dataBase64, 'base64')).toString(), original);
  assert.ok(reads.mock.callCount() > count, 'the payload buffers should have expired');
  await writeFile(join(root, 'next.html'), replacement);
  await rename(join(root, 'next.html'), path);
  const changed = await controller.getPreviewStatus('sess-1', id, file.id, first.preview.revision);
  assert.ok(changed.ok && changed.preview.state === 'ready');
  assert.equal(changed.preview.revision, createHash('sha256').update(replacement).digest('hex'));
});

test('addPreview appends with new ids and re-registers in place, preserving untouched ids', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const aPath = join(root, 'a.html');
  const bPath = join(root, 'b.md');
  const cPath = join(root, 'c.html');
  await writeFile(aPath, '<p>a</p>');
  await writeFile(bPath, '# b');
  await writeFile(cPath, '<p>c</p>');
  const session = makeSession(root);
  const { controller, store } = setup([session]);
  const first = await controller.setPreview('sess-1', [aPath, bPath]);
  assert.ok(first.ok);
  if (!first.ok) return;
  const firstSetId = first.session.preview!.id;
  const aId = first.session.preview!.files[0].id;
  const bId = first.session.preview!.files[1].id;
  // Append c.html -> new set id, a/b ids preserved, c fresh
  const appended = await controller.addPreview('sess-1', [cPath]);
  assert.ok(appended.ok);
  if (!appended.ok) return;
  assert.notEqual(appended.session.preview!.id, firstSetId);
  assert.deepEqual(appended.session.preview!.files.map((f) => f.fileName), ['a.html', 'b.md', 'c.html']);
  assert.equal(appended.session.preview!.files[0].id, aId);
  assert.equal(appended.session.preview!.files[1].id, bId);
  assert.ok(appended.session.preview!.files[2].id);
  assert.notEqual(appended.session.preview!.files[2].id, aId);
  assert.notEqual(appended.session.preview!.files[2].id, bId);
  // Re-register b.md in place -> same position, new file id, new set id, a/c preserved
  const bIdBefore = appended.session.preview!.files[1].id;
  const setBefore = appended.session.preview!.id;
  await writeFile(bPath, '# b v2');
  const reRegistered = await controller.addPreview('sess-1', [bPath]);
  assert.ok(reRegistered.ok);
  if (!reRegistered.ok) return;
  assert.notEqual(reRegistered.session.preview!.id, setBefore);
  assert.deepEqual(reRegistered.session.preview!.files.map((f) => f.fileName), ['a.html', 'b.md', 'c.html']);
  assert.equal(reRegistered.session.preview!.files[0].id, aId);
  assert.notEqual(reRegistered.session.preview!.files[1].id, bIdBefore);
  assert.equal(reRegistered.session.preview!.files[2].id, appended.session.preview!.files[2].id);
  // add with no existing preview behaves like setPreview
  const { controller: fresh, store: freshStore } = setup([makeSession(root)]);
  const added = await fresh.addPreview('sess-1', [aPath]);
  assert.ok(added.ok);
  if (added.ok) assert.deepEqual(added.session.preview!.files.map((f) => f.fileName), ['a.html']);
  // HTTP/CLI mapping note: real HTTP envelope is exercised by e2e/session-preview.spec.ts via CLI; here controller is the engine.
  assert.equal(freshStore.saved.length, 1);
  assert.equal(store.saved.length, 3);
});

test('removePreview keeps remaining ids, changes set id, clears on last removal, errors on unknown name', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const aPath = join(root, 'a.html');
  const bPath = join(root, 'b.md');
  await writeFile(aPath, '<p>a</p>');
  await writeFile(bPath, '# b');
  const session = makeSession(root);
  const { controller, store } = setup([session]);
  const set = await controller.setPreview('sess-1', [aPath, bPath]);
  assert.ok(set.ok);
  if (!set.ok) return;
  const setId = set.session.preview!.id;
  const aId = set.session.preview!.files[0].id;
  const bId = set.session.preview!.files[1].id;
  const unknown = await controller.removePreview('sess-1', ['missing.html']);
  assert.ok(!unknown.ok);
  if (!unknown.ok) {
    assert.equal(unknown.code, 'invalid');
    assert.match(unknown.message, /missing\.html/);
  }
  assert.equal(store.sessions.get('sess-1')!.preview!.id, setId);
  assert.equal(store.saved.length, 1);
  const removed = await controller.removePreview('sess-1', ['b.md']);
  assert.ok(removed.ok);
  if (!removed.ok) return;
  assert.notEqual(removed.session.preview!.id, setId);
  assert.deepEqual(removed.session.preview!.files.map((f) => f.fileName), ['a.html']);
  assert.equal(removed.session.preview!.files[0].id, aId);
  assert.equal(removed.session.preview!.files[0].kind, 'html');
  assert.equal(removed.session.previewSource!.id, removed.session.preview!.id);
  assert.deepEqual(removed.session.previewSource!.files.map((f) => f.id), [aId]);
  assert.notEqual(bId, aId);
  const cleared = await controller.removePreview('sess-1', ['a.html']);
  assert.ok(cleared.ok);
  if (!cleared.ok) return;
  assert.equal(cleared.session.preview, undefined);
  assert.equal(cleared.session.previewSource, undefined);
  assert.equal(store.saved.length, 3);
  // removing from a session with no preview reports the first unknown name
  const noPreview = await controller.removePreview('sess-1', ['a.html']);
  assert.ok(!noPreview.ok);
  if (!noPreview.ok) assert.match(noPreview.message, /a\.html/);
});

test('all-or-nothing: one bad path or duplicate basename leaves the set unchanged and names the duplicate', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const aPath = join(root, 'a.html');
  const linkTarget = join(root, 'target.html');
  const linkPath = join(root, 'link.html');
  await writeFile(aPath, '<p>a</p>');
  await writeFile(linkTarget, '<p>target</p>');
  await symlink(linkTarget, linkPath);
  await mkdir(join(root, 'sub1'), { recursive: true });
  await mkdir(join(root, 'sub2'), { recursive: true });
  const dup1 = join(root, 'sub1', 'dup.html');
  const dup2 = join(root, 'sub2', 'dup.html');
  await writeFile(dup1, '<p>1</p>');
  await writeFile(dup2, '<p>2</p>');
  const session = makeSession(root);
  const { controller, store } = setup([session]);
  const set = await controller.setPreview('sess-1', [aPath]);
  assert.ok(set.ok);
  if (!set.ok) return;
  const setId = set.session.preview!.id;
  // one symlink among good paths: rejected, set unchanged
  const bad = await controller.addPreview('sess-1', [linkPath]);
  assert.ok(!bad.ok);
  if (!bad.ok) assert.equal(bad.code, 'invalid');
  assert.equal(store.sessions.get('sess-1')!.preview!.id, setId);
  assert.equal(store.sessions.get('sess-1')!.preview!.files.length, 1);
  assert.equal(store.saved.length, 1);
  // duplicate basenames inside a replace: detail must surface, set unchanged
  const dup = await controller.setPreview('sess-1', [dup1, dup2]);
  assert.ok(!dup.ok);
  if (!dup.ok) {
    assert.equal(dup.code, 'invalid');
    assert.match(dup.message, /duplicate basename: dup\.html/);
  }
  assert.equal(store.sessions.get('sess-1')!.preview!.id, setId);
  // duplicate basenames inside an --add batch are also rejected
  const dupAdd = await controller.addPreview('sess-1', [dup1, dup2]);
  assert.ok(!dupAdd.ok);
  if (!dupAdd.ok) assert.match(dupAdd.message, /duplicate basename: dup\.html/);
  assert.equal(store.sessions.get('sess-1')!.preview!.id, setId);
  assert.equal(store.saved.length, 1);
  // 13th file via --add is rejected without changing the set
  const many: string[] = [];
  for (let i = 0; i < 12; i++) {
    const path = join(root, `m${i}.md`);
    await writeFile(path, `# ${i}`);
    many.push(path);
  }
  const twelve = await controller.setPreview('sess-1', many);
  assert.ok(twelve.ok);
  if (!twelve.ok) return;
  const twelveId = twelve.session.preview!.id;
  const thirteenth = join(root, 'm12.md');
  await writeFile(thirteenth, '# 13');
  const overflow = await controller.addPreview('sess-1', [thirteenth]);
  assert.ok(!overflow.ok);
  if (!overflow.ok) {
    assert.equal(overflow.code, 'invalid');
    assert.match(overflow.message, /Preview file limit is 12 files: 13 would be registered/);
  }
  assert.equal(store.sessions.get('sess-1')!.preview!.id, twelveId);
  assert.equal(store.sessions.get('sess-1')!.preview!.files.length, 12);
});

test('status and chunk fail for unknown fileId or stale previewId, validate ids, keep fileId on unavailable', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const aPath = join(root, 'a.html');
  const bPath = join(root, 'b.md');
  await writeFile(aPath, '<p>a</p>');
  await writeFile(bPath, '# b');
  const session = makeSession(root);
  const { controller } = setup([session]);
  const set = await controller.setPreview('sess-1', [aPath, bPath]);
  assert.ok(set.ok);
  if (!set.ok) return;
  const previewId = set.session.preview!.id;
  const fileId = set.session.preview!.files[0].id;
  const unknownFile = randomUUID();
  const stalePreview = randomUUID();
  const statusUnknownFile = await controller.getPreviewStatus('sess-1', previewId, unknownFile);
  assert.deepEqual(statusUnknownFile, { ok: true, preview: { state: 'unregistered' } });
  const statusStale = await controller.getPreviewStatus('sess-1', stalePreview, fileId);
  assert.deepEqual(statusStale, { ok: true, preview: { state: 'unregistered' } });
  const chunkUnknownFile = await controller.getPreviewChunk('sess-1', previewId, unknownFile, 'a'.repeat(64), 0);
  assert.deepEqual(chunkUnknownFile, { ok: true, preview: { state: 'stale_revision' } });
  const chunkStale = await controller.getPreviewChunk('sess-1', stalePreview, fileId, 'a'.repeat(64), 0);
  assert.deepEqual(chunkStale, { ok: true, preview: { state: 'stale_revision' } });
  const badFile = await controller.getPreviewStatus('sess-1', previewId, 'not-a-uuid');
  assert.deepEqual(badFile, { ok: false, code: 'invalid', message: 'Invalid preview request' });
  const badPreview = await controller.getPreviewStatus('sess-1', 'bad', fileId);
  assert.deepEqual(badPreview, { ok: false, code: 'invalid', message: 'Invalid preview request' });
  const missingSession = await controller.getPreviewStatus('nope', previewId, fileId);
  assert.deepEqual(missingSession, { ok: false, code: 'not_found', message: 'Session not found' });
  const good = await controller.getPreviewStatus('sess-1', previewId, fileId);
  assert.ok(good.ok);
  if (good.ok && good.preview.state !== 'unavailable') assert.equal(good.preview.state, 'ready');
  // unavailable still carries fileId (missing file after registration)
  await rm(aPath, { force: true });
  const gone = await controller.getPreviewStatus('sess-1', previewId, fileId);
  assert.ok(gone.ok);
  if (gone.ok) {
    assert.equal(gone.preview.state, 'unavailable');
    if (gone.preview.state === 'unavailable') assert.equal(gone.preview.fileId, fileId);
  }
  const goneChunk = await controller.getPreviewChunk('sess-1', previewId, fileId, 'a'.repeat(64), 0);
  assert.ok(goneChunk.ok);
  if (goneChunk.ok) {
    assert.equal(goneChunk.preview.state, 'unavailable');
    if (goneChunk.preview.state === 'unavailable') assert.equal(goneChunk.preview.fileId, fileId);
  }
});

test('gzip is optional for multi-chunk previews and follows the registered file revision', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'results.html');
  const original = Buffer.from(randomBytes(160_000).toString('base64') + 'x'.repeat(1_000_000));
  await writeFile(path, original);
  const { controller } = setup([makeSession(root)]);
  const set = await controller.setPreview('sess-1', [path]);
  assert.ok(set.ok);
  const preview = set.session.preview!;
  const args = ['sess-1', preview.id, preview.files[0].id] as const;
  const status = await controller.getPreviewStatus(...args);
  assert.ok(status.ok && status.preview.state === 'ready');
  const { revision, totalBytes, gzipBytes } = status.preview;
  assert.equal(totalBytes, original.length);
  assert.equal(revision, createHash('sha256').update(original).digest('hex'));
  assert.ok(gzipBytes && gzipBytes > PREVIEW_CHUNK_BYTES && gzipBytes < totalBytes);
  const compressed = [];
  for (let offset = 0; offset < gzipBytes; offset += PREVIEW_CHUNK_BYTES) {
    const response = await controller.getPreviewChunk(...args, revision, offset, 'gzip');
    assert.ok(response.ok && response.preview.state === 'chunk');
    assert.equal(response.preview.encoding, 'gzip');
    assert.equal(response.preview.totalBytes, gzipBytes);
    assert.equal(response.preview.done, offset + PREVIEW_CHUNK_BYTES >= gzipBytes);
    compressed.push(Buffer.from(response.preview.dataBase64, 'base64'));
  }
  assert.deepEqual(gunzipSync(Buffer.concat(compressed)), original);
  const raw = await controller.getPreviewChunk(...args, revision, 0);
  assert.ok(raw.ok && raw.preview.state === 'chunk');
  assert.equal(raw.preview.encoding, undefined);
  assert.deepEqual(Buffer.from(raw.preview.dataBase64, 'base64'), original.subarray(0, PREVIEW_CHUNK_BYTES));

  await writeFile(path, Buffer.alloc(PREVIEW_CHUNK_BYTES, 'a'));
  assert.deepEqual(await controller.getPreviewChunk(...args, revision, 0, 'gzip'), { ok: true, preview: { state: 'stale_revision' } });
  const oneChunk = await controller.getPreviewStatus(...args);
  assert.ok(oneChunk.ok && oneChunk.preview.state === 'ready');
  assert.ok(oneChunk.preview.gzipBytes && oneChunk.preview.gzipBytes < PREVIEW_CHUNK_BYTES);
  await writeFile(path, 'a');
  const tiny = await controller.getPreviewStatus(...args);
  assert.ok(tiny.ok && tiny.preview.state === 'ready');
  assert.equal(tiny.preview.gzipBytes, undefined);
});

test('old persisted shape (version:1) loads as no preview for status, chunk and remove', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'page.html');
  await writeFile(path, '<p>x</p>');
  const id = randomUUID();
  const fileId = randomUUID();
  const session = makeSession(root, {
    preview: { id, fileName: 'page.html' } as never,
    previewSource: { version: 1, id, root: await realpath(root), filePath: path } as never,
  });
  const { controller } = setup([session]);
  const status = await controller.getPreviewStatus('sess-1', id, fileId);
  assert.deepEqual(status, { ok: true, preview: { state: 'unregistered' } });
  const chunk = await controller.getPreviewChunk('sess-1', id, fileId, 'a'.repeat(64), 0);
  assert.deepEqual(chunk, { ok: true, preview: { state: 'stale_revision' } });
  const removed = await controller.removePreview('sess-1', ['page.html']);
  assert.ok(!removed.ok);
  if (!removed.ok) assert.match(removed.message, /page\.html/);
});

test('deleted sibling does not affect healthy file status/chunk; missing file reports missing only', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const aPath = join(root, 'a.html');
  const bPath = join(root, 'b.md');
  await writeFile(aPath, '<p>a</p>');
  await writeFile(bPath, '# b');
  const session = makeSession(root);
  const { controller } = setup([session]);
  const set = await controller.setPreview('sess-1', [aPath, bPath]);
  assert.ok(set.ok);
  if (!set.ok) return;
  const previewId = set.session.preview!.id;
  const aId = set.session.preview!.files[0].id;
  const bId = set.session.preview!.files[1].id;
  await rm(bPath, { force: true });
  // Healthy sibling still ready + chunkable while b.md is missing.
  const good = await controller.getPreviewStatus('sess-1', previewId, aId);
  assert.ok(good.ok);
  if (!good.ok) return;
  assert.equal(good.preview.state, 'ready');
  if (!good.ok || good.preview.state !== 'ready') return;
  const chunk = await controller.getPreviewChunk('sess-1', previewId, aId, good.preview.revision, 0);
  assert.ok(chunk.ok);
  if (chunk.ok && chunk.preview.state === 'chunk') assert.equal(Buffer.from(chunk.preview.dataBase64, 'base64').toString(), '<p>a</p>');
  else assert.fail('expected chunk state');
  // Missing file alone reports unavailable/missing.
  const gone = await controller.getPreviewStatus('sess-1', previewId, bId);
  assert.ok(gone.ok);
  if (gone.ok) {
    assert.equal(gone.preview.state, 'unavailable');
    if (gone.preview.state === 'unavailable') {
      assert.equal(gone.preview.fileId, bId);
      assert.equal(gone.preview.reason, 'missing');
    }
  }
});

test('--add succeeds while an existing file is missing or swapped; entries retained verbatim', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const aPath = join(root, 'a.html');
  const bPath = join(root, 'b.md');
  const cPath = join(root, 'c.html');
  await writeFile(aPath, '<p>a</p>');
  await writeFile(bPath, '# b');
  await writeFile(cPath, '<p>c</p>');
  const session = makeSession(root);
  const { controller, store } = setup([session]);
  const set = await controller.setPreview('sess-1', [aPath, bPath]);
  assert.ok(set.ok);
  if (!set.ok) return;
  const aId = set.session.preview!.files[0].id;
  const bId = set.session.preview!.files[1].id;
  const bFilePath = set.session.previewSource!.files[1].filePath;
  await rm(bPath, { force: true });
  // Existing b.md deleted: --add still succeeds, b retained with same id/path.
  const appended = await controller.addPreview('sess-1', [cPath]);
  assert.ok(appended.ok);
  if (!appended.ok) return;
  assert.deepEqual(appended.session.preview!.files.map((f) => f.fileName), ['a.html', 'b.md', 'c.html']);
  assert.equal(appended.session.preview!.files[0].id, aId);
  assert.equal(appended.session.preview!.files[1].id, bId);
  assert.equal(appended.session.previewSource!.files[1].id, bId);
  assert.equal(appended.session.previewSource!.files[1].filePath, bFilePath);
  assert.equal(store.saved.length, 2);
  const previewId = appended.session.preview!.id;
  const bGone = await controller.getPreviewStatus('sess-1', previewId, bId);
  assert.ok(bGone.ok);
  if (bGone.ok && bGone.preview.state === 'unavailable') assert.equal(bGone.preview.reason, 'missing');
  else assert.fail('expected unavailable/missing for deleted b.md');
  const aGood = await controller.getPreviewStatus('sess-1', previewId, aId);
  assert.ok(aGood.ok);
  if (aGood.ok) assert.equal(aGood.preview.state, 'ready');
  // Swapping b.md to a symlink also does not block --add.
  await writeFile(join(root, 'target.html'), '<p>target</p>');
  await rm(bPath, { force: true });
  await symlink(join(root, 'target.html'), bPath);
  const dPath = join(root, 'd.md');
  await writeFile(dPath, '# d');
  const swapped = await controller.addPreview('sess-1', [dPath]);
  assert.ok(swapped.ok);
  if (!swapped.ok) return;
  assert.deepEqual(swapped.session.preview!.files.map((f) => f.fileName), ['a.html', 'b.md', 'c.html', 'd.md']);
  assert.equal(swapped.session.preview!.files[1].id, bId);
  assert.equal(swapped.session.previewSource!.files[1].filePath, bFilePath);
  const bSwapped = await controller.getPreviewStatus('sess-1', swapped.session.preview!.id, bId);
  assert.ok(bSwapped.ok);
  if (bSwapped.ok && bSwapped.preview.state === 'unavailable') assert.equal(bSwapped.preview.reason, 'invalid_file');
  else assert.fail('expected unavailable/invalid_file for symlinked b.md');
});

test('--add enforces the cap across the resulting set, including missing entries; in-place re-register at 12 succeeds', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-multi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths: string[] = [];
  for (let i = 0; i < 12; i++) {
    const path = join(root, `n${i}.md`);
    await writeFile(path, `# ${i}`);
    paths.push(path);
  }
  const session = makeSession(root);
  const { controller, store } = setup([session]);
  const twelve = await controller.setPreview('sess-1', paths);
  assert.ok(twelve.ok);
  if (!twelve.ok) return;
  const twelveId = twelve.session.preview!.id;
  const keepId = twelve.session.preview!.files[5].id;
  // Re-register one file in place at the cap: still 12, replaced id is new.
  await writeFile(paths[5], '# 5 v2');
  const reRegistered = await controller.addPreview('sess-1', [paths[5]]);
  assert.ok(reRegistered.ok);
  if (!reRegistered.ok) return;
  assert.equal(reRegistered.session.preview!.files.length, 12);
  assert.notEqual(reRegistered.session.preview!.files[5].id, keepId);
  assert.equal(reRegistered.session.preview!.files[4].id, twelve.session.preview!.files[4].id);
  // Delete one existing file, then adding a 13th distinct file still fails:
  // the missing entry is retained and counts toward the cap.
  await rm(paths[0], { force: true });
  const thirteenth = join(root, 'n12.md');
  await writeFile(thirteenth, '# 13');
  const overflow = await controller.addPreview('sess-1', [thirteenth]);
  assert.ok(!overflow.ok);
  if (!overflow.ok) assert.equal(overflow.code, 'invalid');
  assert.equal(store.sessions.get('sess-1')!.preview!.files.length, 12);
  assert.equal(store.sessions.get('sess-1')!.preview!.id, reRegistered.session.preview!.id);
  assert.notEqual(twelveId, reRegistered.session.preview!.id);
  // A within-batch duplicate on --add is still rejected.
  await mkdir(join(root, 'other'), { recursive: true });
  const other = join(root, 'other', 'n1.md');
  await writeFile(other, '# other');
  const dup = await controller.addPreview('sess-1', [paths[1], other]);
  assert.ok(!dup.ok);
  if (!dup.ok) assert.match(dup.message, /duplicate basename: n1\.md/);
});

test('RPC requires fileId and threads it to the controller', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const statusState = { state: 'ready' as const, previewId: 'p', fileId: 'f', revision: 'r', totalBytes: 1 };
  const fake = {
    getPreviewStatus: async (sessionId: string, previewId: string, fileId: string, knownRevision?: string, waitMs?: number) => {
      calls.push({ method: 'status', args: knownRevision === undefined ? [sessionId, previewId, fileId] : [sessionId, previewId, fileId, knownRevision, waitMs] });
      return { ok: true as const, preview: statusState };
    },
    getPreviewChunk: async (sessionId: string, previewId: string, fileId: string, revision: string, offset: number) => {
      calls.push({ method: 'chunk', args: [sessionId, previewId, fileId, revision, offset] });
      return { ok: true as const, preview: { state: 'stale_revision' as const } };
    },
    get: async () => null,
  } as unknown as SessionController;
  const responses: CommandResponse[] = [];
  const handler = createCommandHandler({
    bridgeId: 'bridge-1', sessionController: fake,
    publishCommandResponse: async (response) => { responses.push(response); },
  } as CommandRpcDeps);
  const previewId = randomUUID();
  const fileId = randomUUID();
  const revision = 'a'.repeat(64);
  const send = (type: Command['type'], payload: Record<string, unknown>, requestId: string) =>
    handler({ type, requestId, payload } as Command, undefined);
  // missing fileId -> invalid, controller untouched
  await send('session_preview_status', { bridgeId: 'bridge-1', sessionId: 'sess-1', previewId }, 'r-missing');
  assert.equal(responses.at(-1)?.success, false);
  assert.deepEqual(responses.at(-1)?.data, { code: 'invalid' });
  assert.equal(calls.length, 0);
  // invalid fileId -> invalid
  await send('session_preview_status', { bridgeId: 'bridge-1', sessionId: 'sess-1', previewId, fileId: 'bad' }, 'r-bad');
  assert.equal(responses.at(-1)?.success, false);
  assert.deepEqual(responses.at(-1)?.data, { code: 'invalid' });
  assert.equal(calls.length, 0);
  // valid status passes fileId through
  await send('session_preview_status', { bridgeId: 'bridge-1', sessionId: 'sess-1', previewId, fileId }, 'r-ok');
  assert.equal(responses.at(-1)?.success, true);
  assert.deepEqual(calls.at(-1), { method: 'status', args: ['sess-1', previewId, fileId] });
  // a wait is passed through with the revision it waits against
  await send('session_preview_status', { bridgeId: 'bridge-1', sessionId: 'sess-1', previewId, fileId, knownRevision: revision, waitMs: 20_000 }, 'r-wait');
  assert.equal(responses.at(-1)?.success, true);
  assert.deepEqual(calls.at(-1), { method: 'status', args: ['sess-1', previewId, fileId, revision, 20_000] });
  // a known revision without a wait asks for an immediate answer
  await send('session_preview_status', { bridgeId: 'bridge-1', sessionId: 'sess-1', previewId, fileId, knownRevision: revision }, 'r-known');
  assert.deepEqual(calls.at(-1), { method: 'status', args: ['sess-1', previewId, fileId, revision, 0] });
  // a wait with nothing to wait against, or outside the accepted range, is invalid
  const before = calls.length;
  for (const bad of [{ waitMs: 1_000 }, { knownRevision: revision, waitMs: 0 }, { knownRevision: revision, waitMs: PREVIEW_MAX_WAIT_MS + 1 }, { knownRevision: revision, waitMs: '1000' }, { knownRevision: revision, waitMs: 1.5 }]) {
    await send('session_preview_status', { bridgeId: 'bridge-1', sessionId: 'sess-1', previewId, fileId, ...bad }, 'r-bad-wait');
    assert.equal(responses.at(-1)?.success, false);
    assert.deepEqual(responses.at(-1)?.data, { code: 'invalid' });
  }
  assert.equal(calls.length, before);
  // valid chunk passes fileId through
  await send('session_preview_chunk', { bridgeId: 'bridge-1', sessionId: 'sess-1', previewId, fileId, revision, offset: 0 }, 'r-chunk');
  assert.equal(responses.at(-1)?.success, true);
  assert.deepEqual(calls.at(-1), { method: 'chunk', args: ['sess-1', previewId, fileId, revision, 0] });
  // chunk without fileId -> invalid
  await send('session_preview_chunk', { bridgeId: 'bridge-1', sessionId: 'sess-1', previewId, revision, offset: 0 }, 'r-chunk-missing');
  assert.equal(responses.at(-1)?.success, false);
  assert.deepEqual(responses.at(-1)?.data, { code: 'invalid' });
});

interface Recorded { url: string; method: string; body?: unknown }
async function cliFixture(run: (requests: Recorded[], output: string[]) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'ftown-preview-cli-'));
  const prevHome = process.env.HOME;
  const prevSession = process.env.FTOWN_SESSION_ID;
  const prevDataDir = process.env.FTOWN_DATA_DIR;
  const prevFetch = globalThis.fetch;
  const prevLog = console.log;
  const prevError = console.error;
  const requests: Recorded[] = [];
  const output: string[] = [];
  mkdirSync(join(home, '.ftown'));
  process.env.HOME = home;
  process.env.FTOWN_DATA_DIR = join(home, '.ftown', 'data');
  delete process.env.FTOWN_SESSION_ID;
  const secure = await secureFixture(join(home, '.ftown'), async (url, init) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET', ...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
    const last = requests.at(-1)!;
    const urlText = String(url);
    if (last.method === 'GET' && urlText.includes('/api/sessions/')) {
      return new Response(JSON.stringify({ capabilities: { sessionMetadata: { preview: true } } }));
    }
    const note = JSON.stringify(last.body ?? '').includes('film.html') ? { note: 'Previews do not play video' } : {};
    return new Response(JSON.stringify({ session: { id: 'sess-1', preview: { id: 'x', files: [] } }, ...note }));
  }, 12345);
  writeFileSync(join(home, '.ftown', 'bridge.json'), JSON.stringify(secure.pointer));
  globalThis.fetch = secure.fetch;
  console.log = (...args: unknown[]) => { output.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { output.push(args.map(String).join(' ')); };
  try { await run(requests, output); } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevSession === undefined) delete process.env.FTOWN_SESSION_ID; else process.env.FTOWN_SESSION_ID = prevSession;
    if (prevDataDir === undefined) delete process.env.FTOWN_DATA_DIR; else process.env.FTOWN_DATA_DIR = prevDataDir;
    await secure.security.close();
    globalThis.fetch = prevFetch; console.log = prevLog; console.error = prevError;
    rmSync(home, { recursive: true, force: true });
  }
}

test('CLI preview supports replace, --add, --remove, --clear with mutual exclusivity', async () => {
  await cliFixture(async (requests, output) => {
    process.env.FTOWN_SESSION_ID = 'sess-1';
    // replace with two files, ordered
    assert.equal(await runSessions(['preview', 'a.html', 'b.md']), 0);
    const putReplace = requests.at(-1)!;
    assert.equal(putReplace.method, 'PUT');
    assert.equal((putReplace.body as Record<string, unknown>).mode, 'replace');
    const replacePaths = (putReplace.body as { paths: string[] }).paths;
    assert.deepEqual(replacePaths.map((p) => p.slice(p.lastIndexOf('/') + 1)), ['a.html', 'b.md']);
    assert.ok(replacePaths.every((p) => p.startsWith('/')));
    // --add appends
    assert.equal(await runSessions(['preview', '--add', 'c.html']), 0);
    const putAdd = requests.at(-1)!;
    assert.equal(putAdd.method, 'PUT');
    assert.equal((putAdd.body as Record<string, unknown>).mode, 'add');
    assert.equal((putAdd.body as { paths: string[] }).paths.length, 1);
    // --remove by basename
    assert.equal(await runSessions(['preview', '--remove', 'b.md']), 0);
    const delRemove = requests.at(-1)!;
    assert.equal(delRemove.method, 'DELETE');
    assert.deepEqual(delRemove.body, { names: ['b.md'] });
    // --clear sends no body
    assert.equal(await runSessions(['preview', '--clear']), 0);
    const delClear = requests.at(-1)!;
    assert.equal(delClear.method, 'DELETE');
    assert.equal(delClear.body, undefined);
    // JSON output carries the session (files at preview.files)
    const parsed = JSON.parse(output.at(-1) ?? '{}') as { session?: { preview?: { files?: unknown[] } } };
    assert.ok(parsed.session);
    // a note of the bridge reaches the agent, a line of its own in the plain form
    assert.equal(await runSessions(['preview', 'film.html']), 0);
    assert.equal((JSON.parse(output.at(-1)!) as { note?: string }).note, 'Previews do not play video');
    assert.equal(await runSessions(['preview', '--plain', 'film.html']), 0);
    assert.equal(output.at(-1), 'preview registered for sess-1\nPreviews do not play video');
    // mutual exclusivity and usage errors mutate nothing
    const before = requests.length;
    assert.equal(await runSessions(['preview', '--add', 'a.html', '--remove', 'b.md']), 1);
    assert.equal(await runSessions(['preview', '--add', 'a.html', '--clear']), 1);
    assert.equal(await runSessions(['preview', 'a.html', '--add', 'b.html']), 1);
    assert.equal(await runSessions(['preview', 'a.html', '--clear']), 1);
    assert.equal(await runSessions(['preview']), 1);
    assert.equal(requests.length, before);
    // help documents limits
    assert.equal(await runSessions(['preview', '--help']), 0);
    assert.ok(output.some((line) => line.includes('.html') || line.includes('preview files') || line.includes('12')));
    assert.equal(requests.length, before);
  });
});

/** Resolves once `count` requests are held, instead of guessing how long a busy machine takes to get there. */
function held(controller: object, count: number): Promise<void> {
  return waitUntil(() => (controller as { previewWaiters: number }).previewWaiters >= count);
}

/** A registered single-file preview and the revision a browser would already hold. */
async function waitingPreview(t: TestContext) {
  steadyClock(t);
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-wait-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'page.html');
  await writeFile(path, '<p>one</p>');
  const { controller } = setup([makeSession(root)]);
  (controller as unknown as { previewWaitCheckMs: number }).previewWaitCheckMs = 5;
  const set = await controller.setPreview('sess-1', [path]);
  assert.ok(set.ok);
  if (!set.ok) throw new Error('unreachable');
  const previewId = set.session.preview!.id;
  const fileId = set.session.preview!.files[0].id;
  const first = await controller.getPreviewStatus('sess-1', previewId, fileId);
  assert.ok(first.ok && first.preview.state === 'ready');
  if (!first.ok || first.preview.state !== 'ready') throw new Error('unreachable');
  // The marker a browser needs before it may ask to wait.
  assert.equal(first.preview.wait, true);
  return { root, path, controller, previewId, fileId, revision: first.preview.revision };
}

test('a waiting status request is answered when the file is replaced, not before', async (t) => {
  const { root, path, controller, previewId, fileId, revision } = await waitingPreview(t);
  let answered = false;
  const pending = controller.getPreviewStatus('sess-1', previewId, fileId, revision, 20_000).then(result => { answered = true; return result; });
  await held(controller, 1);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(answered, false);
  // Published the documented way: written beside the file, then renamed over it.
  const next = join(root, '.page.html.tmp');
  await writeFile(next, '<p>two</p>');
  await rename(next, path);
  const result = await pending;
  assert.ok(result.ok && result.preview.state === 'ready');
  if (result.ok && result.preview.state === 'ready') {
    assert.equal(result.preview.revision, createHash('sha256').update('<p>two</p>').digest('hex'));
    assert.notEqual(result.preview.revision, revision);
  }
});

test('a waiting status request answers unchanged once its wait is over', async (t) => {
  const { controller, previewId, fileId, revision } = await waitingPreview(t);
  const started = performance.now();
  const result = await controller.getPreviewStatus('sess-1', previewId, fileId, revision, 80);
  assert.ok(performance.now() - started >= 70);
  assert.ok(result.ok && result.preview.state === 'unchanged');
});

test('a file rewritten with the same content keeps the request waiting', async (t) => {
  const { root, path, controller, previewId, fileId, revision } = await waitingPreview(t);
  const started = performance.now();
  const pending = controller.getPreviewStatus('sess-1', previewId, fileId, revision, 150);
  await held(controller, 1);
  // Renamed over it: a file rewritten in place is empty for a moment, which is a different content.
  const next = join(root, '.page.html.tmp');
  await writeFile(next, '<p>one</p>');
  await rename(next, path);
  const result = await pending;
  assert.ok(result.ok && result.preview.state === 'unchanged');
  assert.ok(performance.now() - started >= 140);
});

test('a waiting status request reports a deleted file at once', async (t) => {
  const { path, controller, previewId, fileId, revision } = await waitingPreview(t);
  const pending = controller.getPreviewStatus('sess-1', previewId, fileId, revision, 20_000);
  await held(controller, 1);
  await rm(path);
  const result = await pending;
  assert.ok(result.ok && result.preview.state === 'unavailable');
});

test('waiting ends at once when the bridge stops holding requests, and is never started while it is closed', async (t) => {
  const { controller, previewId, fileId, revision } = await waitingPreview(t);
  let open = true;
  controller.setPreviewWaitGate(() => open);
  const pending = controller.getPreviewStatus('sess-1', previewId, fileId, revision, 20_000);
  await held(controller, 1);
  open = false;
  const started = performance.now();
  const ended = await pending;
  assert.ok(ended.ok && ended.preview.state === 'unchanged');
  const closed = await controller.getPreviewStatus('sess-1', previewId, fileId, revision, 20_000);
  assert.ok(closed.ok && closed.preview.state === 'unchanged');
  assert.ok(performance.now() - started < 20_000, 'it waited');
});

test('more waiting requests than the bridge holds are answered at once', async (t) => {
  const { controller, previewId, fileId, revision } = await waitingPreview(t);
  let open = true;
  controller.setPreviewWaitGate(() => open);
  // Started one after another: the file reader itself only allows a few reads at the same moment.
  const waiting: ReturnType<typeof controller.getPreviewStatus>[] = [];
  let settled = 0;
  for (let i = 0; i < PREVIEW_MAX_WAITERS; i++) {
    waiting.push(controller.getPreviewStatus('sess-1', previewId, fileId, revision, 20_000).finally(() => { settled++; }));
    await held(controller, i + 1);
  }
  assert.equal(settled, 0);
  const started = performance.now();
  const extra = await controller.getPreviewStatus('sess-1', previewId, fileId, revision, 20_000);
  assert.ok(extra.ok && extra.preview.state === 'unchanged');
  assert.ok(performance.now() - started < 20_000, 'it waited');
  open = false;
  for (const result of await Promise.all(waiting)) assert.ok(result.ok && result.preview.state === 'unchanged');
  // The slots are free again.
  open = true;
  const again = controller.getPreviewStatus('sess-1', previewId, fileId, revision, 60);
  assert.ok((await again).ok);
});

test('a wait outside the accepted range is refused', async (t) => {
  const { controller, previewId, fileId, revision } = await waitingPreview(t);
  for (const waitMs of [-1, 1.5, PREVIEW_MAX_WAIT_MS + 1, Number.NaN]) {
    const result = await controller.getPreviewStatus('sess-1', previewId, fileId, revision, waitMs);
    assert.deepEqual(result, { ok: false, code: 'invalid', message: 'Invalid preview request' });
  }
});

test('bundle membership survives page mutations and asset edits invalidate an issued revision', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = join(root, 'site');
  const css = join(site, 'style.css');
  await mkdir(join(site, 'guide'), { recursive: true });
  await writeFile(join(site, 'index.html'), '<h1>Home</h1>');
  await writeFile(join(site, 'guide', 'index.html'), '<link rel="stylesheet" href="../style.css">');
  await writeFile(css, 'body { color: red }');
  await writeFile(join(root, 'notes.md'), '# Notes');
  const { controller } = setup([makeSession(root)]);
  const set = await controller.setPreview('sess-1', [site]);
  assert.ok(set.ok && set.session.preview);
  assert.deepEqual(set.session.preview.files.map(file => file.fileName), ['index.html', 'guide/index.html']);
  assert.ok((await controller.addPreview('sess-1', [join(root, 'notes.md')])).ok);
  const removed = await controller.removePreview('sess-1', ['index.html']);
  assert.ok(removed.ok && removed.session.preview);
  const { id, files: [guide] } = removed.session.preview;
  assert.equal(guide.fileName, 'guide/index.html');
  assert.equal(guide.bundled, true);

  // Exercise the persisted shape on a fresh controller, including relative asset resolution.
  const resumed = setup([JSON.parse(JSON.stringify(removed.session))]).controller;
  const status = await resumed.getPreviewStatus('sess-1', id, guide.id);
  assert.ok(status.ok && status.preview.state === 'ready');
  const original = status.preview.revision;
  await writeFile(css, 'body { color: blue }');
  const changed = await resumed.getPreviewStatus('sess-1', id, guide.id, original);
  assert.ok(changed.ok && changed.preview.state === 'ready');
  const stale = await resumed.getPreviewChunk('sess-1', id, guide.id, original, 0);
  assert.ok(stale.ok && stale.preview.state === 'stale_revision');

  await rm(css);
  const missing = await resumed.getPreviewStatus('sess-1', id, guide.id, changed.preview.revision);
  assert.ok(missing.ok && missing.preview.state === 'ready');
  const elsewhere = join(root, 'private.css');
  await writeFile(elsewhere, 'private contents');
  await symlink(elsewhere, css);
  const swapped = await resumed.getPreviewStatus('sess-1', id, guide.id);
  assert.ok(swapped.ok && swapped.preview.state === 'unavailable' && swapped.preview.reason === 'invalid_file');
});
