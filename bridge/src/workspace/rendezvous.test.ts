import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { localWorkspaceMember } from './device.js';
import type { WorkspaceSnapshot } from './authority.js';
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
