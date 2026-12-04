import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { startPeerLan } from '../peer-lan.js';
import { PeerLinks } from '../peer-link.js';
import type { LedgerBridge } from '../security/ledger/protocol.js';
import {
  append, createSigningKey, digest, exportWorkspaceState, get, importWorkspaceState, installWriter, put, readWorkspace,
  requireWorkspaceMember, revokeWorkspaceMember, transaction, workspaceForkEvidence, type WorkspaceMember,
} from './authority.js';
import { localWorkspaceMember } from './device.js';
import { WorkspacePeerSync } from './peer-sync.js';
import { startWorkspaceEnrollmentListener, refreshWorkspaceFromWriter } from './listener.js';

const host = '127.0.0.1';

async function eventually(t: TestContext, check: () => boolean) {
  while (!check()) await delay(5, undefined, { signal: t.signal });
}
async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ftown-roster-links-'));
  const dirs = ['a', 'b', 'c', 'd'].map(name => join(root, name));
  const recovery = createSigningKey();
  const workspaceId = digest(Buffer.from(recovery.publicKey, 'base64url'));
  const members = await Promise.all(dirs.map(dir => localWorkspaceMember(dir, workspaceId)));
  for (const member of members) delete member.lan; // The fixture uses only its ephemeral loopback listeners.
  const links: PeerLinks[] = [];
  t.after(async () => {
    for (const set of links) set.closeAll();
    await rm(root, { recursive: true, force: true });
  });
  installWriter(dirs[0], recovery, members[0], 'strict');
  const add = (dir: string, member: WorkspaceMember) => {
    const old = readWorkspace(dir)!;
    transaction(dir, db => append(db, { type: 'add', member }, old.head));
  };
  for (const member of members.slice(1)) add(dirs[0], member);
  const base = exportWorkspaceState(dirs[0]);
  for (const dir of dirs.slice(1)) importWorkspaceState(dir, base, workspaceId);
  async function start(index: number, statePort?: number) {
    const dir = dirs[index], self = members[index];
    const cert = loadPeerPqIdentity(dir)!;
    const peers = (): LedgerBridge[] => {
      try {
        const s = readWorkspace(dir)!;
        if (s.leaseUntil <= Date.now() || !s.members.some(x => x.id === self.id)) return [];
        return s.members.flatMap(m => m.id !== self.id && m.bridgeId ? [{ bridgeId: m.bridgeId, endpoint: m.endpoint,
          authPublicKey: m.authPublicKey, label: m.label, approvedAt: 0 }] : []);
      } catch { return []; }
    };
    const fingerprint = (id: string) => readWorkspace(dir)?.members.find(m => m.id === id)?.certFingerprint;
    const manager: PeerLinks = new PeerLinks({
      bridgeId: self.bridgeId!, endpointId: self.id, peers, roster: new WorkspacePeerSync(dir, workspaceId, () => manager.revalidate()),
      hybridTls: { ...cert, fingerprint: cert.fingerprint256, available: true, requireHybrid: true, remember() {}, has: () => true,
        independentTrust: { ...cert, fingerprint, requireAll: true } },
      log() {}, execute: async () => { throw new Error('Roster transfer reached the application executor'); },
    });
    links.push(manager);
    const lan = await startPeerLan({ dataDir: dir, links: manager, scope: workspaceId, statePort, peers, discovery: false, host, port: 0 });
    return { lan, manager, async connect(dest: number, port: number) {
      const peer = peers().find(x => x.endpoint.id === members[dest].id)!;
      lan.introduce(peer, { host, port });
      assert.equal(await lan.dial(peer), true);
    } };
  }
  return { root, dirs, members, workspaceId, start, add };
}

test('a replica carries a signed revocation to another bridge after the writer has gone offline and the removed peer link closes', { timeout: 15_000 }, async t => {
  const w = await workspace(t);
  const [a, b, c, d] = await Promise.all(w.dirs.map((_, i) => w.start(i)));
  await b.connect(0, a.lan.port);
  await c.connect(3, d.lan.port);
  assert.equal(d.manager.status().length, 1);
  const before = readWorkspace(w.dirs[0])!;
  const next = revokeWorkspaceMember(w.dirs[0], w.members[3].id, before.head);
  await eventually(t, () => readWorkspace(w.dirs[1])!.head === next.head);
  a.manager.closeAll();
  await c.connect(1, b.lan.port);
  await eventually(t, () => readWorkspace(w.dirs[2])!.head === next.head && d.manager.status().length === 0);
  assert.deepEqual(readWorkspace(w.dirs[2])!.revoked, [w.members[3].id]);
  assert.equal(c.manager.channel(w.members[3].bridgeId!), null);
  assert.equal(c.manager.channel(w.members[1].bridgeId!) !== null, true);
});

