import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test, { beforeEach } from 'node:test';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { localWorkspaceMember } from './device.js';
import { append, createSigningKey, digest, transaction, installWriter, readWorkspace, type WorkspaceSnapshot } from './authority.js';
import { sealRendezvousDescription, workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { BROKER_MAX_GRANT_TTL_MS, newSignalId, parseBrokerRequest, rendezvousAddress, type SignalFrame } from './rendezvous-wire.js';
import { resetBrokerGates } from './pq/broker-gate.js';
import { WorkspaceRendezvous, type Introduction } from './rendezvous.js';
import { waitUntil } from '../wait-until.test.js';

const offerSdp = 'v=0\r\na=candidate:1 1 UDP 1 192.0.2.13 12345 typ host\r\n';
const answerSdp = 'v=0\r\na=candidate:2 1 UDP 1 192.0.2.14 12345 typ host\r\n';

beforeEach(resetBrokerGates);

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
    accept: async (source, offer, publicIce) => {
      assert.equal(publicIce, false);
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

test('a brokerless non-local bridge introduces peers with public ICE', {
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
    localOnly: false, brokerOrigin: undefined, presence: true,
    linked: () => links[index].map(peer => members[peer].id),
    accept: async (source, offer, publicIce) => {
      assert.equal(publicIce, true);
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
    assert.equal(node.publicIceAllowed, true);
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
  const operations: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const { type, kind } = JSON.parse(String(init.body));
    operations.push(type);
    if (type === 'credential') return Response.json({ token: 'synthetic', expiresAt: Date.now() + 60_000 });
    if (type === 'relay') return Response.json({ error: 'unavailable' }, { status: 503 });
    assert.equal(type, 'poll');
    assert.equal(kind, 'offer');
    return Response.json({ frames: [] });
  });
  let healthyChecks = 0;
  let linked = true;
  const rendezvous = new WorkspaceRendezvous({
    dataDir, snapshot: () => roster, memberId: receiving.id, signingKey: loadPeerPqIdentity(dataDir)!.key,
    localOnly: false, brokerOrigin: 'https://broker.example', presence: true,
    linked: () => {
      if (linked) healthyChecks++;
      return linked ? [writer.id] : [];
    },
    accept: async () => { throw new Error('Unexpected offer'); },
    introduce: async () => { throw new Error('Unexpected introduction'); },
  });
  t.after(() => rendezvous.close());
  rendezvous.start();
  await waitUntil(() => healthyChecks >= 2);
  assert.deepEqual(operations, []);
  linked = false;
  await waitUntil(() => operations.includes('poll'));
  // Without a relay channel to the unlinked peer the bridge watches its broker mailbox.
  assert.deepEqual(operations, ['relay', 'credential', 'poll']);
});

test('the broker admits a fresh day-long lease when the writer clock is ahead by up to five minutes', () => {
  const now = Date.now();
  const authority = newSignalId(), peer = newSignalId(), digest = newSignalId();
  const request = (expiresAt: number) => ({ type: 'grant', authority, peer, revision: 1, grant: { digest, expiresAt } });
  const latest = now + BROKER_MAX_GRANT_TTL_MS + 5 * 60_000;
  assert.deepEqual(parseBrokerRequest(request(latest), now), request(latest));
  assert.equal(parseBrokerRequest(request(latest + 1), now), null);
  assert.equal(parseBrokerRequest(request(now), now), null);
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

test('the writer publishes grants for post-quantum browser devices as well as bridges', {
  skip: !workspaceRendezvousCryptoAvailable(),
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ftown-workspace-browser-grant-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const root = createSigningKey();
  const workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const writer = await localWorkspaceMember(dataDir, workspaceId);
  installWriter(dataDir, root, writer, 'strict');
  const browser = { id: newSignalId(), role: 'pq-browser', rendezvousGrantDigest: newSignalId() };
  const unapproved = { id: newSignalId(), role: 'browser' };
  const snapshot = () => {
    const state = readWorkspace(dataDir)!;
    return { ...state, members: [...state.members, browser, unapproved] } as WorkspaceSnapshot;
  };
  const grants = new Map<string, unknown>();
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const request = parseBrokerRequest(JSON.parse(String(init.body)));
    assert.equal(request?.type, 'grant');
    if (request?.type === 'grant') grants.set(request.peer, request.grant);
    return Response.json({ accepted: true });
  });
  const rendezvous = new WorkspaceRendezvous({
    dataDir, snapshot, memberId: writer.id, signingKey: loadPeerPqIdentity(dataDir)!.key,
    localOnly: false, brokerOrigin: 'https://broker.example', linked: () => [],
    accept: async () => { throw new Error('Unexpected offer'); },
    introduce: async () => { throw new Error('Unexpected introduction'); },
  });
  t.after(() => rendezvous.close());
  await rendezvous.refreshGrants();
  const leaseUntil = readWorkspace(dataDir)!.leaseUntil;
  assert.deepEqual(grants.get(rendezvousAddress(workspaceId, browser.id)), { digest: browser.rendezvousGrantDigest, expiresAt: leaseUntil });
  assert.ok(grants.has(rendezvousAddress(workspaceId, writer.id)));
  assert.equal(grants.has(rendezvousAddress(workspaceId, unapproved.id)), false);
  assert.equal(grants.size, 2);
});

test('a stale hosted grant keeps only that peer pending while subsequent revocations are delivered', {
  skip: !workspaceRendezvousCryptoAvailable(),
}, async t => {
  const base = await mkdtemp(join(tmpdir(),'ftown-grants-conflict-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const dir = join(base,'writer');
  const root = createSigningKey();
  const workspace = digest(Buffer.from(root.publicKey,'base64url'));
  const [writer,first,second] = await Promise.all([dir,join(base,'peer1'),join(base,'peer2')]
    .map(path=>localWorkspaceMember(path,workspace)));
  let state = installWriter(dir,root,writer,'strict');
  for (const member of [first,second]) state = transaction(dir, db => append(db,{type:'add',member},state.head));
  let clock = Date.now();
  t.mock.method(Date,'now',()=>clock);
  const calls: string[] = [];
  let answering = true;
  const addresses = [first,second,writer].map(member=>rendezvousAddress(workspace,member.id));
  t.mock.method(globalThis,'fetch',async (_url: URL, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    assert.equal(request.revision,state.leaseOrder);
    assert.equal(request.type,'grant');
    if (!answering) return Response.json({accepted:true});
    calls.push(request.peer);
    if (request.peer !== addresses[2]) assert.equal(request.grant,null);
    if(calls.length === 1) return Response.json({error:'stale_grant'},{status:409});
    if(calls.length === 4) return Response.json({accepted:false});
    return Response.json({accepted:true});
  });
  const rendezvous = new WorkspaceRendezvous({dataDir:dir,snapshot:()=>readWorkspace(dir)!,memberId:writer.id,
    signingKey:loadPeerPqIdentity(dir)!.key,localOnly:false,brokerOrigin:'https://broker.example',linked:()=>[],
    accept:async()=>{throw new Error('Unexpected offer');}, introduce:async()=>{throw new Error('Unexpected introduction');}});
  t.after(()=>rendezvous.close());
  // The removals happen while the bridge runs, so they go out at once and in order.
  answering = false;
  await rendezvous.refreshGrants();
  for (const member of [first,second]) state = transaction(dir, db => append(db,{type:'revoke',id:member.id},state.head));
  answering = true;
  await assert.rejects(rendezvous.refreshGrants(),{status:409});
  assert.deepEqual(calls,addresses);
  clock += 5001;
  await assert.rejects(rendezvous.refreshGrants(),{status:502});
  clock += 5001;
  await rendezvous.refreshGrants();
  await rendezvous.refreshGrants();
  assert.deepEqual(calls,[...addresses,addresses[0],addresses[0]]);
});

test('overlapping broker exchanges receive replies published before the second send acknowledgement', {
  skip: !workspaceRendezvousCryptoAvailable(), timeout: 8000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-offer-publication-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceId = newSignalId();
  const senderDir = join(root, 'sender'), peerDir = join(root, 'peer');
  const [sender, peer] = await Promise.all([senderDir, peerDir].map(dir => localWorkspaceMember(dir, workspaceId)));
  const roster: WorkspaceSnapshot = {
    workspaceId, generation: 1, revision: 0, head: newSignalId(), policy: 'strict', writerId: peer.id,
    leaseUntil: Date.now() + 60_000, members: [sender, peer], revoked: [], rendezvousNamespace: newSignalId(),
  };
  const pollWaiting = Promise.withResolvers<void>();
  const secondOfferPublished = Promise.withResolvers<void>();
  const confirmSecondSend = Promise.withResolvers<void>();
  const publishingOnClose = Promise.withResolvers<void>();
  const pairs = [randomUUID(), randomUUID()];
  const answers: SignalFrame[] = [];
  let publications = 0;
  let secondDialCompleted = false;
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (request.type === 'credential') return Response.json({ token: 'synthetic', expiresAt: Date.now() + 60_000 });
    if (request.type === 'poll') {
      if (request.received.length) {
        // A consumed answer is delivered only once. Stop cleanly if another poll needs it.
        if (!secondDialCompleted) exchange.close();
        return Response.json({ frames: [] });
      }
      pollWaiting.resolve();
      await secondOfferPublished.promise;
      return Response.json({ frames: [...answers].reverse() });
    }
    assert.equal(request.type, 'signal');
    const offer: SignalFrame = request.frame;
    const index = publications++;
    if (index === 2) return Response.json({ error: 'unavailable' }, { status: 503 });
    if (index === 3) {
      publishingOnClose.resolve();
      return await new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new Error('Publication aborted')), { once: true });
      });
    }
    answers.push(sealRendezvousDescription(workspaceId, {
      type: 'answer', from: offer.to, to: offer.from, id: offer.id, expiresAt: offer.expiresAt,
    }, { pairId: pairs[index], sdp: answerSdp }, loadPeerPqIdentity(peerDir)!.key, sender.rendezvousEncryptionKey!));
    if (index === 1) {
      secondOfferPublished.resolve();
      await confirmSecondSend.promise;
    }
    return Response.json({ accepted: true });
  });
  const exchange = new WorkspaceRendezvous({
    dataDir: senderDir, snapshot: () => roster, memberId: sender.id, signingKey: loadPeerPqIdentity(senderDir)!.key,
    localOnly: false, brokerOrigin: 'https://broker.example', linked: () => [],
    accept: async () => { throw new Error('Unexpected offer'); },
    introduce: async () => { throw new Error('Unexpected introduction'); },
  });
  t.after(() => exchange.close());
  const deadline = setTimeout(() => exchange.close(), 6000);
  t.after(() => clearTimeout(deadline));
  const dial = (pairId: string) => exchange.exchange(peer.id, { pairId, sdp: offerSdp }, 'broker');
  const first = dial(pairs[0]);
  await pollWaiting.promise;
  const second = dial(pairs[1]);
  try {
    // Resolving the first dial proves this poll already processed both signed answers.
    assert.deepEqual(await first, { sdp: answerSdp });
  } finally { confirmSecondSend.resolve(); }
  assert.deepEqual(await second, { sdp: answerSdp });
  secondDialCompleted = true;
  await assert.rejects(dial(randomUUID()), { status: 503 });
  await assert.rejects(dial(randomUUID()), { name: 'BrokerCooldownError' });
  resetBrokerGates();
  const stopped = assert.rejects(dial(randomUUID()), /No direct path|stopped|aborted/);
  await publishingOnClose.promise;
  exchange.close();
  await stopped;
});

