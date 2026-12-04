import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { localWorkspaceMember } from './device.js';
import { createSigningKey, digest, installWriter, readWorkspace, type WorkspaceSnapshot } from './authority.js';
import { workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { newSignalId } from './rendezvous-wire.js';
import { WorkspaceRendezvous, type Introduction } from './rendezvous.js';

const offerSdp = 'v=0\r\na=candidate:1 1 UDP 1 192.0.2.13 12345 typ host\r\n';
const answerSdp = 'v=0\r\na=candidate:2 1 UDP 1 192.0.2.14 12345 typ host\r\n';

test('a local-only bridge introduces two trusted peers on one direct hop with opaque, replay-safe offers', {
  skip: !workspaceRendezvousCryptoAvailable(),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-workspace-rendezvous-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const publicFetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected public request'); });
  const roots = ['a', 'b', 'c'].map(name => join(root, name));
  const workspaceId = newSignalId();
  const members = await Promise.all(roots.map(dataDir => localWorkspaceMember(dataDir, workspaceId)));
  let roster: WorkspaceSnapshot = {
    workspaceId, generation: 1, revision: 0, head: newSignalId(), policy: 'strict', writerId: members[0].id,
    leaseUntil: Date.now() + 60_000, members, revoked: [],
  };
  const links = [[1], [0, 2], [1]];
  const seen: Introduction[] = [];
  let accepts = 0;
  const nodes = members.map((member, index) => new WorkspaceRendezvous({
    dataDir: roots[index], snapshot: () => roster, memberId: member.id, signingKey: loadPeerPqIdentity(roots[index])!.key,
    localOnly: true, brokerOrigin: 'https://broker.example', presence: true,
    linked: () => links[index].map(peer => members[peer].id),
    accept: async (source, offer) => {
      assert.equal(index, 2);
      assert.equal(source, members[0].id);
      assert.equal(offer.sdp, offerSdp);
      accepts++;
      return { sdp: answerSdp };
    },
    introduce: async (destination, message) => {
      seen.push(message);
      return nodes[members.findIndex(peer => peer.id === destination)].receiveIntroduction(member.id, message);
    },
  }));
  t.after(() => nodes.forEach(node => node.close()));
  for (const node of nodes) {
    assert.equal(node.publicIceAllowed, false);
    node.start();
  }
  const offer = { pairId: randomUUID(), sdp: offerSdp };
  assert.deepEqual(await nodes[0].exchange(members[2].id, offer, 'introduction'), { sdp: answerSdp });
  assert.deepEqual(seen.map(message => message.type), ['introduce', 'deliver']);
  assert.ok(!JSON.stringify(seen).includes('192.0.2.13'));
  assert.equal(await nodes[1].receiveIntroduction(members[0].id, seen[0]), null);
  assert.equal(accepts, 1);
  roster = { ...roster, members: members.slice(1), revoked: [members[0].id] };
  assert.equal(await nodes[2].receiveIntroduction(members[1].id, seen[1]), null);
  await assert.rejects(nodes[0].exchange(members[2].id, offer, 'introduction'), /unavailable/);
  assert.equal(publicFetch.mock.callCount(), 0);
});

test('remote presence stays quiet while all enrolled bridges have direct links and resumes after a link drops', {
  skip: !workspaceRendezvousCryptoAvailable(),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-workspace-presence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceId = newSignalId();
  const dataDir = join(root, 'receiving');
  const [receiving, writer] = await Promise.all([localWorkspaceMember(dataDir, workspaceId),
    localWorkspaceMember(join(root, 'writer'), workspaceId)]);
  const roster: WorkspaceSnapshot = {
    workspaceId, generation: 1, revision: 1, head: newSignalId(), policy: 'strict', writerId: writer.id,
    leaseUntil: Date.now() + 60_000, members: [receiving, writer], revoked: [], rendezvousNamespace: newSignalId(),
  };
  const healthy = Promise.withResolvers<void>();
  const observedPoll = Promise.withResolvers<void>();
  const deadline = setTimeout(() => {
    const error = new Error('Presence loop did not observe both link states');
    healthy.reject(error);
    observedPoll.reject(error);
  }, 15_000);
  t.after(() => clearTimeout(deadline));
  // Both deferred promises may be rejected by the deadline while the test waits for the earlier one.
  void observedPoll.promise.catch(() => undefined);
  const operations: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const { type, kind } = JSON.parse(String(init.body));
    operations.push(type);
    if (type === 'credential') return Response.json({ token: 'synthetic', expiresAt: Date.now() + 60_000 });
    assert.equal(type, 'poll');
    assert.equal(kind, 'offer');
    observedPoll.resolve();
    return Response.json({ frames: [] });
  });
  let healthyChecks = 0;
  let linked = true;
  const rendezvous = new WorkspaceRendezvous({
    dataDir, snapshot: () => roster, memberId: receiving.id, signingKey: loadPeerPqIdentity(dataDir)!.key,
    localOnly: false, brokerOrigin: 'https://broker.example', presence: true,
    linked: () => {
      if (linked && ++healthyChecks === 2) healthy.resolve();
      return linked ? [writer.id] : [];
    },
    accept: async () => { throw new Error('Unexpected offer'); },
    introduce: async () => { throw new Error('Unexpected introduction'); },
  });
  t.after(() => rendezvous.close());
  rendezvous.start();
  await healthy.promise;
  assert.deepEqual(operations, []);
  linked = false;
  await observedPoll.promise;
  assert.deepEqual(operations, ['credential', 'poll']);
});

test('a writer grant refresh rejects during broker backoff so its caller can retry the same lease', {
  skip: !workspaceRendezvousCryptoAvailable(),
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ftown-workspace-grant-retry-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const root = createSigningKey();
  const workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const writer = await localWorkspaceMember(dataDir, workspaceId);
  installWriter(dataDir, root, writer, 'strict');
  const requests = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'unavailable' }, { status: 503 }));
  const rendezvous = new WorkspaceRendezvous({
    dataDir, snapshot: () => readWorkspace(dataDir)!, memberId: writer.id, signingKey: loadPeerPqIdentity(dataDir)!.key,
    localOnly: false, brokerOrigin: 'https://broker.example', linked: () => [],
    accept: async () => { throw new Error('Unexpected offer'); },
    introduce: async () => { throw new Error('Unexpected introduction'); },
  });
  t.after(() => rendezvous.close());
  await assert.rejects(rendezvous.refreshGrants(), { status: 503 });
  await assert.rejects(rendezvous.refreshGrants(), { status: 503 });
  assert.equal(requests.mock.callCount(), 1);
});
