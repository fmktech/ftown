import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { beforeEach, type TestContext } from 'node:test';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { waitUntil } from '../wait-until.test.js';
import {
  append, createSigningKey, digest, exportWorkspaceState, importWorkspaceState, installWriter, readWorkspace, revokeWorkspaceMember, transaction,
} from './authority.js';
import type { SignalTopic } from './bridge-signal-relay.js';
import { loadWorkspaceRendezvousKey, localWorkspaceMember } from './device.js';
import { resetBrokerGates } from './pq/broker-gate.js';
import { WorkspaceRendezvous } from './rendezvous.js';
import { openMembershipMessage, openRendezvousDescription, sealMembershipMessage, workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { MAX_SIGNAL_CIPHERTEXT_BYTES, newSignalId, parseSignal, rendezvousAddress, type SignalFrame } from './rendezvous-wire.js';

const DAY = 24 * 60 * 60_000;
const supported = { skip: !workspaceRendezvousCryptoAvailable(), timeout: 60_000 };
beforeEach(resetBrokerGates);

interface Sent { frame: SignalFrame; topic: SignalTopic }

/** A writer (0) and replicas with real signed state, on one in-memory relay. The writer alone has a current lease after `away`. */
async function workspace(t: TestContext, count: number) {
  const root = await mkdtemp(join(tmpdir(), 'ftown-renewal-'));
  const nodes: WorkspaceRendezvous[] = [];
  t.after(async () => { nodes.forEach(node => node.close()); await rm(root, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accepted: true }));
  const log = t.mock.method(console, 'log', () => {});
  const recovery = createSigningKey();
  const workspaceId = digest(Buffer.from(recovery.publicKey, 'base64url'));
  const dirs = Array.from({ length: count }, (_, i) => join(root, String(i)));
  const members = await Promise.all(dirs.map(dir => localWorkspaceMember(dir, workspaceId)));
  installWriter(dirs[0], recovery, members[0], 'strict');
  const add = (member: typeof members[0]) => {
    const { head } = readWorkspace(dirs[0])!;
    transaction(dirs[0], db => append(db, { type: 'add', member }, head));
  };
  for (const member of members.slice(1)) add(member);
  for (const dir of dirs.slice(1)) importWorkspaceState(dir, exportWorkspaceState(dirs[0]), workspaceId);

  const removed = () => new Set(readWorkspace(dirs[0])!.revoked.map(id => rendezvousAddress(workspaceId, id)));
  const sent: Sent[] = [];
  const online = new Map<string, (frame: SignalFrame, peer: string, topic?: SignalTopic) => void>();
  const accepted: string[] = [];
  /** Changes or drops what the relay delivers. */
  const wire = { deliver: (message: Sent): Sent[] => [message] };
  /** Resolves once the bridge listens on the relay, as one that has been running for a while does. */
  const start = async (index: number) => {
    const self = rendezvousAddress(workspaceId, members[index].id);
    const node = new WorkspaceRendezvous({
      dataDir: dirs[index], snapshot: () => readWorkspace(dirs[index])!, memberId: members[index].id, signingKey: loadPeerPqIdentity(dirs[index])!.key,
      localOnly: false, brokerOrigin: 'https://broker.example', presence: true, linked: () => [],
      accept: async id => { accepted.push(id); throw new Error('no connection in this test'); },
      introduce: async () => { throw new Error('no introducer'); },
      signalRelay(onFrame) {
        let subscribed = new Set<string>();
        return {
          ready: peer => subscribed.has(peer),
          whenReady: async peer => subscribed.has(peer),
          async publish(_peer, frame, topic = 'rendezvous-signal') {
            assert.ok(parseSignal(frame), 'the relay carries only well-formed frames');
            sent.push({ frame, topic });
            for (const message of wire.deliver({ frame, topic })) online.get(message.frame.to)?.(message.frame, message.frame.from, message.topic);
          },
          update(identity, peers) {
            // As the hosted relay does: one address without a grant refuses them all.
            const refused = peers.some(peer => removed().has(peer));
            subscribed = new Set(identity && !refused ? peers : []);
            if (identity) online.set(self, onFrame); else online.delete(self);
          },
          close() { online.delete(self); },
        };
      },
    });
    nodes.push(node);
    node.start();
    await waitUntil(() => online.has(self));
    return node;
  };
  const away = () => {
    t.mock.timers.setTime(Date.now() + DAY + 60_000);
    exportWorkspaceState(dirs[0]);
    assert.ok(readWorkspace(dirs[0])!.leaseUntil > Date.now());
    for (const dir of dirs.slice(1)) assert.ok(readWorkspace(dir)!.leaseUntil <= Date.now());
  };
  const valid = (index: number) => readWorkspace(dirs[index])!.leaseUntil > Date.now();
  const questions = () => sent.filter(({ frame }) => frame.type === 'offer').length;
  const printed = () => log.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  return { dirs, members, workspaceId, start, away, valid, sent, wire, accepted, add, questions, printed, root };
}

test('a bridge that was off until its lease ended gets the current list over the relay, in encrypted parts', supported, async t => {
  const w = await workspace(t, 3);
  w.away();
  // The list also changed in the meantime.
  w.add(await localWorkspaceMember(join(w.root, 'new'), w.workspaceId));
  await w.start(0);
  const node = await w.start(1);
  await waitUntil(() => w.valid(1));
  assert.equal(readWorkspace(w.dirs[1])!.head, readWorkspace(w.dirs[0])!.head);
  assert.equal(node.available(w.members[0].id, 'broker'), true);
  const parts = w.sent.filter(({ frame }) => frame.type === 'answer');
  assert.ok(parts.length > 1);
  for (const { frame, topic } of w.sent) {
    assert.equal(topic, 'workspace-membership');
    const bytes = Buffer.from(frame.sealed, 'base64url');
    assert.ok(bytes.length <= MAX_SIGNAL_CIPHERTEXT_BYTES);
    assert.ok(!bytes.includes(w.members[0].id));
  }
  assert.deepEqual(w.accepted, []);
  assert.match(w.printed(), /Workspace access ended at .* Asking your other computers/);
  assert.match(w.printed(), /Workspace access renewed by /);
});

test('another bridge renews the access when the writer does not answer', supported, async t => {
  const w = await workspace(t, 3);
  w.away();
  importWorkspaceState(w.dirs[2], exportWorkspaceState(w.dirs[0]), w.workspaceId);
  await w.start(2);
  await w.start(1);
  await waitUntil(() => w.valid(1));
});

test('a bridge whose old list still names a removed one gets the new list', supported, async t => {
  const w = await workspace(t, 4);
  w.away();
  revokeWorkspaceMember(w.dirs[0], w.members[2].id, readWorkspace(w.dirs[0])!.head);
  // The writer is off as well, so the bridges after it in the old list are asked: first the removed one.
  importWorkspaceState(w.dirs[3], exportWorkspaceState(w.dirs[0]), w.workspaceId);
  await w.start(3);
  await w.start(1);
  await waitUntil(() => w.valid(1));
  assert.deepEqual(readWorkspace(w.dirs[1])!.revoked, [w.members[2].id]);
});

test('a removed bridge gets no answer', supported, async t => {
  const w = await workspace(t, 3);
  w.away();
  revokeWorkspaceMember(w.dirs[0], w.members[1].id, readWorkspace(w.dirs[0])!.head);
  await w.start(0);
  await w.start(1);
  await waitUntil(() => w.questions() > 0);
  // A computer that is still a member is answered later, so the earlier questions have been handled by then.
  await w.start(2);
  await waitUntil(() => w.valid(2));
  const removed = rendezvousAddress(w.workspaceId, w.members[1].id);
  assert.ok(w.sent.every(({ frame }) => frame.type !== 'answer' || frame.to !== removed));
  assert.equal(w.valid(1), false);
});

test('a bridge with an expired lease does not answer, and accepts no connection', supported, async t => {
  const w = await workspace(t, 3);
  w.away();
  await w.start(2);
  const node = await w.start(1);
  // Both ask the writer first, which is off, and then each other.
  const writer = rendezvousAddress(w.workspaceId, w.members[0].id);
  await waitUntil(() => w.sent.filter(({ frame }) => frame.to !== writer).length >= 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(w.sent.every(({ frame }) => frame.type === 'offer'));
  // The question cannot be replayed as a connection offer either, and the bridge itself cannot dial.
  assert.equal(node.available(w.members[0].id, 'broker'), false);
  await assert.rejects(node.exchange(w.members[0].id, { pairId: randomUUID(), sdp: 'v=0\r\n' }, 'broker'), /unavailable/);
  assert.deepEqual(w.accepted, []);
  assert.equal(w.valid(1) || w.valid(2), false);
});

test('a repeated question is answered once, and a changed answer is not used', supported, async t => {
  const w = await workspace(t, 2);
  w.away();
  let spoiled = 0;
  w.wire.deliver = message => {
    if (message.frame.type === 'offer') return [message, message];
    if (spoiled) return [message];
    spoiled++;
    // The relay cannot pass an answer off as one to another question, nor change it: the good one still counts.
    const bytes = Buffer.from(message.frame.sealed, 'base64url');
    bytes[bytes.length - 1] ^= 1;
    return [{ ...message, frame: { ...message.frame, sealed: bytes.toString('base64url') } },
      { ...message, frame: { ...message.frame, id: newSignalId() } }, message];
  };
  await w.start(0);
  await w.start(1);
  await waitUntil(() => w.valid(1));
  const answers = w.sent.filter(({ frame }) => frame.type === 'answer').map(({ frame }) => frame.id);
  assert.equal(new Set(answers).size, answers.length);
  assert.equal(answers.length, w.questions());
});

test('a membership message never opens as a connection offer, or for another sender or workspace', supported, async t => {
  const w = await workspace(t, 2);
  const [from, to] = w.members;
  const content = { text: 'long enough for the smallest frame the relay accepts' };
  const frame = sealMembershipMessage(w.workspaceId, {
    type: 'offer', from: rendezvousAddress(w.workspaceId, from.id), to: rendezvousAddress(w.workspaceId, to.id), id: newSignalId(), expiresAt: Date.now() + 10_000,
  }, content, loadPeerPqIdentity(w.dirs[0])!.key, to.rendezvousEncryptionKey!);
  const key = loadWorkspaceRendezvousKey(w.dirs[1])!.privateKey;
  assert.deepEqual(openMembershipMessage(w.workspaceId, frame, key, from.publicKey), content);
  assert.equal(openRendezvousDescription(w.workspaceId, frame, key, from.publicKey), null);
  assert.equal(openMembershipMessage(w.workspaceId, frame, key, to.publicKey), null);
  assert.equal(openMembershipMessage(newSignalId(), frame, key, from.publicKey), null);
});