test('public ICE policy is independent of broker availability', () => {
  const options = { localOnly: false } as ConstructorParameters<typeof WorkspaceRendezvous>[0];
  const node = new WorkspaceRendezvous(options);
  assert.equal(node.publicIceAllowed, true);
  node.close();
});

test('a relayed signal that cannot be handled is logged and ends nothing', { skip: !workspaceRendezvousCryptoAvailable() }, async t => {
  let receive: (frame: SignalFrame, peer: string) => void = () => {};
  const rendezvous = new WorkspaceRendezvous({ dataDir: tmpdir(), snapshot: () => { throw new Error('unused'); }, memberId: 'self', signingKey: '',
    brokerOrigin: 'https://broker.example', localOnly: false, linked: () => [], accept: async () => { throw new Error('unused'); },
    introduce: async () => { throw new Error('unused'); },
    signalRelay(onFrame) { receive = onFrame; return { ready: () => false, whenReady: async () => false, publish: async () => {}, update() {}, close() {} }; } });
  t.after(() => rendezvous.close());
  const fault = new Error('a fault of the handler');
  t.mock.method(rendezvous as unknown as { relayed(): Promise<void> }, 'relayed', async () => { throw fault; });
  const logged = t.mock.method(console, 'error', () => {});
  receive({ type: 'offer', from: newSignalId(), to: newSignalId(), id: newSignalId(), expiresAt: Date.now() + 1_000, sealed: '' }, 'peer');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(logged.mock.calls[0].arguments.at(-1), fault);
});