test('different-length signed forks are detected by both the earlier and the later replica', { timeout: 15_000 }, async t => {
  const w = await workspace(t);
  // Two independently restored writer backups model an operator starting two copies of one key.
  const writer = transaction(w.dirs[0], db => get<string>(db, 'writer'));
  transaction(w.dirs[1], db => put(db, 'writer', writer));
  w.add(w.dirs[0], await localWorkspaceMember(join(w.root, 'left'), w.workspaceId));
  // Exercise a fork whose longer branch must cross multiple bounded roster frames.
  for (let i = 0; i < 9; i++) w.add(w.dirs[0], await localWorkspaceMember(join(w.root, 'left-' + i), w.workspaceId));
  w.add(w.dirs[1], await localWorkspaceMember(join(w.root, 'right'), w.workspaceId));
  const [a,b] = await Promise.all([w.start(0),w.start(1)]);
  await b.connect(0, a.lan.port);
  const quarantined = (i: number) => transaction(w.dirs[i], db => !!get(db, 'quarantine'));
  await eventually(t, () => quarantined(0) && quarantined(1));
  assert.equal(a.manager.status().length, 0);
  assert.equal(b.manager.status().length, 0);
  for (const dir of w.dirs.slice(0, 2)) {
    assert.equal(workspaceForkEvidence(dir).length, 2);
    assert.throws(() => requireWorkspaceMember(dir, w.members[0].id));
  }
});

test('an expired replica regains signed membership from a retained replica contact without a writer address', { timeout: 15_000 }, async t => {
  const w = await workspace(t);
  const listener = await startWorkspaceEnrollmentListener(w.dirs[1], { host, port: 0 });
  t.after(() => listener.close());
  const c = await w.start(2);
  const b = await w.start(1, listener.port);
  await c.connect(1, b.lan.port);
  b.manager.closeAll(); c.manager.closeAll();
  const now = Date.now.bind(Date);
  const elapsed = readWorkspace(w.dirs[2])!.leaseUntil - now() + 1000;
  t.mock.method(Date, 'now', () => now() + elapsed);
  assert.throws(() => requireWorkspaceMember(w.dirs[2], w.members[1].id), /expired/);
  const next = revokeWorkspaceMember(w.dirs[0], w.members[3].id, readWorkspace(w.dirs[0])!.head);
  importWorkspaceState(w.dirs[1], exportWorkspaceState(w.dirs[0]), w.workspaceId);
  assert.equal(await refreshWorkspaceFromWriter(w.dirs[2]), true);
  assert.equal(readWorkspace(w.dirs[2])!.head, next.head);
  assert.equal(requireWorkspaceMember(w.dirs[2], w.members[1].id).id, w.members[1].id);
  const db = new DatabaseSync(join(w.dirs[2], 'workspace-v3', 'trust.sqlite'), { readOnly: true });
  try {
    const version = () => db.prepare('PRAGMA data_version').get()?.data_version;
    const before = version();
    assert.equal(await refreshWorkspaceFromWriter(w.dirs[2]), false);
    assert.equal(version(), before, 'an unchanged head must not rewrite the replica');
  } finally { db.close(); }
});

test('stopping a replica refresh closes its in-flight state request and leaves the local head unchanged', { timeout: 12_000 }, async t => {
  const w = await workspace(t);
  const target = loadPeerPqIdentity(w.dirs[1])!;
  const received = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
  const endpoint = createHttpsServer({ cert: target.cert, key: target.key, minVersion: 'TLSv1.3', ecdhCurve: 'SecP384r1MLKEM1024', sigalgs: 'mldsa87' }, (req, res) => {
    assert.equal(req.url, '/state');
    res.once('close', disconnected.resolve);
    received.resolve();
  });
  await new Promise<void>((resolve, reject) => { endpoint.once('error', reject); endpoint.listen(0, host, resolve); });
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
  const address = endpoint.address();
  assert.ok(address && typeof address === 'object');
  transaction(w.dirs[2], db => put(db, 'upstream', { id: w.members[2].id,
    address: { host, port: address.port, workspaceId: w.workspaceId, fingerprint: target.fingerprint256 } }));
  const before = readWorkspace(w.dirs[2])!.head;
  const stop = new AbortController();
  const refresh = refreshWorkspaceFromWriter(w.dirs[2], stop.signal);
  await received.promise;
  stop.abort();
  await assert.rejects(refresh, { name: 'AbortError' });
  await disconnected.promise;
  assert.equal(readWorkspace(w.dirs[2])!.head, before);
});
