import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CHUNK_BYTES, extractSnapshot, installSnapshot, readSnapshot, sha256 } from './folder-snapshot.js';
import { TRANSFER_CREDIT_BYTES, TRANSFER_FRAME_BYTES, TRANSFER_ID_BYTES } from './folder-transfer-protocol.js';
import { FolderTransfers } from './folder-transfer.js';
import { inode, TransferJournal } from './folder-transfer-journal.js';
import { PeerTargetError, type PeerControl } from './peer-control.js';
import { PeerLinkError } from './peer-link.js';

const sourceEndpoint = 'paired-sender';
const channel = 'test-channel';
const wire = (transfers: FolderTransfers, input: unknown, endpoint = sourceEndpoint, link = channel) =>
  transfers.wire(endpoint, input, link);
function feed(transfers: FolderTransfers, id: string, bytes: Buffer, endpoint = sourceEndpoint, link = channel): void {
  const prefix = Buffer.from(id.replaceAll('-', ''), 'hex');
  const width = TRANSFER_FRAME_BYTES - TRANSFER_ID_BYTES;
  for (let offset = 0; offset < bytes.length; offset += width) {
    transfers.binary(endpoint, link, Buffer.concat([prefix, bytes.subarray(offset, offset + width)]));
  }
}
async function batch(transfers: FolderTransfers, id: string, bytes: Buffer, offset = 0): Promise<void> {
  feed(transfers, id, bytes);
  await wire(transfers, { action: 'flush', id, bytes: offset + bytes.length });
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-transfer-test-'));
  const source = join(dir, 'source');
  const destination = join(dir, 'destination');
  const journalPath = join(dir, 'journal');
  const peers = {
    resolve: () => ({ bridgeId: 'peer', endpoint: { id: sourceEndpoint } }),
    connectDirect: async () => false,
    directHttp: async () => assert.fail('No data exchange without a direct link'),
  } as unknown as PeerControl;
  const open = () => new FolderTransfers(peers, new TransferJournal(journalPath));
  const transfers = open();
  await mkdir(source);
  await writeFile(join(source, 'fixture'), 'synthetic data');
  t.after(async () => {
    await transfers.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, source, destination, transfers, open, journalPath };
}

type Status = { id: string; state: string; error?: string; bytes: number };
async function prepare(transfers: FolderTransfers, path: string): Promise<string> {
  return ((await transfers.local({ action: 'receive', bridge: 'sender', path })) as Status).id;
}

async function waitFor(transfers: FolderTransfers, id: string, wanted: string, signal: AbortSignal): Promise<Status> {
  for (;;) {
    const status = await transfers.local({ action: 'status', id }) as Status;
    if (status.state === wanted) return status;
    assert.ok(['connecting', 'copying', 'installing', 'verifying'].includes(status.state), JSON.stringify(status));
    await delay(10, undefined, { signal });
  }
}

async function transmit(transfers: FolderTransfers, id: string, source: string, corruptDigest = false): Promise<void> {
  const hash = sha256();
  let offset = 0;
  await wire(transfers, { action: 'begin-binary', id });
  for await (const block of readSnapshot(source, new AbortController().signal)) {
    hash.update(block);
    await batch(transfers, id, block, offset);
    offset += block.length;
  }
  await wire(transfers, { action: 'verify', id, bytes: offset, digest: corruptDigest ? '0'.repeat(64) : hash.digest('hex') });
}

test('receiver refuses existing destinations and binds an invitation to its chosen sender', async t => {
  const { transfers, destination, dir } = await fixture(t);
  await mkdir(destination);
  await assert.rejects(prepare(transfers, destination), /Destination already exists/);
  assert.deepEqual(await readdir(destination), []);
  await rm(destination, { recursive: true });
  const id = await prepare(transfers, destination);
  for (const action of ['begin', 'status', 'cancel']) {
    await assert.rejects(wire(transfers, { id, action }, 'other-peer'), /No matching receive invitation/);
  }
  await wire(transfers, { action: 'begin-binary', id });
  await batch(transfers, id, Buffer.from('partial'));
  assert.equal((await transfers.local({ action: 'cancel', id }) as Status).state, 'cancelled');
  assert.equal((await wire(transfers, { action: 'status', id })).state, 'cancelled');
  assert.ok(!(await readdir(dir)).some(name => name.startsWith('.ftown-transfer-')));
  await assert.rejects(lstat(destination), { code: 'ENOENT' });
});

test('a sender reports a missing direct link and starts no data exchange', { timeout: 5_000 }, async t => {
  const { transfers, source } = await fixture(t);
  const id = crypto.randomUUID();
  await transfers.local({ action: 'send', bridge: 'recipient', path: source, id });
  const status = await waitFor(transfers, id, 'failed', t.signal);
  assert.match(status.error!, /No direct bridge link/);
});

test('a mismatched envelope checksum leaves no destination or retained spool', { timeout: 5_000 }, async t => {
  const { transfers, source, destination, dir, journalPath } = await fixture(t);
  const id = await prepare(transfers, destination);
  await transmit(transfers, id, source, true);
  const failed = await waitFor(transfers, id, 'failed', t.signal);
  assert.match(failed.error!, /checksum mismatch/);
  // close waits for the cleanup already in progress.
  await transfers.close();
  assert.deepEqual(await readdir(journalPath), []);
  assert.ok(!(await readdir(dir)).some(name => name.startsWith('.ftown-transfer-')));
  await assert.rejects(lstat(destination), { code: 'ENOENT' });
});

test('a destination created after begin stays intact and the verified copy retries after restart', { timeout: 5_000 }, async t => {
  const { transfers, source, destination, dir, open, journalPath } = await fixture(t);
  const id = await prepare(transfers, destination);
  await wire(transfers, { action: 'begin-binary', id });
  const blocks: Buffer[] = [];
  for await (const block of readSnapshot(source, t.signal)) blocks.push(Buffer.from(block));
  const snapshot = Buffer.concat(blocks);
  await batch(transfers, id, snapshot);
  await mkdir(destination);
  await writeFile(join(destination, 'existing'), 'leave this alone');
  await wire(transfers, { action: 'verify', id, bytes: snapshot.length, digest: sha256().update(snapshot).digest('hex') });
  await waitFor(transfers, id, 'retained', t.signal);
  assert.deepEqual(await readdir(destination), ['existing']);
  await transfers.close();

  const recovered = open();
  t.after(() => recovered.close());
  const saved = await recovered.local({ action: 'status', id }) as Status;
  assert.equal(saved.state, 'retained');
  assert.equal(saved.bytes, snapshot.length);
  await rm(destination, { recursive: true });
  await rm(source, { recursive: true });
  await recovered.local({ action: 'retry', id });
  await waitFor(recovered, id, 'installed', t.signal);
  assert.equal(await readFile(join(destination, 'fixture'), 'utf8'), 'synthetic data');
  await recovered.close();
  assert.deepEqual(await readdir(journalPath), []);
  assert.ok(!(await readdir(dir)).some(name => name.startsWith('.ftown-transfer-')));
});

test('exclusive install refuses an existing empty directory', { timeout: 5_000 }, async t => {
  const { dir, destination } = await fixture(t);
  const tree = join(dir, 'tree');
  await mkdir(tree);
  await mkdir(destination);
  await assert.rejects(installSnapshot(tree, destination, t.signal), /Exclusive install failed/);
  assert.deepEqual(await readdir(destination), []);
  assert.ok((await lstat(tree)).isDirectory());
});

test('sender rejects symlinks and privileged file modes', async t => {
  const { source, dir } = await fixture(t);
  const consume = async () => {
    for await (const _block of readSnapshot(source, t.signal)) { /* consume */ }
  };
  const outside = join(dir, 'outside');
  await writeFile(outside, 'synthetic outside root');
  await symlink(outside, join(source, 'link'));
  await assert.rejects(consume(), /Cannot read a stable folder snapshot/);
  await rm(join(source, 'link'));
  await chmod(join(source, 'fixture'), 0o6755);
  await assert.rejects(consume(), /Cannot read a stable folder snapshot/);
});

test('receiver rejects absolute and traversing paths, duplicates, and invalid file hashes', async t => {
  const { dir } = await fixture(t);
  const footer = Buffer.alloc(4);
  const header = (path: string, size: number | null) => {
    const json = Buffer.from(JSON.stringify({ path, size }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    return Buffer.concat([length, json]);
  };
  const bad = [
    { snapshot: header('/absolute', null), error: /Invalid snapshot path/ },
    { snapshot: header('../escape', null), error: /Invalid snapshot path/ },
    { snapshot: header('a/'.concat('x'.repeat(256)), null), error: /Invalid snapshot path/ },
    { snapshot: Buffer.concat([header('a', null), header('a', null)]), error: /Invalid snapshot entry order/ },
    { snapshot: Buffer.concat([header('a', null), header('A/b', null)]), error: /Invalid snapshot entry order/ },
    { snapshot: Buffer.concat([header('file', 1), Buffer.from('x'), Buffer.alloc(32)]), error: /file verification failed/ },
  ];
  for (const [i, { snapshot, error }] of bad.entries()) {
    const root = join(dir, `tree-${i}`);
    const spool = join(dir, `spool-${i}`);
    await mkdir(root, { mode: 0o700 });
    const archive = Buffer.concat([snapshot, footer]);
    await writeFile(spool, archive);
    await assert.rejects(extractSnapshot(spool, root, archive.length, sha256().update(archive).digest('hex'), t.signal), error);
  }
});

test('binary credit is limited and frames are bound to the authorized endpoint and link', async t => {
  const { transfers, destination } = await fixture(t);
  const id = await prepare(transfers, destination);
  await wire(transfers, { action: 'begin-binary', id });
  feed(transfers, id, Buffer.from('wrong peer'), 'other-peer');
  feed(transfers, id, Buffer.from('wrong link'), sourceEndpoint, 'another-link');
  const bytes = Buffer.alloc(TRANSFER_CREDIT_BYTES);
  await batch(transfers, id, bytes);
  assert.equal((await wire(transfers, { action: 'status', id })).bytes, bytes.length);
  feed(transfers, id, bytes);
  feed(transfers, id, Buffer.from('beyond credit'));
  await assert.rejects(wire(transfers, { action: 'flush', id, bytes: 2 * bytes.length }), /Invalid snapshot batch/);
  assert.equal((await wire(transfers, { action: 'status', id })).state, 'failed');
});

test('discard removes a retained snapshot and its journal', { timeout: 5_000 }, async t => {
  const { transfers, source, destination, dir, journalPath } = await fixture(t);
  const id = await prepare(transfers, destination);
  await wire(transfers, { action: 'begin-binary', id });
  let offset = 0;
  const hash = sha256();
  for await (const block of readSnapshot(source, t.signal)) {
    hash.update(block);
    await batch(transfers, id, block, offset);
    offset += block.length;
  }
  await mkdir(destination);
  await wire(transfers, { action: 'verify', id, bytes: offset, digest: hash.digest('hex') });
  await waitFor(transfers, id, 'retained', t.signal);
  assert.equal((await transfers.local({ action: 'discard', id }) as Status).state, 'cancelled');
  assert.deepEqual(await readdir(journalPath), []);
  assert.ok(!(await readdir(dir)).some(name => name.startsWith('.ftown-transfer-')));
  assert.deepEqual(await readdir(destination), []);
});

test('startup removes staged partial data from interrupted receivers', async t => {
  const { transfers, destination, dir, open, journalPath } = await fixture(t);
  const id = await prepare(transfers, destination);
  await wire(transfers, { action: 'begin-binary', id });
  await batch(transfers, id, Buffer.from('partial'));
  const creating = crypto.randomUUID();
  const emptyStage = join(dir, `.ftown-transfer-${crypto.randomUUID()}`);
  await new TransferJournal(journalPath).save(creating, {
    destination: join(dir, 'another-destination'), endpoint: sourceEndpoint, stage: emptyStage,
  });
  await mkdir(emptyStage, { mode: 0o700 });
  // Open a fresh instance without the original shutdown cleanup, including a
  // second transfer interrupted between staging directory creation and journaling its inode.
  const recovered = open();
  t.after(() => recovered.close());
  const status = await recovered.local({ action: 'status', id }) as Status;
  assert.equal(status.state, 'failed');
  assert.deepEqual(await readdir(journalPath), []);
  assert.ok(!(await readdir(dir)).some(name => name.startsWith('.ftown-transfer-')));
});


test('Node traversal detects a source file changed during streaming', async t => {
  const { source } = await fixture(t);
  const file = join(source, 'fixture');
  await writeFile(file, Buffer.alloc(3 * CHUNK_BYTES));
  const snapshot = readSnapshot(source, t.signal);
  assert.equal((await snapshot.next()).done, false);
  await writeFile(file, 'changed mid-copy');
  await assert.rejects(async () => {
    for await (const _block of snapshot) { /* consume */ }
  }, /Cannot read a stable folder snapshot/);
});

test('startup removes a recorded empty install reservation and preserves the spool', async t => {
  const { transfers, source, destination, journalPath, open } = await fixture(t);
  const id = await prepare(transfers, destination);
  await wire(transfers, { action: 'begin-binary', id });
  await mkdir(destination);
  let offset = 0;
  const digest = sha256();
  for await (const block of readSnapshot(source, t.signal)) {
    digest.update(block);
    await batch(transfers, id, block, offset);
    offset += block.length;
  }
  await wire(transfers, { action: 'verify', id, bytes: offset, digest: digest.digest('hex') });
  await waitFor(transfers, id, 'retained', t.signal);
  await transfers.close();

  const journal = new TransferJournal(journalPath);
  const [{ saved }] = await journal.entries();
  saved.committing = { tree: await inode(source), entries: 1, reservation: await inode(destination) };
  await journal.save(id, saved);
  const recovered = open();
  t.after(() => recovered.close());
  assert.equal((await recovered.local({ action: 'status', id }) as Status).state, 'retained');
  await assert.rejects(lstat(destination), { code: 'ENOENT' });
  await recovered.local({ action: 'retry', id });
  await waitFor(recovered, id, 'installed', t.signal);
  assert.equal(await readFile(join(destination, 'fixture'), 'utf8'), 'synthetic data');
});

test('sender uses user discovery and reports the connection diagnosis', { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-transfer-diagnosis-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const observed = Promise.withResolvers<string | undefined>();
  const peers = {
    resolve: () => ({ bridgeId: 'peer', endpoint: { id: sourceEndpoint } }),
    connectDirect: async (_target: string, discovery?: string) => { observed.resolve(discovery); return false; },
    connectionError: () => 'peer answered, but no direct path opened. Use a shared LAN or VPN.',
    directHttp: async () => assert.fail('No data exchange without a direct link'),
  } as unknown as PeerControl;
  const transfers = new FolderTransfers(peers);
  t.after(() => transfers.close());
  const source = join(dir, 'source');
  await mkdir(source);
  const id = crypto.randomUUID();
  await transfers.local({ action: 'send', bridge: 'peer', path: source, id });
  assert.equal(await observed.promise, 'user');
  let status = await transfers.local({ action: 'status', id }) as Status;
  while (status.state === 'connecting') {
    await new Promise<void>(resolve => setImmediate(resolve));
    status = await transfers.local({ action: 'status', id }) as Status;
  }
  assert.equal(status.state, 'failed');
  assert.match(status.error!, /answered, but no direct path opened\. Use a shared LAN or VPN\./);
});

test('remote transfer monitoring uses user discovery and preserves status and cancel safety', { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-transfer-monitor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const modes: (string | undefined)[] = [];
  const finished = Promise.withResolvers<void>();
  let connected = true;
  const peers = {
    resolve: () => ({ bridgeId: 'peer', endpoint: { id: sourceEndpoint } }),
    connectDirect: async (_target: string, mode?: string) => { modes.push(mode); return connected; },
    connectionError: () => 'peer answered, but no direct path opened. Use a shared LAN or VPN.',
    linkChannel: () => 'direct:bridge-link:peer:00000000-0000-4000-8000-000000000000',
    sendBinary: async () => {},
    directHttp: async (_target: string, _path: string, body: { action: string }) => {
      if (body.action === 'verify') { finished.resolve(); throw new Error('lost'); }
      return { status: 200, body: {} };
    },
  } as unknown as PeerControl;
  const transfers = new FolderTransfers(peers);
  t.after(() => transfers.close());
  const source = join(dir, 'source');
  await mkdir(source);
  const id = crypto.randomUUID();
  await transfers.local({ action: 'send', bridge: 'peer', path: source, id });
  await finished.promise;
  connected = false;
  await new Promise<void>(resolve => setImmediate(resolve));
  const fallback = await transfers.local({ action: 'status', id }) as Status;
  assert.equal(fallback.state, 'failed');
  assert.match(fallback.error!, /Check transfer status on the recipient/);
  await assert.rejects(transfers.local({ action: 'cancel', id }), /answered, but no direct path opened\. Use a shared LAN or VPN\. Cancel or discard on the recipient/);
  await assert.rejects(transfers.local({ action: 'discard', id }), /answered, but no direct path opened\. Use a shared LAN or VPN\. Cancel or discard on the recipient/);
  assert.deepEqual(modes, ['user', 'user', 'user', 'user']);
});

async function settle(transfers: FolderTransfers, id: string): Promise<Status> {
  for (;;) {
    const status = await transfers.local({ action: 'status', id }) as Status;
    if (['installed', 'failed', 'cancelled', 'retained'].includes(status.state)) return status;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

test('a folder copy keeps every request and frame on the link it began on', { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-transfer-channel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  await mkdir(source);
  await writeFile(join(source, 'a.txt'), 'alpha');
  await writeFile(join(source, 'b.txt'), 'beta');
  await writeFile(join(source, 'c.txt'), 'gamma');
  // A better link opens as soon as the first frame has gone out; the copy must not follow it.
  let current = 'A';
  const sent: (string | undefined)[] = [];
  const http: { action: string; channel: string | undefined }[] = [];
  const peers = {
    resolve: () => ({ bridgeId: 'peer', endpoint: { id: sourceEndpoint } }),
    connectDirect: async () => true,
    linkChannel: () => current,
    sendBinary: async (_target: string, _frame: Buffer, _signal: AbortSignal, channel?: string) => {
      sent.push(channel);
      current = 'B';
    },
    directHttp: async (_target: string, _path: string, body: { action: string }, channel?: string) => {
      http.push({ action: body.action, channel });
      return body.action === 'verify' ? { status: 200, body: { state: 'installed' } } : { status: 200, body: {} };
    },
  } as unknown as PeerControl;
  const transfers = new FolderTransfers(peers);
  t.after(() => transfers.close());
  const id = crypto.randomUUID();
  await transfers.local({ action: 'send', bridge: 'peer', path: source, id });
  const status = await settle(transfers, id);
  assert.equal(status.state, 'installed', status.error);
  assert.ok(sent.length >= 1, 'at least one binary frame is sent');
  assert.ok(http.some(call => call.action === 'verify'), 'the copy reaches verify');
  assert.deepEqual([...new Set(sent)], ['A']);
  assert.deepEqual([...new Set(http.map(call => call.channel))], ['A']);
});

test('a folder copy fails before any data exchange when its link has no channel', { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-transfer-nochannel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  await mkdir(source);
  await writeFile(join(source, 'a.txt'), 'alpha');
  let exchanges = 0;
  const peers = {
    resolve: () => ({ bridgeId: 'peer', endpoint: { id: sourceEndpoint } }),
    connectDirect: async () => true,
    linkChannel: () => null,
    connectionError: () => 'peer answered, but no direct path opened. Use a shared LAN or VPN.',
    sendBinary: async () => { exchanges++; },
    directHttp: async () => { exchanges++; return { status: 200, body: {} }; },
  } as unknown as PeerControl;
  const transfers = new FolderTransfers(peers);
  t.after(() => transfers.close());
  const id = crypto.randomUUID();
  await transfers.local({ action: 'send', bridge: 'peer', path: source, id });
  const status = await settle(transfers, id);
  assert.equal(status.state, 'failed');
  assert.equal(status.error, 'peer answered, but no direct path opened. Use a shared LAN or VPN.');
  assert.equal(exchanges, 0);
});

/** A sender whose links the test opens and closes. Like PeerControl, a request for a closed link is refused. */
async function relinked(t: TestContext, answer: (action: string, move: (link: string | null) => void) => Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-transfer-relink-'));
  let open: string | null = 'first';
  const http: { action: string; link: string }[] = [];
  const reach = (channel: string | undefined) => {
    if (open === null || (channel !== undefined && channel !== open)) throw new PeerTargetError(503, 'Direct bridge link unavailable');
    return open;
  };
  const peers = {
    resolve: () => ({ bridgeId: 'peer', endpoint: { id: sourceEndpoint } }),
    connectDirect: async () => open !== null,
    connectionError: () => 'peer did not answer.',
    linkChannel: () => open,
    sendBinary: async (_target: string, _frame: Buffer, _signal: AbortSignal, channel?: string) => { reach(channel); },
    directHttp: async (_target: string, _path: string, { action }: { action: string }, channel?: string) => {
      http.push({ action, link: reach(channel) });
      return { status: 200, body: answer(action, link => { open = link; }) };
    },
  } as unknown as PeerControl;
  const transfers = new FolderTransfers(peers);
  t.after(async () => { await transfers.close(); await rm(dir, { recursive: true, force: true }); });
  const source = join(dir, 'source');
  await mkdir(source);
  await writeFile(join(source, 'a.txt'), 'alpha');
  const id = crypto.randomUUID();
  await transfers.local({ action: 'send', bridge: 'peer', path: source, id });
  return { transfers, id, http };
}

const sent = async (transfers: FolderTransfers, id: string) => {
  while ((transfers as unknown as { outgoing: Map<string, unknown> }).outgoing.has(id)) await new Promise<void>(resolve => setImmediate(resolve));
};

for (const [action, wired, state] of [['status', 'status', 'installed'], ['cancel', 'cancel', 'cancelled'], ['discard', 'cancel', 'cancelled']]) {
  test(`${action} reaches the recipient over a new link when the copy's own was lost after verify`, { timeout: 5_000 }, async t => {
    const { transfers, id, http } = await relinked(t, (asked, move) => {
      if (asked === 'verify') { move('second'); throw new Error('lost'); }
      return asked === wired ? { state } : {};
    });
    await sent(transfers, id);
    assert.equal((await transfers.local({ action, id }) as Status).state, state);
    assert.deepEqual(http.at(-1), { action: wired, link: 'second' });
  });
}

test('a sender waiting for the installation follows it to a new link', { timeout: 5_000 }, async t => {
  const { transfers, id, http } = await relinked(t, (action, move) => {
    if (action === 'verify') { move('second'); return { state: 'installing' }; }
    return action === 'status' ? { state: 'installed' } : {};
  });
  await sent(transfers, id);
  // Unlike status, the list asks the recipient nothing.
  assert.equal((await transfers.local({ action: 'list' }) as Status[])[0].state, 'installed');
  assert.deepEqual(http.slice(-2), [{ action: 'verify', link: 'first' }, { action: 'status', link: 'second' }]);
});

test('an interrupted copy is cancelled over a new link but never continued there', { timeout: 5_000 }, async t => {
  const { transfers, id, http } = await relinked(t, (action, move) => {
    if (action === 'begin-binary') move('second');
    return action === 'cancel' ? { state: 'cancelled' } : {};
  });
  assert.equal((await settle(transfers, id)).state, 'failed');
  assert.deepEqual(http, [{ action: 'begin-binary', link: 'first' }, { action: 'cancel', link: 'second' }]);
});

/**
 * Copies over one simulated link that takes every frame at once and hides it, as the socket buffers of the system do. Only an answer tells when the
 * bytes arrived. Time passes only through `rate` (bytes per second), `delayMs` per answer and `takesMs` per frame. `others` is what other traffic
 * always keeps waiting: as soon as it has left, as much follows.
 */
async function overLink(t: TestContext, bytes: number, link: { rate: number; delayMs?: number; takesMs?: (sent: number) => number;
  before?: (action: string, signal?: AbortSignal) => unknown; installing?: boolean; others?: number; copies?: number }) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-transfer-speed-'));
  const source = join(dir, 'source'), now = { ms: 0 }, parts: { id: string; bytes: number; ms: number }[] = [], frames: number[] = [];
  const waits: { action: string; signal?: AbortSignal }[] = [];
  const copies = new Map<string, { waiting: number; startedAt: number; total: number }>();
  const copy = (id: string) => copies.get(id) ?? copies.set(id, { waiting: 0, startedAt: 0, total: 0 }).get(id)!;
  /**
   * With several copies each part is answered only when all others that still send wait for an answer, too, the oldest first. Their data comes
   * from the disk in real time, so otherwise the load of the machine would decide who shares the link with whom.
   */
  const asking: (() => void)[] = [];
  let sending = link.copies ?? 1;
  const ended = new Set<string>();
  /** A copy that verifies or gives up sends no more, also when that request itself fails. */
  const end = (id: string) => { if (ended.has(id)) return; ended.add(id); sending--; answerOldest(); };
  const answerOldest = () => { if (sending > 0 && asking.length === sending) asking.shift()!(); };
  /** When the last byte so far has left the link, and what was handed to it. */
  let busyUntil = 0, handed = 0, sentBytes = 0;
  const hand = (length: number) => { handed += length; busyUntil = Math.max(busyUntil, now.ms) + length / link.rate * 1_000; };
  await mkdir(source);
  await writeFile(join(source, 'data'), Buffer.alloc(bytes, 7));
  const peers = {
    resolve: () => ({ bridgeId: 'peer', endpoint: { id: sourceEndpoint } }), connectDirect: async () => true, linkChannel: () => 'link',
    handedOver: () => handed,
    sendBinary: async (_target: string, frame: Buffer) => {
      const job = copy(frame.toString('hex', 0, TRANSFER_ID_BYTES)), length = frame.length - TRANSFER_ID_BYTES;
      if (job.waiting === 0) job.startedAt = now.ms;
      frames.push(length); job.waiting += length; job.total += length; sentBytes += length;
      hand(length);
      now.ms += link.takesMs?.(sentBytes) ?? 0;
    },
    directHttp: async (_target: string, _path: string, { action, bytes: total, id }: { action: string; bytes?: number; id: string }, _channel?: string, signal?: AbortSignal) => {
      waits.push({ action, signal });
      try {
        await link.before?.(action, signal);
        signal?.throwIfAborted();
        const job = copy(id.replaceAll('-', '')), arrivesAt = busyUntil + (link.delayMs ?? 0);
        if (action === 'flush') {
          assert.equal(total, job.total);
          if (link.others) hand(link.others);
          if (link.copies) await new Promise<void>((resolve, reject) => {
            asking.push(resolve); answerOldest();
            signal?.addEventListener('abort', () => { const at = asking.indexOf(resolve); if (at >= 0) asking.splice(at, 1); reject(signal.reason); }, { once: true });
          });
          now.ms = Math.max(now.ms, arrivesAt);
          parts.push({ id, bytes: job.waiting, ms: now.ms - job.startedAt }); job.waiting = 0;
        } else now.ms = Math.max(now.ms, arrivesAt);
        return { status: 200, body: { state: action === 'verify' ? link.installing ? 'installing' : 'installed' : action === 'status' ? 'installed' : action === 'cancel' ? 'cancelled' : 'copying' } };
      } finally { if (action === 'verify' || action === 'cancel') end(id); }
    },
  } as unknown as PeerControl;
  const transfers = new FolderTransfers(peers, undefined, () => now.ms);
  t.after(async () => { await transfers.close(); await rm(dir, { recursive: true, force: true }); });
  if (link.others) hand(link.others);
  const ids = Array.from({ length: link.copies ?? 1 }, () => crypto.randomUUID());
  for (const id of ids) await transfers.local({ action: 'send', bridge: 'peer', path: source, id });
  return { transfers, id: ids[0], ids, parts, frames, waits, done: () => settle(transfers, ids[0]) };
}
const KB = 1_000, KIB = 1024, MIB = 1024 * 1024;

for (const rate of [20 * KB, 50 * KB, 100 * KB, 300 * KB]) {
  test(`at ${rate / KB} KB/s at most about a second of a copy waits on the link`, { timeout: 20_000 }, async t => {
    const { parts, done } = await overLink(t, 3 * MIB, { rate });
    assert.equal((await done()).state, 'installed');
    assert.equal(parts[0].bytes, 64 * KIB, 'the first part is sent before anything is known about the speed');
    // The smallest part is 32 KiB, which takes longer than a second only below 32 KiB/s.
    const longest = Math.max(1_000, 32 * KIB / rate * 1_000) + 1;
    for (const part of parts.slice(1)) assert.ok(part.ms <= longest, JSON.stringify(part));
    const settled = parts.slice(3, -1);
    assert.ok(settled.length > 3 && settled.every(part => part.ms > 900), 'and not much less, so few answers are needed');
  });
}

test('on a fast link the parts grow four times each up to the limit of the recipient', { timeout: 20_000 }, async t => {
  const { parts, done } = await overLink(t, 60 * MIB, { rate: 200 * MIB, delayMs: 1 });
  assert.equal((await done()).state, 'installed');
  assert.deepEqual(parts.slice(0, 6).map(part => part.bytes), [64 * KIB, 256 * KIB, MIB, 4 * MIB, TRANSFER_CREDIT_BYTES, TRANSFER_CREDIT_BYTES]);
});

test('a link that gets slow in the middle of a part ends the part, and the next ones fit the new speed', { timeout: 20_000 }, async t => {
  // From 8 MiB on every frame waits 300 ms for room.
  const { parts, done } = await overLink(t, 10 * MIB, { rate: 200 * MIB, takesMs: sent => sent > 8 * MIB ? 300 : 0 });
  assert.equal((await done()).state, 'installed');
  const slow = parts.findIndex(part => part.ms >= 1_000);
  assert.ok(slow > 0 && parts[slow].bytes < TRANSFER_CREDIT_BYTES, JSON.stringify(parts));
  for (const part of parts.slice(slow)) assert.ok(part.ms < 1_400, JSON.stringify(part));
  for (const part of parts.slice(slow + 1)) assert.ok(part.bytes <= 5 * TRANSFER_FRAME_BYTES, JSON.stringify(part));
});

for (const [rate, others] of [[1_000 * KB, MIB], [3_000 * KB, 3 * MIB], [100 * KB, MIB]] as const) {
  test(`beside uploads that always keep ${others / MIB} MiB waiting at ${rate / KB} KB/s, a copy still sends what the link carries in a second`, { timeout: 20_000 }, async t => {
    const { parts, done } = await overLink(t, Math.min(30 * MIB, 16 * rate), { rate, others });
    assert.equal((await done()).state, 'installed');
    const settled = parts.slice(4, -1);
    assert.ok(settled.length > 2, JSON.stringify(parts));
    for (const part of settled) assert.ok(part.bytes > 0.7 * rate && part.bytes < 1.3 * rate, JSON.stringify(settled));
  });
}

test('a part is never smaller than 32 KiB, however slow the link', { timeout: 20_000 }, async t => {
  const { parts, done } = await overLink(t, 400 * KIB, { rate: 5 * KB });
  assert.equal((await done()).state, 'installed');
  assert.deepEqual([...new Set(parts.slice(1, -1).map(part => part.bytes))], [32 * KIB]);
});

test('several copies on one link share the second, and the last one has it alone', { timeout: 20_000 }, async t => {
  const rate = MIB;
  const { transfers, ids, parts } = await overLink(t, 8 * MIB, { rate, copies: 2 });
  for (const id of ids) {
    const { state, error } = await settle(transfers, id);
    assert.deepEqual([state, error], ['installed', undefined]);
  }
  const last = Math.min(...ids.map(id => parts.findLastIndex(part => part.id === id)));
  const together = parts.slice(8, last);
  assert.ok(together.length > 4 && together.every(part => part.bytes < 0.7 * rate), JSON.stringify(together));
});

test('every step of a copy waits patiently for its answer', { timeout: 20_000 }, async t => {
  const { waits, done } = await overLink(t, KIB, { rate: 100 * KB, installing: true });
  assert.equal((await done()).state, 'installed');
  assert.deepEqual(waits.map(({ action, signal }) => [action, signal instanceof AbortSignal]), ['begin-binary', 'flush', 'verify', 'status'].map(action => [action, true]));
});

test('a copy waits patiently for all its answers but that to cancel, and a cancel ends the wait', { timeout: 20_000 }, async t => {
  const { transfers, id, waits, done } = await overLink(t, MIB, { rate: 100 * KB, before: async (action, signal) => {
    if (action !== 'flush') return;
    const aborted = once(signal!, 'abort');
    void transfers.local({ action: 'cancel', id });
    await aborted;
  } });
  assert.equal((await done()).state, 'cancelled');
  assert.deepEqual(waits.map(({ action, signal }) => [action, signal?.aborted]), [['begin-binary', true], ['flush', true], ['cancel', undefined]]);
});

for (const [name, error] of [['a lost link', new PeerLinkError('lost')], ['a link that is gone', new PeerTargetError(503, 'Direct bridge link unavailable')]] as const) {
  test(`${name} ends a copy with a plain sentence`, { timeout: 20_000 }, async t => {
    const { done } = await overLink(t, MIB, { rate: 100 * KB, before: action => { if (action === 'flush') throw error; } });
    const { state, error: sentence } = await done();
    assert.deepEqual([state, sentence], ['failed', 'The connection to the other computer was lost during the copy. Start the copy again.']);
  });
}
