import { UpdateEffects } from './update-effects.js';
import { UpdateAdmission } from './update-admission.js';
import { createPeerPqIdentity } from './peer-pq-identity.js';
import { startPeerLan } from './peer-lan.js';
import { trustPeer } from './peer-pq-trust.js';
import { loadPeerTlsPolicy } from './peer-tls-policy.js';
import { ProjectStorageMoves } from './project-storage-move.js';
import { ProjectBoardStore } from './project-board-store.js';
import { TicketNotificationInbox, deliverTicketNotifications } from './ticket-notifications.js';
import { TICKET_NOTIFICATION_INBOX, TICKET_NOTIFICATION_WIRE } from './ticket-notification-protocol.js';
import { startPeerProjectDirectory, startPeerSessionCache } from './peer-session-cache.js';
import { PROJECT_DIRECTORY } from './project-directory-protocol.js';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { cleanup, PeerConnection } from 'node-datachannel';
import { FolderTransfers } from './folder-transfer.js';
import { LocalApiServer } from './local-api-server.js';
import { createSkillService } from './skill-inventory.js';
import { INSTRUCTIONS_LOCAL, INSTRUCTIONS_SYNC, INSTRUCTIONS_WIRE } from './instructions-protocol.js';
import { TRANSFER_LOCAL, TRANSFER_WIRE, TRANSFER_REQUEST_TTL_MS } from './folder-transfer-protocol.js';
import { PORT_FORWARD_LOCAL, PORT_FORWARD_WIRE } from './port-forward-protocol.js';
import { generateEndpoint, open, seal } from './security/crypto.js';
import { createCommandHandler } from './command-rpc.js';
import { escalateOrphanedParentItems } from './coordination/attention-routing.js';
import { AttentionStore } from './attention-store.js';
import type { Command, CommandResponse, Session } from './types.js';
import type { SessionController } from './session-controller.js';
import { PEER_BROWSER_PACKET, PEER_FORWARD_PATH, PEER_RENDEZVOUS_PATH, peerRouteChannel } from './protocol/peer-routing.js';
import { generateAuthKey } from './security/ledger/proof.js';
import type { ApplicationJson, EndpointIdentity, SecureEnvelope, VerifiedApplication } from './security/protocol.js';
import { BridgeSecurityService } from './security/bridge/security.js';
import { executeSecurePacket } from './security/bridge/execute.js';
import { BridgeSecurityError } from './security/bridge/errors.js';
import { PeerControl, PeerTargetError, type PeerDirect, type PeerTransport } from './peer-control.js';
import type { Introduction } from './workspace/rendezvous.js';
import { PeerOutbox } from './peer-outbox.js';
import { MailStore } from './mail-store.js';
import { parseMailInput } from './mail-delivery.js';
import { SessionStore } from './session-store.js';
import type { ProcessRunner } from './process-runner.js';
import type { CentrifugoClient } from './centrifugo-client.js';
import { applyAnswer, withoutAddresses } from './library-fault.test.js';
import { append, bridge, NOW, T0, world, type Chain, type World } from './peer-fixtures.test.js';
import { PeerLinkError, PeerLinks, peerLinkChannel, type ExchangeWait, type LinkDataChannel, type LinkPeerConnection, type PeerDialResult } from './peer-link.js';

const CHANNEL = (w: World) => `commands:rpc#${w.root.accountId}`;

/** An in-memory relay: a packet published for `target` is executed there exactly like CentrifugoClient's commands subscription does. */
function relay(w: World, target: BridgeSecurityService, dispatch: (message: VerifiedApplication) => Promise<ApplicationJson>): PeerTransport & { sent: number; online: boolean } {
  const transport = {
    sent: 0,
    online: true,
    peerChannel: () => CHANNEL(w),
    async peerExchange(packet: SecureEnvelope, peerEndpointId: string): Promise<SecureEnvelope> {
      transport.sent++;
      if (!transport.online || packet.recipientId !== target.endpoint.id || peerEndpointId !== target.endpoint.id) throw new BridgeSecurityError('bridge_offline');
      return executeSecurePacket(target, packet, { transport: 'cloud', channel: CHANNEL(w), bridgeId: target.bridgeId, pairId: null }, dispatch);
    },
  };
  return transport;
}

const echo = async (message: VerifiedApplication): Promise<ApplicationJson> => {
  const route = message.application.route;
  if (route.kind !== 'http') return { type: 'command_response', response: { requestId: 'x', success: true } };
  return { status: 200, body: { method: route.method, path: route.path, sender: message.principal.endpoint.kind,
    permissions: [...message.principal.permissions], body: (message.application.data as { body?: ApplicationJson }).body ?? null } };
};

test('a bridge lists the other bridges of its account, never itself', async t => {
  const w = await world();
  const studio = await bridge(t, w, w.studio, w.both);
  assert.deepEqual(studio.peerBridges().map(peer => peer.bridgeId), ['desk-0001']);
  const peers = new PeerControl(studio, relay(w, studio, echo));
  assert.deepEqual((await peers.list()).map(peer => [peer.bridgeId, peer.label]), [['desk-0001', 'Desk']]);
});

test('a peer bridge drives another bridge over a direct link as a read + control principal', async t => {
  const { peers } = await linked(t, await world());
  const listed = await peers.http('Desk', 'GET', '/api/sessions');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body, { method: 'GET', path: '/api/sessions', sender: 'bridge', permissions: ['read', 'control'], body: null });

  const created = await peers.http('desk-0001', 'POST', '/api/sessions', { shellType: 'claude', prompt: 'hi' });
  assert.deepEqual((created.body as { body: ApplicationJson }).body, { shellType: 'claude', prompt: 'hi' });

  // Resolution by id prefix too.
  assert.equal((await peers.http('desk', 'GET', '/api/archive')).status, 200);
});

test('a peer restart (new receiver epoch) is retried once with a fresh handshake', async t => {
  const w = await world();
  const studio = await bridge(t, w, w.studio, w.both);
  const first = await bridge(t, w, w.desk, w.both);
  let target = first;
  const pairId = randomUUID();
  const channel = peerLinkChannel(target.bridgeId, pairId);
  const peers = new PeerControl(studio, relay(w, first, echo), {
    channel: () => channel, ensure: async () => true,
    exchange: (_id, packet) => executeSecurePacket(target, packet, { transport: 'bridge-link', channel, bridgeId: target.bridgeId, pairId }, echo),
  });
  assert.equal((await peers.http('Desk', 'GET', '/api/sessions')).status, 200);
  target = await bridge(t, w, w.desk, w.both); // same keys, new process: new receiverEpoch
  assert.notEqual(target.receiverEpoch, first.receiverEpoch);
  assert.equal((await peers.http('Desk', 'GET', '/api/sessions')).status, 200);
});

test('admin (security) operations are refused to peer bridges', async t => {
  const w = await world();
  const desk = await bridge(t, w, w.desk, w.both);
  const principal = await desk.policy.principal(w.studio.identity.endpoint.id);
  assert.deepEqual(principal.permissions, ['read', 'control']);
  await assert.rejects(desk.listDevices(principal), (error: unknown) => error instanceof BridgeSecurityError && error.code === 'permission_denied');
});

test('a bridge revoked in the ledger can no longer drive its former peers', async t => {
  const w = await world();
  const { peers } = await linked(t, w, w.deskRevokedStudio);
  await assert.rejects(peers.http('Desk', 'GET', '/api/sessions'), /Desk did not answer/);
  // And the revoked bridge sees no peers of its own once it holds that ledger.
  const revoked = await bridge(t, w, w.studio, w.deskRevokedStudio);
  assert.deepEqual(revoked.peerBridges(), []);
});

test('targets are validated before anything is sent', async t => {
  const w = await world();
  const studio = await bridge(t, w, w.studio, w.both);
  const transport = relay(w, studio, echo);
  const peers = new PeerControl(studio, transport);
  const status = (expected: number) => (error: unknown) => error instanceof PeerTargetError && error.status === expected;
  await assert.rejects(peers.http('nope', 'GET', '/api/sessions'), status(404));
  await assert.rejects(peers.http('studio', 'GET', '/api/sessions'), status(400));
  await assert.rejects(peers.http('Desk', 'GET', '/api/peers'), status(400));
  await assert.rejects(peers.http('Desk', 'GET', 'https://evil.example/api'), status(400));
  await assert.rejects(peers.http('Desk', 'TRACE', '/api/sessions'), status(400));
  assert.equal(transport.sent, 0);
});

test('presence probes remain independent of an unavailable data link', async t => {
  const w = await world();
  const studio = await bridge(t, w, w.studio, w.both);
  const desk = await bridge(t, w, w.desk, w.both);
  const transport = relay(w, desk, echo);
  transport.online = false;
  const peers = new PeerControl(studio, transport);
  await assert.rejects(peers.http('Desk', 'GET', '/api/sessions'), (error: unknown) => error instanceof PeerTargetError && error.status === 503);
  const probes = await Promise.all([peers.list(true), peers.list(true), peers.list(true)]);
  assert.deepEqual(probes.map(result => result[0].online), [false, false, false]);
  assert.equal(transport.sent, 1, 'overlapping callers share one relay probe');
  transport.online = true;
  assert.deepEqual((await peers.list(true)).map(peer => peer.online), [true]);
});

test('background workspace snapshot and presence refreshes use private discovery; an explicit dial can use hosted signaling', async t => {
  const w = await world();
  const studio = await bridge(t, w, w.studio, w.both);
  const transport = relay(w, studio, echo);
  let localDials = 0, hostedOffers = 0;
  const control = new PeerControl(studio, transport, {
    channel: () => null, exchange: async () => { throw new Error('No open route'); },
    ensureLan: async () => { localDials++; return false; },
    ensure: async (_peer, signal) => { await signal({ pairId: randomUUID(), sdp: 'offer' }); return false; },
  });
  control.setWorkspaceRendezvous({
    available: (_id, path) => path === 'broker',
    exchange: async () => { hostedOffers++; return { sdp: 'answer' }; },
  });
  const dir = await mkdtemp(join(tmpdir(), 'ftown-passive-snapshots-'));
  const sessions = await startPeerSessionCache(control, join(dir, 'sessions'));
  const projects = await startPeerProjectDirectory(control, join(dir, 'projects'));
  t.after(async () => { await Promise.all([sessions.stop(), projects.stop()]); await rm(dir, { recursive: true, force: true }); });
  await Promise.all([sessions.refresh(), projects.refresh()]);
  assert.equal((await control.list(true))[0].online, false);
  assert.ok(localDials > 0);
  assert.equal(hostedOffers, 0);
  assert.equal(await control.connectDirect('Desk'), false);
  assert.equal(hostedOffers, 1);

  // Queued mail may signal for its first attempt, like any request a person makes. Its retries never do.
  let now = Date.now();
  const outbox = new PeerOutbox(join(dir, 'outbox'), { peers: control, rosterCurrent: () => true, notify: async () => true, now: () => now });
  const mail = parseMailInput({ body: 'hello' });
  assert.ok(mail.ok);
  assert.equal((await outbox.sendMail('Desk', 'session', mail.mail)).state, 'queued');
  assert.ok(hostedOffers > 1);
  const signaled = hostedOffers, dialed = localDials;
  for (let tick = 0; tick < 120; tick++) { now += 30_000; await outbox.flush(); }
  await outbox.close();
  assert.ok(localDials > dialed, 'retries keep looking for the peer on the LAN');
  assert.equal(hostedOffers, signaled);
  assert.equal(transport.sent, 0);
});

// ---- Direct bridge-to-bridge links ----

/** In-memory WebRTC: an offerer and an answerer are joined once each holds the other's description. */
class FakeChannel implements LinkDataChannel {
  other?: FakeChannel; open = false; sent = 0; drop = false;
  private handlers = { open: [] as (() => void)[], closed: [] as (() => void)[], message: [] as ((msg: string) => void)[] };
  sendMessage(msg: string): boolean {
    if (!this.open) return false;
    this.sent++;
    if (!this.drop) queueMicrotask(() => { if (this.other?.open) for (const cb of this.other.handlers.message) cb(msg); });
    return true;
  }
  isOpen(): boolean { return this.open; }
  close(): void {
    if (!this.open) return;
    this.open = false; for (const cb of this.handlers.closed) cb();
    this.other?.close();
  }
  onOpen(cb: () => void): void { this.handlers.open.push(cb); }
  onClosed(cb: () => void): void { this.handlers.closed.push(cb); }
  onError(): void { /* never errors */ }
  onMessage(cb: (msg: string) => void): void { this.handlers.message.push(cb); }
  becomeOpen(): void { this.open = true; for (const cb of this.handlers.open) cb(); }
}
class FakeConnection implements LinkPeerConnection {
  static byDescription = new Map<string, FakeConnection>();
  static count = 0;
  private readonly id = ++FakeConnection.count;
  private local: { sdp: string; type: string } | null = null;
  private gathering: ((state: string) => void)[] = [];
  private incoming: ((dc: LinkDataChannel) => void)[] = [];
  channel?: FakeChannel;
  private offerer?: FakeConnection;
  private describe(type: string): void {
    this.local = { type, sdp: `${type}:${this.id}` };
    FakeConnection.byDescription.set(this.local.sdp, this);
    queueMicrotask(() => { for (const cb of this.gathering) cb('complete'); });
  }
  createDataChannel(): LinkDataChannel { this.channel = new FakeChannel(); this.describe('offer'); return this.channel; }
  setRemoteDescription(sdp: string, type: string): void {
    const remote = FakeConnection.byDescription.get(sdp);
    if (!remote) throw new Error('Unknown description');
    if (type === 'offer') { this.offerer = remote; this.describe('answer'); return; }
    // The answer reached the offerer: both ends are described, so the channel opens on both.
    const answerer = remote;
    if (answerer.offerer !== this || !this.channel) throw new Error('Mismatched answer');
    answerer.channel = new FakeChannel();
    answerer.channel.other = this.channel; this.channel.other = answerer.channel;
    for (const cb of answerer.incoming) cb(answerer.channel);
    queueMicrotask(() => { answerer.channel!.becomeOpen(); this.channel!.becomeOpen(); });
  }
  localDescription(): { sdp: string; type: string } | null { return this.local; }
  gatheringState(): string { return 'new'; }
  onGatheringStateChange(cb: (state: string) => void): void { this.gathering.push(cb); }
  onLocalCandidate(): void { /* completion is reported instead */ }
  onStateChange(): void { /* driven through the channel in these tests */ }
  onDataChannel(cb: (dc: LinkDataChannel) => void): void { this.incoming.push(cb); }
  close(): void { this.channel?.close(); }
}

test('closing a bridge link settles a pending dial during ICE gathering and during signaling', async t => {
  const w = await world();
  const studio = await bridge(t, w, w.studio, w.both);
  const peer = studio.peerBridges()[0];
  for (const phase of ['gathering', 'signaling']) {
    const links = new PeerLinks({ bridgeId: studio.bridgeId, endpointId: studio.endpoint.id, peers: () => [peer],
      execute: async () => { throw Error('unexpected request'); }, factory: () => new FakeConnection(), log() {} });
    const offered = Promise.withResolvers<void>();
    let offers = 0;
    const dialing = links.ensure(peer, async () => { offers++; offered.resolve(); return new Promise(() => {}); });
    if (phase === 'signaling') await offered.promise;
    links.closeAll();
    assert.equal(await Promise.race([dialing, new Promise(resolve => setImmediate(() => resolve('still waiting')))]), false);
    assert.equal(offers, phase === 'signaling' ? 1 : 0);
  }
});

interface Linked { peers: PeerControl; transport: ReturnType<typeof relay>; studioLinks: PeerLinks; deskLinks: PeerLinks; connections: FakeConnection[];
  studio: BridgeSecurityService; desk: BridgeSecurityService; settle: () => Promise<void> }

/** Studio drives Desk. Desk serves `echo`, plus the link offer endpoint exactly as the local API server does (peer bridges only). */
async function linked(t: TestContext, w: World, deskChain: Chain = w.both, api?: Pick<LocalApiServer, 'dispatchSecure'>, observer?: UpdateEffects): Promise<Linked> {
  const studio = await bridge(t, w, w.studio, w.both);
  const desk = await bridge(t, w, w.desk, deskChain);
  const connections: FakeConnection[] = [];
  const factory = () => { const pc = new FakeConnection(); connections.push(pc); return pc; };
  const serve = async (message: VerifiedApplication): Promise<ApplicationJson> => {
    const route = message.application.route;
    if (route.kind === 'http' && route.path === '/api/peers/link') {
      const peer = desk.peerBridges().find(item => item.endpoint.id === message.principal.endpoint.id);
      if (message.principal.endpoint.kind !== 'bridge' || !peer) return { status: 403, body: { error: 'permission_denied' } };
      const offer = (message.application.data as { body: { pairId: string; sdp: string } }).body;
      return { status: 200, body: await deskLinks.accept(peer, offer.pairId, offer.sdp) };
    }
    return api ? api.dispatchSecure(message) : echo(message);
  };
  const quiet = { log: () => undefined, factory };
  const deskLinks: PeerLinks = new PeerLinks({ ...quiet, bridgeId: desk.bridgeId, endpointId: desk.endpoint.id, peers: () => desk.peerBridges(),
    onRevoked: listener => desk.onRevoked(listener), execute: (packet, route) => executeSecurePacket(desk, packet, route, serve, undefined, observer) });
  const studioLinks = new PeerLinks({ ...quiet, bridgeId: studio.bridgeId, endpointId: studio.endpoint.id, peers: () => studio.peerBridges(),
    execute: (packet, route) => executeSecurePacket(studio, packet, route, echo) });
  t.after(() => { studioLinks.closeAll(); deskLinks.closeAll(); });
  const transport = relay(w, desk, async message => {
    const route = message.application.route;
    assert.ok(route.kind === 'http' && route.method === 'POST' && route.path === '/api/peers/link', 'Only the WebRTC offer may cross the relay');
    return serve(message);
  });
  const peers = new PeerControl(studio, transport, studioLinks);
  // The link is opened beside the first request; wait for that attempt itself to finish.
  const settle = async () => { await peers.linked('Desk').catch(() => false); };
  return { peers, transport, studioLinks, deskLinks, connections, studio, desk, settle };
}

test('offline ticket assignments arrive once after restart and later stages follow the assignee', async t => {
  const w = await world();
  const remote = new LocalApiServer();
  const { peers, desk, studio, transport } = await linked(t, w, w.both, remote);
  remote.setSecurity(desk, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: desk.bridgeId,
    endpoint: desk.endpoint, relayUserId: w.root.accountId }, async () => null);
  const dir = await mkdtemp(join(tmpdir(), 'ftown-ticket-delivery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const localInbox = new TicketNotificationInbox(join(dir, 'local.sqlite'), studio.bridgeId);
  const remotePath = join(dir, 'remote.sqlite');
  remote.setTicketInbox(new TicketNotificationInbox(remotePath, desk.bridgeId));
  const projectId = crypto.randomUUID(), ticketId = crypto.randomUUID();
  const base = { projectId, bridgeId: studio.bridgeId };
  let boards = new ProjectBoardStore(dir, studio.bridgeId);
  boards.mutate({ ...base, action: 'create_project', name: 'Demo' });
  boards.mutate({ ...base, action: 'create_ticket', ticketId, title: 'Inspect', assignee: { kind: 'bridge', bridgeId: desk.bridgeId } });
  transport.online = false;
  await deliverTicketNotifications(boards, localInbox, studio.bridgeId, new PeerControl(studio, transport), projectId);
  boards = new ProjectBoardStore(dir, studio.bridgeId);
  const [{ seq, ...notice }] = boards.pendingNotifications(projectId);
  assert.equal(notice.reason, 'assignment');
  transport.online = true;
  assert.equal(await peers.connectDirect(desk.bridgeId), true);
  // The recipient commits, but the sender restarts before recording that acknowledgement.
  assert.equal((await peers.directHttp(desk.bridgeId, TICKET_NOTIFICATION_WIRE, notice)).status, 200);
  const remoteInbox = new TicketNotificationInbox(remotePath, desk.bridgeId);
  remote.setTicketInbox(remoteInbox);
  // A project move can replay the same in-flight delivery from its new home.
  remoteInbox.receive(desk.bridgeId, notice);
  assert.equal(remoteInbox.list(0, 10).notifications.length, 1);
  boards.mutate({ ...base, action: 'update_ticket', ticketId, stage: 'Review' });
  await deliverTicketNotifications(boards, localInbox, studio.bridgeId, peers, projectId);
  assert.deepEqual(boards.pendingNotifications(projectId), []);
  const cli = await generateEndpoint(w.root.accountId, 'local-cli');
  await desk.policy.provisionLocalEndpoint(cli.endpoint);
  const principal = await desk.policy.principal(cli.endpoint.id);
  const read = async (after: number, limit: number) => {
    const result = await remote.dispatchSecure({ principal,
      application: { route: { kind: 'http', method: 'GET', path: TICKET_NOTIFICATION_INBOX + '?after=' + after + '&limit=' + limit } },
    } as VerifiedApplication) as { status: number; body: ReturnType<TicketNotificationInbox['list']> };
    assert.equal(result.status, 200);
    return result.body;
  };
  const page = await read(0, 1);
  assert.deepEqual(page.notifications.map(n => [n.reason, n.homeBridgeId, n.ticketId]), [['assignment', studio.bridgeId, ticketId]]);
  assert.deepEqual((await read(page.nextCursor, 100)).notifications.map(n => [n.reason, n.stage]), [['stage', 'Review']]);
  boards.mutate({ ...base, action: 'update_ticket', ticketId, assignee: { kind: 'bridge', bridgeId: studio.bridgeId } });
  await deliverTicketNotifications(boards, localInbox, studio.bridgeId, peers, projectId);
  assert.deepEqual(localInbox.list(0, 10).notifications.map(n => [n.reason, n.bridgeId]), [['assignment', studio.bridgeId]]);
});

test('CLI mail to a paired bridge is queued while it is offline, survives a restart and a lost answer, and arrives once', async t => {
  const w = await world();
  const remote = new LocalApiServer(), local = new LocalApiServer();
  const { peers, desk, studio, studioLinks, transport, connections } = await linked(t, w, w.both, remote);
  const dir = await mkdtemp(join(tmpdir(), 'ftown-peer-mail-'));
  const session = (id: string, bridgeId: string): Session => ({ id, name: id, command: 'fake', shellType: 'pi', status: 'running', bridgeId, createdAt: '', updatedAt: '' });
  const inboxes = [];
  for (const [api, security, id] of [[local, studio, 'worker'], [remote, desk, 'parent']] as const) {
    const store = new SessionStore(join(dir, id));
    await store.saveSession(session(id, security.bridgeId));
    const inbox = new MailStore(name => store.sessionDir(name));
    api.setDependencies(store, { isRunning: () => true } as unknown as ProcessRunner, {} as CentrifugoClient, 'user');
    api.setMailStore(inbox);
    api.setSecurity(security, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: security.bridgeId, endpoint: security.endpoint,
      relayUserId: w.root.accountId }, async () => null);
    inboxes.push(inbox);
  }
  const received = async () => (await inboxes[1].listAll('parent', 0)).map(message => [message.id, message.from, message.body]);
  const open = (control: PeerControl) => {
    const outbox = new PeerOutbox(join(dir, 'outbox.sqlite'), { peers: control, rosterCurrent: () => true,
      notify: async (id, notice) => (await local.acceptSessionMail(session(id, studio.bridgeId), { ...notice, from: 'ftown' })).ok });
    local.setPeerOutbox(outbox);
    return outbox;
  };
  local.setPeerControl(peers);
  const cli = await generateEndpoint(w.root.accountId, 'local-cli');
  await studio.policy.provisionLocalEndpoint(cli.endpoint);
  const principal = await studio.policy.principal(cli.endpoint.id);
  const send = async (id: string, body: string) => await local.dispatchSecure({ principal, application: { route: { kind: 'http', method: 'POST', path: '/api/peers/http' },
    data: { body: { bridge: 'Desk', method: 'POST', path: `/api/sessions/${id}/inbox`, body: { body, from: 'worker' } } } } } as unknown as VerifiedApplication) as
    { status: number; body: { id: string; delivery?: string; reason?: string; error?: string } };

  let outbox = open(new PeerControl(studio, transport));
  t.after(async () => { await outbox.close(); remote.stop(); local.stop(); await rm(dir, { recursive: true, force: true }); });
  const queued = await send('parent', 'while offline');
  assert.deepEqual([queued.status, queued.body.delivery, queued.body.reason], [202, 'queued', 'offline']);
  // A question from the bridge itself takes the same path, and its caller learns that the manager has not seen it.
  assert.deepEqual(await local.mailManager(session('parent', desk.bridgeId), { body: 'Budget?', from: 'worker', type: 'escalation', idempotencyKey: 'parent-question:1' }), { ok: true, queued: true });
  await outbox.close();

  outbox = open(peers);
  studioLinks.onOpen(peer => outbox.linkOpened(peer));
  assert.equal(await peers.connectDirect('Desk'), true);
  await outbox.flush();
  assert.deepEqual((await received()).map(row => row.slice(1)), [['worker', 'while offline'], ['worker', 'Budget?']]);
  assert.equal((await received())[0][0], queued.body.id);
  const direct = await send('parent', 'online');
  assert.deepEqual([direct.status, direct.body.delivery], [201, 'delivered']);
  assert.equal((await received()).at(-1)![0], direct.body.id);

  // The peer stores the mail, then the link drops before its answer.
  const owner = connections.at(-1)!.channel!;
  owner.sendMessage = () => { owner.close(); return false; };
  const unconfirmed = await send('parent', 'once');
  assert.deepEqual([unconfirmed.status, unconfirmed.body.reason], [202, 'unconfirmed']);
  assert.equal(await peers.connectDirect('Desk'), true);
  await outbox.flush();
  assert.deepEqual((await received()).slice(3).map(row => [row[0], row[2]]), [[unconfirmed.body.id, 'once']]);

  assert.deepEqual(await send('missing', 'hello'), { status: 404, body: { error: 'Session not found' } });
  assert.equal((await send('parent', ' ')).status, 400);
  assert.deepEqual(await inboxes[0].listAll('worker', 0), []);
});

test('sessions on a paired bridge operate the project home board and read its ticket inbox', async t => {
  const w = await world();
  const remote = new LocalApiServer();
  const { peers, desk, studio } = await linked(t, w, w.both, remote);
  remote.setSecurity(desk, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: desk.bridgeId,
    endpoint: desk.endpoint, relayUserId: w.root.accountId }, async () => null);
  const dir = await mkdtemp(join(tmpdir(), 'ftown-board-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const projectBoards = new ProjectBoardStore(dir, desk.bridgeId);
  const inbox = new TicketNotificationInbox(join(dir, 'inbox.sqlite'), desk.bridgeId);
  remote.setTicketInbox(inbox);
  remote.setBoardCommands({ bridgeId: desk.bridgeId, security: desk, projectBoards, ready: () => true, deliverProject: async () => {} });
  const projectId = crypto.randomUUID(), ticketId = crypto.randomUUID();
  const post = (action: string, body: ApplicationJson) => peers.http(desk.bridgeId, 'POST', '/api/project-board/' + action, body);
  const write = (body: Record<string, ApplicationJson>) => post('mutate_project_board', { projectId, ...body });
  assert.equal((await write({ action: 'create_project', name: 'Workflow' })).status, 200);
  assert.deepEqual((await post('list_projects', {})).body, { homeBridgeId: desk.bridgeId, projects: [{ id: projectId, name: 'Workflow', bridgeId: desk.bridgeId }] });
  assert.equal((await write({ action: 'create_ticket', ticketId, title: 'Review proposal' })).status, 200);
  assert.equal((await write({ action: 'add_ticket_comment', ticketId, text: 'Ready', commentId: crypto.randomUUID() })).status, 200);
  const page = (await post('get_ticket_comments', { projectId, ticketId })).body as { comments: { text: string; author: string }[] };
  assert.equal(page.comments[0].text, 'Ready');
  assert.equal(page.comments[0].author, desk.peerBridges().find(peer => peer.bridgeId === studio.bridgeId)?.label);
  assert.deepEqual((await post('get_project_board', { projectId })).body, JSON.parse(JSON.stringify(projectBoards.read(projectId))));
  assert.equal((await write({ action: 'delete_project', bridgeId: studio.bridgeId })).status, 400);
  assert.deepEqual(await peers.http(desk.bridgeId, 'GET', TICKET_NOTIFICATION_INBOX), { status: 200, body: { notifications: [], nextCursor: 0 } });
});

test('paired bridges transfer a multi-batch board through the authenticated direct storage endpoint', async t => {
  const w = await world();
  const remote = new LocalApiServer();
  const { peers, desk, studio } = await linked(t, w, w.both, remote);
  remote.setSecurity(desk, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: desk.bridgeId,
    endpoint: desk.endpoint, relayUserId: w.root.accountId }, async () => null);
  const dir = await mkdtemp(join(tmpdir(), 'ftown-board-transfer-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const source = new ProjectBoardStore(dir, studio.bridgeId);
  const destDir = join(dir, 'destination');
  const destination = new ProjectBoardStore(destDir, desk.bridgeId);
  remote.setBoardCommands({bridgeId: desk.bridgeId, security: desk, projectBoards: destination,
    storageMoves: new ProjectStorageMoves(destDir, desk.bridgeId, destination, new PeerControl(desk, relay(w, studio, echo))),
    ready: () => true, deliverProject: async () => {}});
  const projectId = crypto.randomUUID();
  const base = {projectId, bridgeId: studio.bridgeId};
  source.mutate({...base, action:'create_project', name:'Release'});
  for (let i = 0; i < 5; i++) {
    source.mutate({...base, action:'create_ticket', title:'Review ' + i, ticketId:crypto.randomUUID(), body:randomBytes(22_000).toString('base64')});
  }
  const before = source.read(projectId);
  const project = await new ProjectStorageMoves(dir, studio.bridgeId, source, peers).move(projectId, 'Desk');
  assert.deepEqual(destination.read(projectId), {...before, project});
  assert.deepEqual(source.list(), []);
});

test('an empty project is discoverable across a direct link and remembered after a disconnected restart', async t => {
  const w = await world();
  const remote = new LocalApiServer();
  const { peers, desk, studioLinks, transport } = await linked(t, w, w.both, remote);
  remote.setSecurity(desk, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: desk.bridgeId,
    endpoint: desk.endpoint, relayUserId: w.root.accountId }, async () => null);
  const project = { id: crypto.randomUUID(), name: 'Codebench', bridgeId: desk.bridgeId };
  remote.setLocalProjects(() => [{ ...project, tickets: ['private'] }]);
  const dir = await mkdtemp(join(tmpdir(), 'ftown-peer-projects-'));
  const path = join(dir, 'cache.json');
  let cache = await startPeerProjectDirectory(peers, path);
  try {
    await cache.refresh();
    assert.deepEqual(await cache.list(), [project]);
    await cache.stop();
    studioLinks.closeAll();
    transport.online = false;
    cache = await startPeerProjectDirectory(peers, path);
    await cache.refresh();
    assert.deepEqual(await cache.list(), [project]);
  } finally {
    await cache.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a local instruction request reads the paired bridge file over the direct link', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ftown-peer-guidance-'));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(join(home, '.ftown'));
  await writeFile(join(home, '.ftown', 'global.md'), 'Peer guidance');
  const w = await world();
  const remote = new LocalApiServer();
  const local = new LocalApiServer();
  const { peers, desk, studio, transport } = await linked(t, w, w.both, remote);
  for (const [api, security] of [[local, studio], [remote, desk]] as const) {
    api.setSecurity(security, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: security.bridgeId,
      endpoint: security.endpoint, relayUserId: w.root.accountId }, async () => null);
  }
  local.setPeerControl(peers);
  const connects = t.mock.method(peers, 'connectDirect').mock;
  const cli = await generateEndpoint(w.root.accountId, 'local-cli');
  await studio.policy.provisionLocalEndpoint(cli.endpoint);
  const principal = await studio.policy.principal(cli.endpoint.id);
  const version = Math.round((await stat(join(home, '.ftown', 'global.md'))).mtimeMs);
  const ask = (action?: 'sync') => local.dispatchSecure({ principal, application: { route: { kind: 'http', method: 'POST', path: INSTRUCTIONS_LOCAL },
    data: { body: { scope: 'global', bridge: 'Desk', ...(action && { action }) } } } } as VerifiedApplication);
  assert.deepEqual(await ask(), { status: 200, body: { text: 'Peer guidance', version } });
  assert.deepEqual(await ask('sync'), { status: 200, body: { text: 'Peer guidance', version } });
  assert.deepEqual(connects.calls.map(call => call.arguments), [['Desk', 'user'], ['Desk', 'user']], 'somebody waits for these');
  const signaled = transport.sent;
  assert.deepEqual(await ask(), { status: 200, body: { text: 'Peer guidance', version } });
  const machineFile = join(home, '.ftown', 'bridge.md');
  await writeFile(machineFile, 'Desk only');
  const newest = { text: 'Edited on Studio', version: version + 1000 };
  assert.deepEqual(await peers.directHttp('Desk', INSTRUCTIONS_SYNC, newest), { status: 200, body: newest });
  assert.deepEqual(await peers.directHttp('Desk', INSTRUCTIONS_SYNC, { text: 'Stale Studio copy', version }),
    { status: 200, body: newest });
  assert.equal(await readFile(join(home, '.ftown', 'global.md'), 'utf8'), newest.text);
  assert.equal(await readFile(machineFile, 'utf8'), 'Desk only');
  assert.equal(transport.sent, signaled);
});

test('cold requests share one direct dial within their own deadline and later requests bypass the relay', async t => {
  const w = await world();
  const { peers, transport, studioLinks, deskLinks, connections, settle } = await linked(t, w);

  assert.equal((await peers.list())[0].direct, false);
  const signaling = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const exchange = transport.peerExchange;
  transport.peerExchange = async (...args) => {
    signaling.resolve();
    await proceed.promise;
    return exchange(...args);
  };
  const first = peers.http('Desk', 'GET', '/api/sessions');
  const concurrent = peers.http('Desk', 'GET', '/api/archive');
  try {
    await signaling.promise;
    await assert.rejects(peers.http('Desk', 'GET', '/api/sessions', undefined, 50),
      (error: unknown) => error instanceof PeerTargetError && error.status === 503 && /request not sent/.test(error.message));
  } finally { proceed.resolve(); }
  assert.deepEqual((await Promise.all([first, concurrent])).map(result => result.status), [200, 200]);
  assert.equal(transport.sent, 2, 'one relay handshake and one offer opened the shared direct link');
  await settle();
  assert.deepEqual(studioLinks.status().map(link => link.bridgeId), ['desk-0001']);
  assert.deepEqual(deskLinks.status().map(link => link.bridgeId), ['studio']);
  assert.equal((await peers.list())[0].direct, true);

  const relayed = transport.sent;
  transport.online = false;
  assert.equal((await peers.list(true))[0].online, true);
  const listed = await peers.http('Desk', 'GET', '/api/sessions?archived=1');
  assert.deepEqual(listed.body, { method: 'GET', path: '/api/sessions?archived=1', sender: 'bridge', permissions: ['read', 'control'], body: null });
  const created = await peers.http('Desk', 'POST', '/api/sessions', { prompt: 'x'.repeat(100_000) });
  assert.equal(((created.body as { body: { prompt: string } }).body.prompt).length, 100_000);
  assert.equal(transport.sent, relayed, 'nothing more went through the relay');

  transport.online = true;
  const probe = peers.list(true);
  connections[0].channel!.close();
  const [desk] = await probe;
  assert.equal(desk.online, true, 'the relay answered after the direct link closed');
  assert.equal(desk.direct, false, 'the probe reports the current link state');
});

test('a link accepts only envelopes sealed for it, only cross-bridge requests, and only from a bridge', async t => {
  const w = await world();
  const { peers, studio, desk, studioLinks, settle } = await linked(t, w);
  await peers.http('Desk', 'GET', '/api/sessions'); await settle();
  const pairId = studioLinks.status()[0].pairId;
  const channel = peerLinkChannel(desk.bridgeId, pairId);
  const route = { transport: 'bridge-link' as const, channel, bridgeId: desk.bridgeId, pairId };
  const deskEntry = studio.peerBridges()[0];
  const hello = await studio.sealToPeer(deskEntry, 'hello', { type: 'hello', challenge: 'c'.repeat(32) }, channel, crypto.randomUUID(), null);
  const welcome = await studio.openFromPeer(deskEntry, await desk.handleHandshake(hello, route), 'welcome', channel) as { receiverEpoch: string };
  const seal = (application: unknown, sealedFor: string, id: string) => studio.sealToPeer(deskEntry, 'application', application, sealedFor, id, welcome.receiverEpoch);

  const ok = crypto.randomUUID();
  await desk.acceptApplication(await seal({ type: 'application', route: { kind: 'http', requestId: ok, method: 'GET', path: '/api/sessions' }, data: {}, mcp: null }, channel, ok), route);

  // Sealed for the relay channel: not acceptable on the link.
  const relayed = crypto.randomUUID();
  await assert.rejects(desk.acceptApplication(await seal({ type: 'application', route: { kind: 'http', requestId: relayed, method: 'GET', path: '/api/sessions' },
    data: {}, mcp: null }, CHANNEL(w), relayed), route));
  // Sealed for the link: not acceptable on the relay.
  const direct = crypto.randomUUID();
  await assert.rejects(desk.acceptApplication(await seal({ type: 'application', route: { kind: 'http', requestId: direct, method: 'GET', path: '/api/sessions' },
    data: {}, mcp: null }, channel, direct), { transport: 'cloud', channel: CHANNEL(w), bridgeId: desk.bridgeId, pairId: null }));
  // A command (the browser surface) is never served on a link.
  const command = crypto.randomUUID();
  await assert.rejects(desk.acceptApplication(await seal({ type: 'application', route: { kind: 'command', requestId: command, command: 'list_sessions', sessionId: null },
    data: { type: 'list_sessions', requestId: command, payload: { bridgeId: desk.bridgeId } }, mcp: null }, channel, command), route),
    (error: unknown) => error instanceof BridgeSecurityError && error.code === 'wrong_context');
});

test('a lost owner reply stops a write but a read can recover on a fresh direct link', async t => {
  const { peers, transport, connections, studioLinks } = await linked(t, await world());
  await peers.http('Desk', 'GET', '/api/sessions');
  // Drop the link as the owner sends its encrypted reply, with time left to retry.
  const loseNextReply = () => {
    const owner = connections.at(-1)!.channel!;
    owner.sendMessage = () => { owner.close(); return false; };
  };

  const beforeWrite = transport.sent;
  loseNextReply();
  await assert.rejects(peers.http('Desk', 'POST', '/api/sessions', { prompt: 'once' }),
    (error: unknown) => error instanceof PeerTargetError && error.status === 504 && /may have been applied/.test(error.message));
  assert.equal(transport.sent, beforeWrite, 'an uncertain write must not negotiate a retry');
  assert.equal(studioLinks.status().length, 0);

  assert.ok(await peers.connectDirect('Desk'));
  const beforeRead = transport.sent;
  loseNextReply();
  assert.equal((await peers.http('Desk', 'GET', '/api/sessions')).status, 200);
  assert.ok(transport.sent > beforeRead, 'the read negotiated a replacement direct link');
});

test('an unanswered read reports loss without putting its request on the relay', async t => {
  const w = await world();
  const { peers, transport, connections, settle } = await linked(t, w);
  await peers.http('Desk', 'GET', '/api/sessions'); await settle();
  const before = transport.sent;
  connections[0].channel!.drop = true;
  await assert.rejects(peers.http('Desk', 'GET', '/api/sessions', undefined, 50), /Direct read lost/);
  assert.equal(transport.sent, before);
});

test('a bridge revoked in the ledger gets no link', async t => {
  const w = await world();
  // Desk already holds the ledger that revokes Studio: the offer is never answered.
  const refused = await linked(t, w, w.deskRevokedStudio);
  await assert.rejects(refused.peers.http('Desk', 'GET', '/api/sessions'));
  await refused.settle();
  assert.equal(refused.studioLinks.status().length, 0);
  assert.equal(refused.deskLinks.status().length, 0);

  // An offer for a bridge that is not a peer is refused outright.
  await assert.rejects(refused.deskLinks.accept(w.studio.entry, crypto.randomUUID(), 'offer:0'), /Unknown peer/);
});

test('a failed link attempt backs off instead of retrying on every request', async t => {
  const w = await world();
  const studio = await bridge(t, w, w.studio, w.both);
  const desk = await bridge(t, w, w.desk, w.both);
  // Desk runs an ftown without direct links: the offer path is unknown there.
  let offers = 0;
  const serve = async (message: VerifiedApplication): Promise<ApplicationJson> => {
    const route = message.application.route;
    if (route.kind === 'http' && route.path === '/api/peers/link') { offers++; return { status: 403, body: { error: 'permission_denied' } }; }
    return echo(message);
  };
  const logged: string[] = [];
  const links = new PeerLinks({ log: line => { logged.push(line); }, factory: () => new FakeConnection(), bridgeId: studio.bridgeId, endpointId: studio.endpoint.id,
    peers: () => studio.peerBridges(), execute: (packet, route) => executeSecurePacket(studio, packet, route, echo) });
  t.after(() => links.closeAll());
  const peers = new PeerControl(studio, relay(w, desk, serve), links);
  for (let i = 0; i < 3; i++) {
    await assert.rejects(peers.http('Desk', 'GET', '/api/sessions'), /Desk refused the secure connection/);
    assert.equal(await peers.linked('Desk'), false);
  }
  assert.equal(offers, 1);
  // The one negotiation records the failure reason.
  assert.deepEqual(logged, ['[Peers] Direct link not opened with Desk: refused']);
  assert.equal(links.lastDial(w.desk.entry.bridgeId)?.outcome, 'refused');
});

after(() => cleanup());

for (const path of ['WebRTC', 'LAN cold restart'] as const) test(`two paired bridges read a board and copy a multi-MiB snapshot over a pinned ${path} link`, { timeout: 60_000 }, async t => {
  const lan = path === 'LAN cold restart';
  const w = await world();
  const sender = await bridge(t, w, w.studio, w.both);
  const recipient = await bridge(t, w, w.desk, w.both);
  const sourceApi = new LocalApiServer();
  const targetApi = new LocalApiServer();
  const dir = await mkdtemp(join(tmpdir(), 'ftown-folder-loopback-'));
  const source = join(dir, 'source');
  const target = join(dir, 'target');
  await mkdir(join(source, 'sub', 'empty'), { recursive: true });
  const file = join(source, 'sub', 'fixture');
  const fixtureMiB = lan ? 4 : 64;
  const fixture = randomBytes(fixtureMiB * 1024 ** 2);
  const expected = createHash('sha256').update(fixture).digest('hex');
  await writeFile(file, fixture);
  await chmod(file, 0o754);
  await writeFile(join(source, 'empty-file'), '');
  await chmod(dir, 0o2700);

  const setup = async (security: BridgeSecurityService, api: LocalApiServer) => {
    api.setSecurity(security, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: security.bridgeId,
      endpoint: security.endpoint, relayUserId: w.root.accountId }, async () => null);
    const cli = await generateEndpoint(w.root.accountId, 'local-cli');
    await security.policy.provisionLocalEndpoint(cli.endpoint);
    const principal = await security.policy.principal(cli.endpoint.id);
    return async (body: unknown) => {
      const answer = await api.dispatchSecure({
        principal, application: { route: { kind: 'http', method: 'POST', path: TRANSFER_LOCAL }, data: { body } },
      } as VerifiedApplication) as { status: number; body: { id: string; state: string; error?: string; bytes: number; entries?: number } };
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body;
    };
  };
  const sourceCLI = await setup(sender, sourceApi);
  const targetCLI = await setup(recipient, targetApi);
  const authenticatedSenders = new Set<string | undefined>();
  let highWater = 0;
  let textFrames = 0, fileBytesExposed = false;
  const filePrefix = fixture.subarray(0, 32);
  const senderDir = join(dir, 'studio'), recipientDir = join(dir, 'desk');
  const [studioIdentity, deskIdentity] = await Promise.all([createPeerPqIdentity(senderDir), createPeerPqIdentity(recipientDir)]);
  trustPeer(senderDir, sender.endpoint.id, recipient.bridgeId, recipient.endpoint.id, deskIdentity.fingerprint256);
  trustPeer(recipientDir, recipient.endpoint.id, sender.bridgeId, sender.endpoint.id, studioIdentity.fingerprint256);
  function links(security: BridgeSecurityService, api: LocalApiServer, dataDir: string): PeerLinks {
    return new PeerLinks({
      bridgeId: security.bridgeId, endpointId: security.endpoint.id, peers: () => security.peerBridges(),
      hybridTls: loadPeerTlsPolicy(dataDir, security.endpoint.id, 'pinned'),
      log: message => t.diagnostic(message),
      factory: name => {
        assert.equal(lan, false, 'LAN cold restart must not initialize ICE or STUN');
        // IPv4 loopback only: on macOS a default dual-stack bind can share a port with another process (see browser-rtc.test.ts).
        const pc = new PeerConnection(name, { iceServers: [], bindAddress: '127.0.0.1' });
        return {
          setRemoteDescription: (sdp, type) => type === 'answer' ? applyAnswer(pc, sdp) : pc.setRemoteDescription(withoutAddresses(sdp), 'offer'),
          localDescription: () => pc.localDescription(),
          createDataChannel: label => {
            const channel = pc.createDataChannel(label);
            return {
              sendMessage(message) {
                textFrames++;
                const sent = channel.sendMessage(message);
                highWater = Math.max(highWater, channel.bufferedAmount());
                return sent;
              },
              sendMessageBinary(message) {
                if (message.includes(filePrefix)) fileBytesExposed = true;
                const sent = channel.sendMessageBinary(message);
                highWater = Math.max(highWater, channel.bufferedAmount());
                return sent;
              },
              bufferedAmount: () => channel.bufferedAmount(),
              isOpen: () => channel.isOpen(),
              close: () => channel.close(),
              onOpen: cb => channel.onOpen(cb),
              onClosed: cb => channel.onClosed(cb),
              onError: cb => channel.onError(cb),
              onMessage: cb => channel.onMessage(cb),
            };
          },
          gatheringState: () => pc.gatheringState(),
          onGatheringStateChange: cb => pc.onGatheringStateChange(cb),
          onLocalCandidate: cb => pc.onLocalCandidate(cb),
          onStateChange: cb => pc.onStateChange(cb),
          onIceStateChange: cb => pc.onIceStateChange(cb),
          onDataChannel: cb => pc.onDataChannel(cb),
          close: () => pc.close(),
        };
      },
      execute: (packet, route) => {
        authenticatedSenders.add(route.authenticatedEndpointId);
        return executeSecurePacket(security, packet, route, message => api.dispatchSecure(message));
      },
    });
  }
  let sourceLinks = links(sender, sourceApi, senderDir);
  let targetLinks = links(recipient, targetApi, recipientDir);
  if (lan) {
    const base = { host: '127.0.0.1', scope: w.root.accountId, discovery: false };
    const startSource = (port: number, bootstrapPort?: number) => startPeerLan({ ...base, port,
      dataDir: senderDir, links: sourceLinks, peers: () => sender.peerBridges(),
      bootstrap: () => bootstrapPort ? { host: base.host, port: bootstrapPort } : undefined });
    const startTarget = (port: number) => startPeerLan({ ...base, port,
      dataDir: recipientDir, links: targetLinks, peers: () => recipient.peerBridges() });
    const firstTarget = await startTarget(0);
    const firstSource = await startSource(0, firstTarget.port);
    assert.equal(await firstSource.dial(sender.peerBridges()[0]), true);
    sourceLinks.closeAll();
    targetLinks.closeAll();
    sourceLinks = links(sender, sourceApi, senderDir);
    targetLinks = links(recipient, targetApi, recipientDir);
    // Fresh link managers and empty in-memory routing state. Only the verified on-disk addresses survive.
    await startTarget(firstTarget.port);
    await startSource(firstSource.port);
  }
  t.after(async () => {
    await Promise.all([sourceApi.closeTransfers(), targetApi.closeTransfers()]);
    sourceLinks.closeAll();
    targetLinks.closeAll();
    await rm(dir, { recursive: true, force: true });
  });
  const toTarget = relay(w, recipient, message => targetApi.dispatchSecure(message));
  const toSource = relay(w, sender, message => sourceApi.dispatchSecure(message));
  if (lan) {
    toTarget.peerChannel = () => null;
    toSource.peerChannel = () => null;
    toTarget.online = toSource.online = false;
  }
  const peers = new PeerControl(sender, toTarget, sourceLinks);
  sourceApi.setPeerControl(peers, sourceLinks, join(dir, 'sender-journal'));
  targetApi.setPeerControl(new PeerControl(recipient, toSource, targetLinks), targetLinks, join(dir, 'recipient-journal'));

  if (lan) assert.equal((await peers.list(true))[0].online, true, 'a cold presence probe reaches the persisted LAN contact');
  await assert.rejects(peers.http('Desk', 'POST', TRANSFER_WIRE, { chunk: 'fixture' }), /dedicated direct/);
  assert.equal(toTarget.sent, 0);
  const invitation = await targetCLI({ action: 'receive', bridge: 'Studio', path: target });
  const started = performance.now();
  const initial = await sourceCLI({ action: 'send', bridge: 'Desk', path: source, id: invitation.id });
  assert.equal(initial.state, 'connecting');
  let last = initial;
  for (;;) {
    last = await sourceCLI({ action: 'status', id: invitation.id });
    if (!['connecting', 'copying', 'verifying', 'installing'].includes(last.state)) break;
    await delay(15, undefined, { signal: t.signal });
  }
  const elapsed = (performance.now() - started) / 1000;
  assert.equal(last.state, 'installed', last.error);
  assert.equal(last.entries, 4);
  assert.equal((await targetCLI({ action: 'status', id: invitation.id })).bytes, last.bytes);
  assert.equal(toTarget.sent, lan ? 0 : 2, 'only the remote WebRTC route used public signaling');
  assert.equal(toSource.sent, 0);
  const projectBoards = new ProjectBoardStore(join(dir, 'boards'), recipient.bridgeId);
  const projectId = randomUUID(), ticketId = randomUUID();
  const board = { projectId, bridgeId: recipient.bridgeId };
  projectBoards.mutate({ ...board, action: 'create_project', name: 'Hybrid transport' });
  projectBoards.mutate({ ...board, action: 'create_ticket', ticketId, title: 'Native data channel' });
  targetApi.setBoardCommands({ bridgeId: recipient.bridgeId, security: recipient, projectBoards, ready: () => true, deliverProject: async () => {} });
  toTarget.online = false;
  const response = await peers.http('Desk', 'POST', '/api/project-board/get_project_board', { projectId });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, JSON.parse(JSON.stringify(projectBoards.read(projectId))));
  assert.deepEqual([...authenticatedSenders], [sender.endpoint.id]);
  assert.equal((await peers.list())[0].network, lan ? 'lan' : 'webrtc');
  assert.equal(sourceLinks.protection(recipient.bridgeId), 'pinned-pq-tls');
  assert.equal(targetLinks.protection(sender.bridgeId), 'pinned-pq-tls');
  assert.equal(textFrames, 0, 'the data channel should carry TLS records for the board request and the transfer controls');
  assert.equal(fileBytesExposed, false, 'file contents must also go through the negotiated TLS channel');
  assert.equal(createHash('sha256').update(await readFile(join(target, 'sub', 'fixture'))).digest('hex'), expected);
  assert.deepEqual((await readdir(target)).sort(), ['empty-file', 'sub']);
  assert.deepEqual(await readdir(join(target, 'sub', 'empty')), []);
  assert.equal((await stat(join(target, 'sub', 'fixture'))).mode & 0o7777, 0o600);
  assert.equal((await stat(target)).mode & 0o7777, 0o700);
  assert.equal((await stat(join(target, 'sub'))).mode & 0o7777, 0o700);
  assert.deepEqual(await readdir(join(dir, 'recipient-journal')), []);
  assert.ok(!(await readdir(dir)).some(name => name.startsWith('.ftown-transfer-')));
  t.diagnostic(`${fixtureMiB} MiB in ${elapsed.toFixed(2)} s (${(fixtureMiB / elapsed).toFixed(2)} MiB/s), sender DataChannel buffered high-water ${highWater} bytes`);

  const cancelledTarget = join(dir, 'cancelled');
  const second = await targetCLI({ action: 'receive', bridge: 'Studio', path: cancelledTarget });
  await sourceCLI({ action: 'send', bridge: 'Desk', path: source, id: second.id });
  await sourceCLI({ action: 'cancel', id: second.id });
  for (;;) {
    const status = await sourceCLI({ action: 'status', id: second.id });
    if (status.state === 'cancelled') break;
    assert.ok(['connecting', 'copying'].includes(status.state), JSON.stringify(status));
    await delay(15, undefined, { signal: t.signal });
  }
  assert.equal((await targetCLI({ action: 'status', id: second.id })).state, 'cancelled');
  assert.ok(!(await readdir(dir)).some(name => name.startsWith('.ftown-transfer-')));
  assert.equal(toTarget.sent, lan ? 0 : 2, 'a second transfer reused the direct link');
});

test('the encrypted relay cannot admit direct-only requests', async t => {
  const w = await world();
  const sender = await bridge(t, w, w.studio, w.both);
  const recipient = await bridge(t, w, w.desk, w.both);
  const peer = sender.peerBridges()[0];
  const channel = CHANNEL(w);
  const route = { transport: 'cloud' as const, channel, bridgeId: recipient.bridgeId, pairId: null };
  const id = crypto.randomUUID();
  for (const path of [TRANSFER_WIRE, TRANSFER_LOCAL, PORT_FORWARD_WIRE, PORT_FORWARD_LOCAL, INSTRUCTIONS_LOCAL, INSTRUCTIONS_SYNC, INSTRUCTIONS_WIRE, PROJECT_DIRECTORY, TICKET_NOTIFICATION_WIRE, PEER_BROWSER_PACKET]) {
    const packet = await sender.sealToPeer(peer, 'application',
      { type: 'application', route: { kind: 'http', method: 'POST', path, requestId: id }, data: {}, mcp: null },
      channel, id, recipient.receiverEpoch, TRANSFER_REQUEST_TTL_MS);
    await assert.rejects(recipient.acceptApplication(packet, route), (error: unknown) =>
      error instanceof BridgeSecurityError && error.code === 'wrong_context');
  }
});

test('a browser resolves attention through an authenticated peer with the relay offline; the destination still requires its own browser membership', async t => {
  const w = await world();
  const browser = await generateEndpoint(w.root.accountId, 'browser');
  const other = await generateEndpoint(w.root.accountId, 'browser');
  const add = async (chain: Chain, who: EndpointIdentity) => append(chain, w.passkey, { type: 'add_device',
    device: { endpoint: who.endpoint, authPublicKey: (await generateAuthKey(false)).publicKey, label: 'Browser', approvedAt: T0 } });
  const atDestination = await add(w.both, browser);
  const remote = new LocalApiServer();
  const { studio, desk, peers, transport } = await linked(t, { ...w, both: await add(atDestination, other) }, atDestination, remote);
  t.after(() => remote.stop());
  const dir = await mkdtemp(join(tmpdir(), 'ftown-routed-attention-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attention = new AttentionStore(id => join(dir, id));
  const sessionId = 'session-1';
  await mkdir(join(dir, sessionId));
  const event = await attention.record(sessionId, 'Notification', { notification_type: 'agent_needs_input', message: 'Budget?' });
  assert.ok(event);

  const dispatch = (security: BridgeSecurityService) => async (message: VerifiedApplication): Promise<ApplicationJson> => {
    let response: CommandResponse | undefined;
    await createCommandHandler({ bridgeId: security.bridgeId, security, peerControl: peers, attentionStore: attention,
      hostResources: async () => ({ sampledAt: 123, cpuPercent: 25, freeRamBytes: 50, totalRamBytes: 100, freeDiskBytes: 200 }),
      skills: createSkillService({ scan: async () => ({ bridgeId: security.bridgeId, takenAt: 1, harnesses: [], incomplete: false, issues: [], skills: [
        { name: 'pdf', description: '', source: 'user', state: 'ok', hash: null, files: 1, bytes: 1, modifiedAt: 1, places: [{ path: '~/x', readers: [] }] }] }) }),
      sessionController: { get: async () => ({ id: sessionId, bridgeId: desk.bridgeId, status: 'running' }) } as unknown as SessionController,
      publishCommandResponse: async value => { response = value; } })(message.application.data as unknown as Command, message);
    assert.ok(response);
    return JSON.parse(JSON.stringify({ type: 'command_response', response }));
  };
  remote.setSecurity(desk, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: desk.bridgeId, endpoint: desk.endpoint,
    relayUserId: w.root.accountId }, dispatch(desk));
  assert.equal(await peers.connectDirect(desk.bridgeId), true);
  transport.online = false;
  const relayCount = transport.sent;
  const innerChannel = peerRouteChannel(studio.bridgeId, desk.bridgeId);
  const local = { transport: 'loopback-ws' as const, channel: 'direct:loopback-ws:studio:test', pairId: 'test', bridgeId: studio.bridgeId };
  const encrypt = (who: EndpointIdentity, to: BridgeSecurityService, channel: string, purpose: 'hello' | 'application', message: unknown, epoch: string | null) =>
    seal(who, to.endpoint, { type: 'ftown_encrypted', version: 1, senderId: who.endpoint.id, recipientId: to.endpoint.id,
      bridgeId: to.bridgeId, ownerId: w.root.accountId, channel, purpose, messageId: crypto.randomUUID(), receiverEpoch: epoch,
      createdAt: NOW, expiresAt: NOW + 60000 }, new TextEncoder().encode(JSON.stringify(message)));
  const decrypt = async (who: EndpointIdentity, from: BridgeSecurityService, envelope: SecureEnvelope, channel: string, purpose: 'application' | 'welcome') =>
    JSON.parse(new TextDecoder().decode(await open(who, from.endpoint, envelope, { channel, purpose, ownerId: w.root.accountId,
      bridgeId: from.bridgeId, recipientId: who.endpoint.id })));
  const command = (type: string, payload: Record<string, unknown>) => {
    const requestId = crypto.randomUUID();
    return { type: 'application', route: { kind: 'command', requestId, command: type, sessionId: payload.sessionId ?? null },
      data: { type, requestId, payload }, mcp: null };
  };
  const forward = async (who: EndpointIdentity, packet: SecureEnvelope) => {
    const outer = command('forward_peer_packet', { bridgeId: studio.bridgeId, targetBridgeId: desk.bridgeId, packet });
    const req = await encrypt(who, studio, local.channel, 'application', outer, studio.receiverEpoch);
    const reply = await executeSecurePacket(studio, req, local, dispatch(studio));
    return (await decrypt(who, studio, reply, local.channel, 'application')).data.response;
  };
  const hello = (who: EndpointIdentity) => encrypt(who, desk, innerChannel, 'hello', { type: 'hello', challenge: 'testhello' }, null);
  const rejected = await forward(other, await hello(other));
  assert.equal(rejected.success, false);
  const welcome = await forward(browser, await hello(browser));
  assert.equal(welcome.success, true);
  const epoch = (await decrypt(browser, desk, welcome.data.packet, innerChannel, 'welcome')).receiverEpoch;
  const send = async (type: string, payload: Record<string, unknown>) => {
    const req = await encrypt(browser, desk, innerChannel, 'application', command(type, { bridgeId: desk.bridgeId, ...payload }), epoch);
    return forward(browser, req);
  };
  assert.equal((await send('get_peer_routes', {})).success, false);
  const resources = await send('get_host_resources', {});
  assert.equal(resources.success, true);
  assert.equal((await decrypt(browser, desk, resources.data.packet, innerChannel, 'application')).data.response.data.hostResources.cpuPercent, 25);
  const skills = await send('list_skills', {});
  assert.equal(skills.success, true);
  const listed = (await decrypt(browser, desk, skills.data.packet, innerChannel, 'application')).data.response;
  assert.deepEqual([listed.success, listed.data.bridgeId, listed.data.skills[0].name], [true, desk.bridgeId, 'pdf']);
  const refused = await send('list_skills', { path: '/etc' });
  assert.equal((await decrypt(browser, desk, refused.data.packet, innerChannel, 'application')).data.response.success, false);
  const resolved = await send('resolve_session_attention', { sessionId, eventId: event.id });
  assert.equal(resolved.success, true);
  assert.equal((await decrypt(browser, desk, resolved.data.packet, innerChannel, 'application')).data.response.success, true);
  assert.equal((await attention.list(sessionId)).openCount, 0);
  assert.equal(transport.sent, relayCount);
});

test('a computer that waits for its update refuses a change from another one as not run, and takes the same one afterwards', async t => {
  const w = await world(), admission = new UpdateAdmission(), effects = new UpdateEffects(admission), served: string[] = [];
  const { peers, desk } = await linked(t, w, w.both, { dispatchSecure: async message => { served.push(message.application.route.kind); return { status: 200, body: { ok: true } }; } }, effects);
  assert.equal(await peers.connectDirect(desk.bridgeId), true);
  const ask = () => peers.http(desk.bridgeId, 'POST', '/api/sessions/s/inbox', { body: 'x' }, 2_000);
  admission.freeze();
  const refused = await ask();
  assert.deepEqual([refused.status, (refused.body as any).code, served], [503, 'bridge_updating', []]);
  admission.reopen();
  assert.equal((await ask()).status, 200);
  assert.equal(served.length, 1);
});

test('user discovery reaches introduced and broker dial options and exposes diagnosis only on probe', async () => {
  const peer = { bridgeId: 'desk', label: 'Desk', endpoint: { id: 'endpoint' }, approvedAt: Date.now() } as any;
  const security = { bridgeId: 'self', peerBridges: () => [peer] } as any;
  const attempts: any[] = [];
  let dial: { outcome: 'no-signal' | 'no-path' | 'refused'; at: number } = { outcome: 'no-path', at: Date.now() };
  const control = new PeerControl(security, { peerChannel: () => null, peerExchange: async () => { throw new Error(); } }, {
    channel: () => null, exchange: async () => { throw new Error(); },
    ensure: async (_peer, _signal, options) => { attempts.push(options); return false; },
    lastDial: () => dial,
  });
  let introduction = true;
  control.setWorkspaceRendezvous({ publicIceAllowed: true, available: (_id, path) => path === 'broker' || introduction, exchange: async () => ({ sdp: 'answer' }) });
  assert.equal(await control.connectDirect('desk', 'user'), false);
  assert.equal(attempts[0].discovery, 'user');
  assert.equal(attempts[0].publicIce, true);
  assert.equal(typeof attempts[0].remoteFallback, 'function');
  introduction = false;
  assert.equal(await control.connectDirect('desk', 'user'), false);
  assert.deepEqual(attempts[1], { publicIce: true, discovery: 'user' });
  await assert.rejects(control.http('desk', 'POST', '/api/sessions', {}, 1000, 'user'),
    (error: unknown) => error instanceof Error && error.message === 'Desk answered, but no direct path opened. Use a shared LAN or VPN; request not sent.');
  assert.equal(control.connectionError('desk'), 'Desk answered, but no direct path opened. Use a shared LAN or VPN.');
  dial = { outcome: 'broken', at: Date.now() };
  assert.equal(control.connectionError('desk'), 'Desk answered, but the connection broke while it was being set up. Try again.');
  dial = { outcome: 'no-signal', at: Date.now() };
  assert.equal(control.connectionError('desk'), 'Desk did not answer.');
  dial = { outcome: 'refused', at: Date.now() };
  assert.equal(control.connectionError('desk'), 'Desk refused the secure connection.');
  dial = { outcome: 'no-signal', at: Date.now() + 1_000 }; // the clock was set back after the attempt
  assert.equal(control.connectionError('desk'), 'Desk did not answer.');
  dial = { outcome: 'no-path', at: Date.now() - 600_000 };
  assert.equal(control.connectionError('desk'), 'No data connection to Desk.');
  dial = { outcome: 'no-path', at: 123 };
  assert.equal((await control.list())[0].lastDial, undefined);
  assert.deepEqual((await control.list(true))[0].lastDial, { outcome: 'no-path', at: 123 });
});

test('a local-only rendezvous keeps public ICE off for introduced and broker dials', async () => {
  const peer = { bridgeId: 'desk', label: 'Desk', endpoint: { id: 'endpoint' }, approvedAt: Date.now() } as any;
  const attempts: any[] = [];
  const control = new PeerControl({ bridgeId: 'self', peerBridges: () => [peer] } as any,
    { peerChannel: () => null, peerExchange: async () => { throw new Error(); } }, {
      channel: () => null, exchange: async () => { throw new Error(); },
      ensure: async (_peer, _signal, options) => { attempts.push(options); return false; },
    });
  let introduction = true;
  control.setWorkspaceRendezvous({ publicIceAllowed: false, available: (_id, path) => path === 'broker' || introduction, exchange: async () => ({ sdp: 'answer' }) });
  await control.connectDirect('desk');
  introduction = false;
  await control.connectDirect('desk');
  assert.deepEqual(attempts.map(options => [options.publicIce, typeof options.remoteFallback]), [[false, 'function'], [false, 'undefined']]);
});

for (const answerSrflx of [true, false]) {
  test(`a caller learns no-path when the answer ${answerSrflx ? 'has' : 'lacks'} a reflexive candidate and our offer has none`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const peer = { bridgeId: 'desk', label: 'Desk', endpoint: { id: 'endpoint' }, approvedAt: Date.now() } as any;
    const sdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
    const applied = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const paths: string[] = []; let answers = 0;
    // ICE never opens: each dial runs to the default 20 second limit.
    const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], log() {},
      execute: async () => { throw new Error('unexpected'); },
      factory: () => ({
        createDataChannel: () => ({ isOpen: () => false, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true }),
        gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange() {}, onDataChannel() {}, close() {},
        onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, localDescription: () => ({ type: 'offer', sdp }),
        setRemoteDescription() { applied[answers++].resolve(); },
      }) });
    t.after(() => links.closeAll());
    const control = new PeerControl({ bridgeId: 'self', peerBridges: () => [peer] } as any,
      { peerChannel: () => null, peerExchange: async () => { throw new Error('unexpected'); } }, links);
    control.setWorkspaceRendezvous({ publicIceAllowed: true, available: () => true, exchange: async (_id, _offer, path) => {
      paths.push(path);
      return { sdp: sdp + (answerSrflx ? 'a=candidate:1 1 UDP 1 192.0.2.1 42 typ srflx raddr 0.0.0.0 rport 0\r\n' : '') };
    } });
    // The caller's budget ends inside the second dial, when there is one.
    let settled = false;
    const failed = assert.rejects(control.http('desk', 'GET', '/api/sessions', undefined, 30_000, 'user'),
      (error: unknown) => error instanceof Error && error.message === 'Desk answered, but no direct path opened. Use a shared LAN or VPN; request not sent.')
      .finally(() => { settled = true; });
    await applied[0].promise;
    t.mock.timers.tick(20_000);
    await Promise.race([failed, applied[1].promise]);
    const single = settled;
    t.mock.timers.tick(10_000);
    await failed;
    assert.equal(single, answerSrflx, 'only an answer without a reflexive candidate starts a second dial');
    assert.deepEqual(paths, answerSrflx ? ['introduction'] : ['introduction', 'broker']);
  });
}

test('a rendezvous with neither introduction nor broker records no-signal', async () => {
  const peer = { bridgeId: 'desk', label: 'Desk', endpoint: { id: 'endpoint' }, approvedAt: Date.now() } as any;
  const security = { bridgeId: 'self', peerBridges: () => [peer] } as any;
  let noted = false;
  let dial: { outcome: 'no-signal' | 'no-path'; at: number } = { outcome: 'no-path', at: Date.now() };
  const control = new PeerControl(security, { peerChannel: () => 'relay', peerExchange: async () => { throw new Error('relay'); } }, {
    channel: () => null, exchange: async () => { throw new Error('closed'); },
    ensure: async () => { throw new Error('should not dial'); },
    ensureLan: async () => false,
    noteNoSignal: () => { noted = true; dial = { outcome: 'no-signal', at: Date.now() }; },
    lastDial: () => dial,
  });
  control.setWorkspaceRendezvous({ publicIceAllowed: false, available: () => false, exchange: async () => { throw new Error('should not exchange'); } });
  assert.equal(await control.connectDirect('desk', 'user'), false);
  assert.equal(noted, true);
  assert.equal(control.connectionError('desk'), 'Desk did not answer.');
});

test('no rendezvous and no relay records no-signal', async () => {
  const peer = { bridgeId: 'desk', label: 'Desk', endpoint: { id: 'endpoint' }, approvedAt: Date.now() } as any;
  const security = { bridgeId: 'self', peerBridges: () => [peer] } as any;
  let noted = false;
  let dial: { outcome: 'no-signal' | 'no-path'; at: number } = { outcome: 'no-path', at: Date.now() };
  const control = new PeerControl(security, { peerChannel: () => null, peerExchange: async () => { throw new Error('relay'); } }, {
    channel: () => null, exchange: async () => { throw new Error('closed'); },
    ensure: async () => { throw new Error('should not dial'); },
    ensureLan: async () => false,
    noteNoSignal: () => { noted = true; dial = { outcome: 'no-signal', at: Date.now() }; },
    lastDial: () => dial,
  });
  assert.equal(await control.connectDirect('desk', 'user'), false);
  assert.equal(noted, true);
  assert.equal(control.connectionError('desk'), 'Desk did not answer.');
});

const MINUTE = 60_000;
/** Everything in these tests is already resolved or on a mocked timer, so one turn of the event loop runs all of it. */
const turn = () => new Promise<void>(resolve => { setImmediate(resolve); });
const advance = async (t: TestContext, ms: number) => { t.mock.timers.tick(ms); await turn(); };

/** A PeerControl over scripted links to 'desk'; 'helper' is the one bridge able to forward. LAN, direct and forwarding fail unless a test says otherwise. */
function scripted(t: TestContext, { rendezvous = true, roster = ['desk', 'helper'] } = {}) {
  if (Date.now() !== NOW) t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const fail = async (): Promise<boolean> => false;
  const s = {
    lan: fail, direct: fail, forward: fail as (signal: AbortSignal) => Promise<boolean>,
    /** Channels of the open links to 'desk'. */
    physical: null as string | null, forwarded: null as string | null,
    last: undefined as PeerDialResult | undefined,
    pins: { helper: 'pinned-pq-tls' } as Record<string, 'pinned-pq-tls' | 'hybrid-tls'>,
    paths: ['introduction', 'broker'], relay: null as string | null, network: 'home',
    welcomed: Promise.resolve(), answered: Promise.resolve(), reply: (_path: string): unknown => ({ sdp: 'answer' }), status: (_path: string) => 200,
    /** What was started, in order. */
    calls: [] as string[],
    tunnels: [] as { to: string; via: readonly string[]; signal: AbortSignal }[],
    exchanges: [] as Record<string, unknown>[],
    /** How long each of `exchanges` stays valid, and how long its answer is awaited. */
    waits: [] as { signedMs: unknown; wait: ExchangeWait | undefined }[],
    budgets: [] as { ttlMs: number | undefined; timeoutMs: number; silentMs: number | undefined }[],
    frames: [] as unknown[][],
  };
  const ended = (outcome: PeerDialResult['outcome'], ago = 0) => { s.last = { outcome, at: Date.now() - ago }; return false; };
  const channel = (id: string, physical?: boolean) => id !== 'desk' ? null : s.physical ?? (physical ? null : s.forwarded);
  const direct: PeerDirect = {
    channel, lastDial: () => s.last,
    noteNoSignal: () => { ended('no-signal'); },
    network: id => channel(id) === null ? null : s.physical ? 'webrtc' : 'forwarded',
    via: () => 'helper',
    networkFingerprint: () => s.network,
    // A forwarded link is always pinned, so this says nothing about a link of its own.
    protection: () => 'pinned-pq-tls',
    physicalProtection: id => s.pins[id] ?? null,
    ensureLan: () => { s.calls.push('lan'); return s.lan(); },
    ensure: (_peer, _signal, options) => { s.calls.push(`direct ${options?.discovery}`); return s.direct(); },
    sendBinary: async (...args) => { s.frames.push(args); },
    handedOver: (id, sealedFor) => id === 'desk' ? { tunnel: 7, better: 8 }[sealedFor] ?? null : null,
    exchange: async (_id, packet, timeoutMs, closeOnTimeout, silentMs, wait) => {
      const { purpose, channel: sealedFor, body, ttlMs } = packet as any;
      s.budgets.push({ ttlMs, timeoutMs, silentMs });
      s.waits.push({ signedMs: body.data?.timeoutMs, wait });
      s.exchanges.push({ purpose, channel: sealedFor, closeOnTimeout,
        ...(purpose === 'application' ? { method: body.route.method, path: body.route.path, body: body.data.body } : {}) });
      if (purpose === 'hello') {
        await s.welcomed;
        return { type: 'welcome', challenge: body.challenge, receiverEpoch: 'epoch' } as any;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const lost = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new PeerLinkError('lost')), timeoutMs); });
      try { await Promise.race([s.answered, lost]); } finally { clearTimeout(timer); }
      return { type: 'application', route: { kind: 'response', requestId: body.route.requestId }, data: { status: s.status(body.route.path), body: s.reply(body.route.path) }, mcp: null } as any;
    },
  };
  const security = {
    bridgeId: 'self',
    peerBridges: () => roster.map(id => ({ bridgeId: id, label: id[0].toUpperCase() + id.slice(1), endpoint: { id: `${id}-key` }, approvedAt: T0 })),
    sealToPeer: async (_peer: unknown, purpose: string, body: unknown, sealedFor: string, _id: string, _epoch: string | null, ttlMs?: number) =>
      ({ purpose, body, channel: sealedFor, ttlMs }),
    openFromPeer: async (_peer: unknown, packet: unknown) => packet,
  } as any;
  const control = new PeerControl(security, { peerChannel: () => s.relay, peerExchange: async () => { throw new Error('relay'); } }, direct);
  if (rendezvous) control.setWorkspaceRendezvous({ publicIceAllowed: true, available: (_id, path) => s.paths.includes(path),
    exchange: async () => { s.calls.push('signal'); return { sdp: 'answer' }; } });
  control.setForwarding({ dial: (to, via, signal) => { s.tunnels.push({ to, via, signal }); return s.forward(signal); } });
  /** Settles like PeerForwarder.dial: false once aborted. */
  const untilAborted = (signal: AbortSignal) => new Promise<boolean>(resolve => { signal.addEventListener('abort', () => resolve(false), { once: true }); });
  return { s, control, ended, untilAborted };
}
const never = () => new Promise<boolean>(() => undefined);
const NO_PATH = 'Desk answered, but no direct path opened. Use a shared LAN or VPN.';
const NO_FORWARD = ' No other bridge could forward either.';

/** A lost wake-up must fail a test, not hang the run. */
const limited = (name: string, run: (t: TestContext) => Promise<void>) => test(name, { timeout: 60_000 }, run);

limited('forwarding starts 4 s after a slow direct attempt began, not after LAN began', async t => {
  const { s, control } = scripted(t);
  const lan = Promise.withResolvers<boolean>();
  s.lan = () => lan.promise;
  s.direct = never;
  void control.connectDirect('desk', 'user');
  await advance(t, 10_000);
  assert.deepEqual(s.calls, ['lan']);
  lan.resolve(false);
  await turn();
  assert.deepEqual(s.calls, ['lan', 'direct user']);
  await advance(t, 3_999);
  assert.equal(s.tunnels.length, 0);
  await advance(t, 1);
  assert.equal(s.tunnels.length, 1);
});

limited('an open LAN link needs neither direct nor forwarding', async t => {
  const { s, control } = scripted(t);
  s.lan = async () => { s.physical = 'lan'; return true; };
  assert.equal(await control.connectDirect('desk', 'user'), true);
  await advance(t, 10_000);
  assert.deepEqual(s.calls, ['lan']);
  assert.equal(s.tunnels.length, 0);
});

limited('forwarding starts at once when direct fails, is held back or has no signaling path', async t => {
  for (const [rendezvous, paths, called] of [[true, ['introduction'], ['lan', 'direct on-demand']], [true, [], ['lan']], [false, [], ['lan']]] as const) {
    const { s, control } = scripted(t, { rendezvous });
    s.paths = [...paths];
    assert.equal(await control.connectDirect('desk'), false);
    assert.deepEqual(s.calls, called);
    assert.equal(s.tunnels.length, 1);
  }
});

limited('a refusal within the last 10 minutes is never forwarded around, even when the backoff holds the new dial', async t => {
  for (const [ago, tunnels] of [[0, 0], [MINUTE, 0], [10 * MINUTE - 1, 0], [10 * MINUTE, 1], [11 * MINUTE, 1]]) {
    const { s, control, ended } = scripted(t);
    if (ago) ended('refused', ago);
    else s.direct = async () => ended('refused');
    assert.equal(await control.connectDirect('desk', 'user'), false);
    assert.equal(s.tunnels.length, tunnels, `refused ${ago} ms ago`);
  }
});

limited('after a recent refusal a running dial decides: no-path forwards, refused does not', async t => {
  for (const [outcome, tunnels] of [['no-path', 1], ['refused', 0]] as const) {
    const { s, control, ended } = scripted(t);
    const dial = Promise.withResolvers<boolean>();
    s.direct = () => dial.promise;
    ended('refused', MINUTE);
    const connected = control.connectDirect('desk', 'user');
    await turn();
    await advance(t, 4_000);
    assert.equal(s.tunnels.length, 0);
    dial.resolve(ended(outcome));
    assert.equal(await connected, false);
    assert.equal(s.tunnels.length, tunnels, outcome);
    t.mock.timers.reset();
  }
});

limited('a refusal that arrives while a tunnel is being set up aborts it and is no forwarding failure', async t => {
  const { s, control, ended, untilAborted } = scripted(t);
  const dial = Promise.withResolvers<boolean>();
  s.direct = () => dial.promise;
  s.forward = untilAborted;
  const connected = control.connectDirect('desk', 'user');
  await turn();
  await advance(t, 4_000);
  assert.equal(s.tunnels[0].signal.aborted, false);
  dial.resolve(ended('refused'));
  assert.equal(await connected, false);
  assert.equal(s.tunnels[0].signal.aborted, true);
  ended('no-path');
  assert.equal(control.connectionError('desk'), NO_PATH);
});

limited('the first open link wins: a tunnel does not wait for direct, and a direct link aborts the tunnel setup', async t => {
  const tunnel = scripted(t);
  tunnel.s.direct = never;
  tunnel.s.forward = async () => { tunnel.s.forwarded = 'tunnel'; return true; };
  const viaTunnel = tunnel.control.connectDirect('desk', 'user');
  await turn();
  await advance(t, 4_000);
  assert.equal(await viaTunnel, true);
  assert.equal(tunnel.s.tunnels[0].signal.aborted, false);
  t.mock.timers.reset();

  const own = scripted(t);
  const dial = Promise.withResolvers<boolean>();
  own.s.direct = () => dial.promise;
  own.s.forward = never;
  const viaOwn = own.control.connectDirect('desk', 'user');
  await turn();
  await advance(t, 4_000);
  assert.equal(own.s.tunnels[0].signal.aborted, false);
  own.s.physical = 'own';
  dial.resolve(true);
  assert.equal(await viaOwn, true);
  assert.equal(own.s.tunnels[0].signal.aborted, true);
});

limited('forwarding that throws counts as failed and leaves the direct attempt running', async t => {
  const { s, control } = scripted(t);
  const dial = Promise.withResolvers<boolean>();
  s.direct = () => dial.promise;
  s.forward = async () => { throw new Error('forward'); };
  const connected = control.connectDirect('desk', 'user');
  await turn();
  await advance(t, 4_000);
  assert.equal(control.connectionError('desk'), `No data connection to Desk.${NO_FORWARD}`);
  s.physical = 'own';
  dial.resolve(true);
  assert.equal(await connected, true);
  s.physical = null;
  s.direct = async () => false;
  assert.equal(await control.connectDirect('desk', 'user'), false);
});

limited('background discovery never forwards', async t => {
  for (const [rendezvous, called] of [[true, ['lan']], [false, ['lan', 'direct background']]] as const) {
    const { s, control } = scripted(t, { rendezvous });
    s.relay = 'relay';
    assert.equal(await control.connectDirect('desk', 'background'), false);
    await advance(t, 0);
    assert.deepEqual(s.calls, called);
    s.direct = never;
    void control.connectDirect('desk', 'background');
    await turn();
    await advance(t, 10_000);
    assert.equal(s.tunnels.length, 0);
    t.mock.timers.reset();
  }
});

limited('a user request forwards beside a running background attempt, and later requests join it', async t => {
  const { s, control } = scripted(t, { rendezvous: false });
  s.relay = 'relay';
  const dials: ((ok: boolean) => void)[] = [];
  s.direct = () => new Promise(resolve => { dials.push(resolve); });
  const tunnel = Promise.withResolvers<boolean>();
  s.forward = () => tunnel.promise;
  const background = Promise.all([control.connectDirect('desk', 'background'), control.connectDirect('desk', 'background')]);
  await turn();
  const user = control.connectDirect('desk', 'user');
  const joined = [control.connectDirect('desk', 'user'), control.connectDirect('desk'), control.connectDirect('desk', 'background')];
  await turn();
  assert.deepEqual(s.calls, ['lan', 'direct background', 'lan', 'direct user']);
  await advance(t, 4_000);
  assert.equal(s.tunnels.length, 1);
  // The end of the background attempt does not make the user's attempt forgotten.
  dials[0](false);
  assert.deepEqual(await background, [false, false]);
  joined.push(control.connectDirect('desk', 'user'));
  s.forwarded = 'tunnel';
  tunnel.resolve(true);
  assert.deepEqual(await Promise.all([user, ...joined]), [true, true, true, true, true]);
  assert.equal(dials.length, 2);
  assert.equal(s.tunnels.length, 1);
});

limited('only bridges with a pinned link of their own are asked to forward, in roster order and never the target', async t => {
  const { s, control } = scripted(t, { roster: ['zulu', 'desk', 'hybrid', 'forwarded', 'alpha'] });
  s.pins = { alpha: 'pinned-pq-tls', desk: 'pinned-pq-tls', hybrid: 'hybrid-tls', zulu: 'pinned-pq-tls' };
  assert.equal(await control.connectDirect('desk', 'user'), false);
  assert.deepEqual(s.tunnels.map(({ to, via }) => ({ to, via })), [{ to: 'desk-key', via: ['zulu-key', 'alpha-key'] }]);
  s.pins = { desk: 'pinned-pq-tls', hybrid: 'hybrid-tls' };
  assert.equal(await control.connectDirect('desk', 'user'), false);
  assert.equal(s.tunnels.length, 1);
});

limited('a failed forwarding is added to the direct outcome for 10 minutes, but never to a refusal', async t => {
  for (const roster of [['desk', 'helper'], ['desk']]) {
    for (const [outcome, sentence] of [['no-signal', 'Desk did not answer.'], ['no-path', NO_PATH], [undefined, 'No data connection to Desk.']] as const) {
      const { s, control, ended } = scripted(t, { roster });
      s.direct = async () => outcome ? ended(outcome) : false;
      assert.equal(await control.connectDirect('desk', 'user'), false);
      assert.equal(control.connectionError('desk'), sentence + NO_FORWARD);
    }
  }
  const { control, ended } = scripted(t);
  ended('no-path');
  await assert.rejects(control.http('desk', 'GET', '/api/sessions'), (error: unknown) => error instanceof PeerTargetError
    && error.message === `${NO_PATH} No other bridge could forward either; request not sent.`);
  ended('refused');
  assert.equal(control.connectionError('desk'), 'Desk refused the secure connection.');
  await advance(t, 10 * MINUTE - 1);
  ended('no-path');
  assert.equal(control.connectionError('desk'), NO_PATH + NO_FORWARD);
  await advance(t, 1);
  assert.equal(control.connectionError('desk'), NO_PATH);
});

limited('forwarding is not blamed when it was not tried, or after any later link', async t => {
  const { s, control, ended } = scripted(t, { rendezvous: false });
  s.relay = 'relay';
  s.direct = async () => ended('no-path');
  await control.connectDirect('desk', 'background');
  assert.equal(control.connectionError('desk'), NO_PATH);
  const open = async () => { s.physical = 'own'; return true; };
  const scripts: Partial<typeof s>[] = [
    { lan: open }, { direct: open },
    { forward: async () => { s.forwarded = 'tunnel'; return true; } },
    // The peer's own link arrived while the tunnel failed.
    { forward: async () => { s.physical = 'own'; return false; } },
  ];
  const failing = { lan: s.lan, direct: s.direct, forward: s.forward };
  for (const script of scripts) {
    Object.assign(s, failing, { physical: null, forwarded: null });
    assert.equal(await control.connectDirect('desk', 'user'), false);
    assert.equal(control.connectionError('desk'), NO_PATH + NO_FORWARD);
    Object.assign(s, script);
    assert.equal(await control.connectDirect('desk', 'user'), true);
    // An open channel answers before the attempt that opened it has ended.
    await turn();
    Object.assign(s, { physical: null, forwarded: null });
    assert.equal(control.connectionError('desk'), NO_PATH);
  }
});

limited('an open forwarded link serves at once while LAN and backoff-governed direct attempts continue', async t => {
  for (const use of ['connectDirect', 'http'] as const) {
    const { s, control } = scripted(t);
    const lan = Promise.withResolvers<boolean>();
    s.lan = () => lan.promise;
    s.direct = never;
    s.forwarded = 'tunnel';
    if (use === 'http') {
      assert.equal((await control.http('desk', 'GET', '/api/sessions', undefined, 1_000, 'user')).status, 200);
      assert.deepEqual(s.exchanges.map(({ purpose, channel }) => [purpose, channel]), [['hello', 'tunnel'], ['application', 'tunnel']]);
    } else assert.equal(await control.connectDirect('desk', 'user'), true);
    assert.deepEqual(s.calls, ['lan']);
    lan.resolve(false);
    await turn();
    assert.deepEqual(s.calls, ['lan', 'direct on-demand'], use);
    await advance(t, 10_000);
    assert.equal(s.tunnels.length, 0);
    t.mock.timers.reset();
  }
});

limited('background use of a forwarded link only tries LAN, and a link of its own starts nothing', async t => {
  const { s, control } = scripted(t);
  s.forwarded = 'tunnel';
  assert.equal(await control.connectDirect('desk', 'background'), true);
  assert.equal((await control.http('desk', 'GET', '/api/sessions', undefined, 1_000, 'background')).status, 200);
  await turn();
  await advance(t, 10_000);
  assert.deepEqual(s.calls, ['lan', 'lan']);
  s.physical = 'own';
  for (const discovery of ['user', 'on-demand', 'background'] as const) {
    assert.equal(await control.connectDirect('desk', discovery), true);
    assert.equal((await control.http('desk', 'GET', '/api/sessions', undefined, 1_000, discovery)).status, 200);
  }
  await turn();
  await advance(t, 10_000);
  assert.deepEqual(s.calls, ['lan', 'lan']);
  assert.equal(s.tunnels.length, 0);
});

limited('a forward setup request travels only on the channel it names and never closes that link', async t => {
  const { s, control } = scripted(t);
  const body = { type: 'open', tunnelId: randomUUID(), to: 'other-key' } as const;
  const send = (signal = new AbortController().signal) => control.forwardRequest('desk', 'leg', body, signal);
  const unsent = (error: unknown) => error instanceof PeerLinkError && error.reason === 'unsent';
  await assert.rejects(send(), unsent);
  s.forwarded = 'tunnel';
  await assert.rejects(send(), unsent);
  s.physical = 'better';
  await assert.rejects(send(AbortSignal.abort(new Error('early'))), /early/);
  assert.deepEqual(s.exchanges, []);
  assert.deepEqual(await send(), { status: 200 });
  assert.deepEqual(s.exchanges, [{ purpose: 'hello', channel: 'leg', closeOnTimeout: false },
    { purpose: 'application', channel: 'leg', closeOnTimeout: false, method: 'POST', path: PEER_FORWARD_PATH, body }]);
  s.answered = new Promise(() => undefined);
  const abort = new AbortController();
  const pending = send(abort.signal);
  await turn();
  assert.equal(s.exchanges.length, 3);
  abort.abort(new Error('midway'));
  await assert.rejects(pending, /midway/);
});

limited('an open port request travels only on the link it names, forwarded or not, within the short request lifetime, and never closes it', async t => {
  const { s, control } = scripted(t);
  t.mock.method(performance, 'now', () => 0);
  const body = { type: 'open', streamId: randomUUID(), port: 3000 } as const;
  const { signal } = new AbortController();
  s.forwarded = 'tunnel';
  s.physical = 'better';
  s.status = () => 502;
  s.reply = () => ({ error: 'port_forward_refused' });
  assert.deepEqual(await control.portRequest('desk', 'tunnel', body, signal), { status: 502, body: { error: 'port_forward_refused' } });
  s.status = () => 200;
  s.reply = () => ({ ok: true });
  assert.deepEqual(await control.portRequest('desk', 'better', body, signal), { status: 200, body: { ok: true } });
  const application = { purpose: 'application', closeOnTimeout: false, method: 'POST', path: PORT_FORWARD_WIRE, body };
  assert.deepEqual(s.exchanges, [{ purpose: 'hello', channel: 'tunnel', closeOnTimeout: false },
    { ...application, channel: 'tunnel' }, { ...application, channel: 'better' }]);
  // Every wait outlasts the check for silence, which ends with it.
  const open = { ttlMs: TRANSFER_REQUEST_TTL_MS, timeoutMs: 30_000, silentMs: 15_000 };
  assert.deepEqual(s.budgets, [{ ...open, ttlMs: undefined }, open, open]);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  await assert.rejects(control.portRequest('unlisted', 'tunnel', body, signal), (error: unknown) => error instanceof PeerLinkError && error.reason === 'unsent');
  assert.equal(s.exchanges.length, 3);
});

limited('a request of a folder copy keeps its short life, waits minutes for its answer and never closes the link by its own timeout', async t => {
  const { s, control } = scripted(t);
  t.mock.method(performance, 'now', () => 0);
  const { signal } = new AbortController();
  s.forwarded = 'tunnel';
  s.physical = 'better';
  assert.equal((await control.directHttp('desk', TRANSFER_WIRE, { action: 'flush' }, 'tunnel', signal)).status, 200);
  assert.equal((await control.directHttp('desk', TRANSFER_WIRE, { action: 'cancel' })).status, 200);
  assert.deepEqual(s.exchanges.map(({ purpose, channel, closeOnTimeout }) => [purpose, channel, closeOnTimeout]),
    [['hello', 'tunnel', false], ['application', 'tunnel', false], ['application', 'better', false]]);
  const patient = { timeoutMs: 300_000, silentMs: 60_000 };
  assert.deepEqual(s.budgets, [{ ...patient, ttlMs: undefined }, { ...patient, ttlMs: TRANSFER_REQUEST_TTL_MS }, { timeoutMs: 20_000, silentMs: undefined, ttlMs: TRANSFER_REQUEST_TTL_MS }]);
  // The recipient refuses more than 60 s in the request itself.
  assert.deepEqual(s.waits, [{ signedMs: undefined, wait: { repeat: true } }, { signedMs: 15_000, wait: { repeat: true, signal } }, { signedMs: 15_000, wait: undefined }]);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

limited('a handshake that took longer than a request may wait does not stop the copy request behind it', async t => {
  const { s, control } = scripted(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  s.physical = 'own';
  s.welcomed = Promise.resolve().then(() => { now = 40_000; });
  assert.equal((await control.directHttp('desk', TRANSFER_WIRE, {}, 'own', new AbortController().signal)).status, 200);
});

limited('a copy learns what everybody handed to the link it began on', async t => {
  const { s, control } = scripted(t);
  s.physical = 'better';
  assert.deepEqual([control.handedOver('desk', 'tunnel'), control.handedOver('Desk', 'better'), control.handedOver('desk', 'gone')], [7, 8, null]);
});

limited('a copy request and an ordinary one do not share a handshake, whose waits differ', async t => {
  t.mock.method(performance, 'now', () => 0); // The time that is left is compared to the millisecond.
  const { s, control } = scripted(t);
  s.physical = 'own';
  s.welcomed = new Promise(() => {});
  const { signal } = new AbortController();
  for (const request of [() => control.directHttp('desk', TRANSFER_WIRE, {}, 'own', signal), () => control.directHttp('desk', TRANSFER_WIRE, {}, 'own', signal),
    () => control.directHttp('desk', TRANSFER_WIRE, {}), () => control.directHttp('desk', PROJECT_DIRECTORY, {})]) void request().catch(() => {});
  await turn();
  assert.deepEqual(s.budgets.map(({ timeoutMs, silentMs }) => [timeoutMs, silentMs]).sort(), [[15_000, undefined], [300_000, 60_000]]);
});

limited('a copy request refused as expired is signed again while the link is slow, for five minutes, and once when the refusal came quickly', async t => {
  for (const [name, waitsMs, sent] of [['slow', 50_000, 6], ['quick', 5_000, 2], ['just within its life', 19_999, 2], ['just after it', 20_000, 15]] as const) {
    const { s, control } = scripted(t);
    let now = 0;
    const clock = t.mock.method(performance, 'now', () => now);
    s.physical = 'own';
    s.status = () => 403;
    s.reply = () => { now += waitsMs; return { error: 'expired', code: 'expired', outcomeUnknown: false }; };
    assert.equal((await control.directHttp('desk', TRANSFER_WIRE, {}, 'own', new AbortController().signal)).status, 403);
    assert.equal(s.exchanges.length - 1, sent, name);
    clock.mock.restore();
  }
});

limited('a copy request with any other answer, or none, is sent once', async t => {
  for (const [status, code] of [[500, 'expired'], [403, 'permission_denied'], [400, undefined], [200, 'expired']] as const) {
    const { s, control } = scripted(t);
    s.physical = 'own';
    s.status = () => status;
    s.reply = () => ({ code });
    assert.equal((await control.directHttp('desk', TRANSFER_WIRE, {}, 'own', new AbortController().signal)).status, status);
    assert.equal(s.exchanges.length, 2);
  }
  const { s, control } = scripted(t);
  s.physical = 'own';
  s.answered = Promise.reject(new PeerLinkError('lost'));
  await assert.rejects(control.directHttp('desk', TRANSFER_WIRE, {}, 'own', new AbortController().signal), (error: unknown) => error instanceof PeerLinkError && error.reason === 'lost');
  assert.equal(s.exchanges.length, 2);
});

limited('an abort ends the wait of a copy request at once, also during the handshake', async t => {
  for (const waits of ['welcomed', 'answered'] as const) {
    const { s, control } = scripted(t);
    s.physical = 'own';
    s[waits] = new Promise(() => {});
    const abort = new AbortController();
    const asked = assert.rejects(control.directHttp('desk', TRANSFER_WIRE, {}, 'own', abort.signal), /stopped/);
    await turn();
    abort.abort(new Error('stopped'));
    await asked;
    assert.equal(s.exchanges.length, waits === 'welcomed' ? 1 : 2);
  }
});

test('a real recipient runs nothing of a copy request that came too late, and each step once when it is signed again', { timeout: 30_000 }, async t => {
  const w = await world();
  const studio = await bridge(t, w, w.studio, w.both), desk = await bridge(t, w, w.desk, w.both);
  const pairId = randomUUID(), channel = peerLinkChannel(desk.bridgeId, pairId);
  const dir = await mkdtemp(join(tmpdir(), 'ftown-transfer-late-'));
  const ran: string[] = [], refused: string[] = [];
  const recipient = new FolderTransfers({ resolve: () => ({ bridgeId: studio.bridgeId, endpoint: studio.endpoint }) } as unknown as PeerControl);
  const serve = async (message: VerifiedApplication): Promise<ApplicationJson> => {
    const { body } = message.application.data as { body: { action: string } };
    ran.push(body.action);
    return { status: 200, body: await recipient.wire(message.principal.endpoint.id, body, channel) as unknown as ApplicationJson };
  };
  let late = false;
  const direct = {
    channel: () => channel, ensure: async () => true,
    sendBinary: async (_id: string, frame: Buffer) => { recipient.binary(studio.endpoint.id, channel, frame); },
    exchange: async (_id: string, packet: SecureEnvelope) => {
      // Every request but the handshake arrives one second after the end of its life, and then once more in time.
      late = packet.purpose === 'application' && !late;
      const before = ran.length;
      Object.assign(desk, { now: () => NOW + (late ? TRANSFER_REQUEST_TTL_MS + 1_000 : 0) });
      const answer = await executeSecurePacket(desk, packet, { transport: 'bridge-link', channel, bridgeId: desk.bridgeId, pairId }, serve);
      if (late) { assert.equal(ran.length, before, 'nothing ran'); refused.push(packet.messageId); }
      return answer;
    },
  } as unknown as PeerDirect;
  const sender = new FolderTransfers(new PeerControl(studio, relay(w, desk, echo), direct));
  t.after(async () => { await sender.close(); await recipient.close(); await rm(dir, { recursive: true, force: true }); });
  const source = join(dir, 'source'), destination = join(dir, 'copy');
  await mkdir(source);
  await writeFile(join(source, 'data'), randomBytes(500_000));
  const { id } = await recipient.local({ action: 'receive', bridge: 'studio', path: destination }) as { id: string };
  await sender.local({ action: 'send', bridge: 'Desk', path: source, id });
  let status: { state: string; error?: string };
  do { await turn(); status = await sender.local({ action: 'status', id }) as typeof status; } while (['connecting', 'copying', 'verifying', 'installing'].includes(status.state));
  assert.equal(status.state, 'installed', status.error);
  assert.deepEqual(await readFile(join(destination, 'data')), await readFile(join(source, 'data')));
  const steps = ran.filter(action => action !== 'status');
  assert.deepEqual([steps[0], steps.at(-1), steps.filter(action => action === 'verify').length, new Set(steps.slice(1, -1))], ['begin-binary', 'verify', 1, new Set(['flush'])]);
  assert.equal(refused.length, ran.length);
});

test('an answer that comes after its request gave up runs nothing and gets no reply', async t => {
  const w = await world();
  const studio = await bridge(t, w, w.studio, w.both), desk = await bridge(t, w, w.desk, w.both);
  const pairId = randomUUID(), [there, here] = [desk, studio].map(end => ({ transport: 'bridge-link' as const, channel: peerLinkChannel(end.bridgeId, pairId), bridgeId: end.bridgeId, pairId }));
  const answers: SecureEnvelope[] = [];
  const peers = new PeerControl(studio, relay(w, desk, echo), { channel: () => there.channel, ensure: async () => true,
    exchange: async (_id, packet) => { const answer = await executeSecurePacket(desk, packet, there, echo); answers.push(answer); return answer; } });
  assert.equal((await peers.http('Desk', 'GET', '/api/sessions')).status, 200);
  for (const answer of answers) await assert.rejects(executeSecurePacket(studio, answer, here, async () => assert.fail('An answer was run')));
});

limited('an open port request aborted before it was sent ends at once and is never sent', async t => {
  const { s, control } = scripted(t);
  const body = { type: 'open', streamId: randomUUID(), port: 3000 } as const;
  s.forwarded = 'tunnel';
  const send = (signal: AbortSignal) => control.portRequest('desk', 'tunnel', body, signal);
  const sent = () => s.exchanges.map(({ purpose }) => purpose);
  await assert.rejects(send(AbortSignal.abort(new Error('early'))), /early/);
  assert.deepEqual(sent(), []);

  const failed = new AbortController();
  s.welcomed = Promise.reject(new PeerLinkError('lost'));
  await assert.rejects(send(failed.signal), (error: unknown) => error instanceof PeerLinkError && error.reason === 'unsent');
  assert.equal(getEventListeners(failed.signal, 'abort').length, 0);
  s.exchanges.length = 0;

  // Two requests share one handshake: ending the first must not take it from the second.
  const welcome = Promise.withResolvers<void>();
  s.welcomed = welcome.promise;
  const waiting = new AbortController();
  const first = send(waiting.signal);
  const second = send(new AbortController().signal);
  waiting.abort(new Error('waiting'));
  await assert.rejects(first, /waiting/);
  assert.equal(getEventListeners(waiting.signal, 'abort').length, 0);
  welcome.resolve();
  assert.equal((await second).status, 200);
  await turn();
  assert.deepEqual(sent(), ['hello', 'application']);

  // With the handshake done, only sealing is left before the request goes out.
  const sealing = new AbortController();
  const third = send(sealing.signal);
  sealing.abort(new Error('sealing'));
  await assert.rejects(third, /sealing/);
  await turn();
  assert.equal(sent().length, 2);
});

limited('an open port request that was sent keeps its answer after an abort, however late the other bridge may give it', async t => {
  const { s, control } = scripted(t);
  s.forwarded = 'tunnel';
  const answer = Promise.withResolvers<void>();
  s.answered = answer.promise;
  const abort = new AbortController();
  const pending = control.portRequest('desk', 'tunnel', { type: 'open', streamId: randomUUID(), port: 3000 }, abort.signal);
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await turn();
  assert.equal(s.exchanges.length, 2);
  assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
  await advance(t, 15_000);
  abort.abort(new Error('gave up'));
  await advance(t, 9_000);
  assert.equal(settled, false);
  answer.resolve();
  assert.equal((await pending).status, 200);
});

limited('port forward requests cannot be sent as ordinary requests to another bridge', async t => {
  const { s, control } = scripted(t);
  s.physical = 'own';
  for (const query of ['', '?x=1']) {
    await assert.rejects(control.http('desk', 'POST', PORT_FORWARD_LOCAL + query, {}), { status: 400, message: 'Port forwards are managed on this computer only' });
    await assert.rejects(control.http('desk', 'POST', PORT_FORWARD_WIRE + query, {}), { status: 400, message: 'Cross-bridge requests cannot be chained' });
  }
  assert.deepEqual(s.exchanges, []);
});

limited('introductions travel only on a pinned link of its own, never through a forwarded one', async t => {
  const { s, control } = scripted(t);
  const message = { offer: { expiresAt: NOW + MINUTE } } as Introduction;
  const introduce = () => control.directRendezvous('desk-key', message, new AbortController().signal);
  s.forwarded = 'tunnel';
  s.pins = { desk: 'pinned-pq-tls' };
  assert.equal(await introduce(), null);
  // The tunnel's pin does not vouch for the link beside it.
  s.physical = 'own';
  s.pins = { desk: 'hybrid-tls' };
  assert.equal(await introduce(), null);
  assert.deepEqual(s.exchanges, []);
  s.pins = { desk: 'pinned-pq-tls' };
  assert.deepEqual(await introduce(), { sdp: 'answer' });
  assert.deepEqual(s.exchanges.map(({ channel, path }) => [channel, path]), [['own', undefined], ['own', PEER_RENDEZVOUS_PATH]]);
});

limited('the list names the forwarding bridge only for a forwarded link', async t => {
  const { s, control } = scripted(t);
  s.forwarded = 'tunnel';
  const [desk, helper] = await control.list();
  assert.deepEqual([desk.network, desk.via, desk.direct], ['forwarded', 'helper', true]);
  assert.equal('via' in helper, false);
  s.physical = 'own';
  const [own] = await control.list();
  assert.equal(own.network, 'webrtc');
  assert.equal('via' in own, false);
});

limited('a request or frame pinned to a channel stays on it when a better link is open', async t => {
  const { s, control } = scripted(t);
  s.forwarded = 'tunnel';
  s.physical = 'better';
  const { signal } = new AbortController();
  const frame = Buffer.from('frame');
  assert.equal((await control.directHttp('desk', TRANSFER_WIRE, {}, 'tunnel')).status, 200);
  assert.equal((await control.directHttp('desk', TRANSFER_WIRE, {})).status, 200);
  assert.deepEqual(s.exchanges.map(({ purpose, channel }) => [purpose, channel]), [['hello', 'tunnel'], ['application', 'tunnel'], ['application', 'better']]);
  await control.sendBinary('desk', frame, signal, 'tunnel');
  await control.sendBinary('desk', frame, signal);
  assert.deepEqual(s.frames, [['desk', frame, signal, 'tunnel'], ['desk', frame, signal]]);
});

limited('a request replaces a running attempt that cannot forward, and the dials underneath are left to coalesce', async t => {
  for (const discovery of ['on-demand', 'user'] as const) {
    const { s, control } = scripted(t);
    const dials: ((ok: boolean) => void)[] = [];
    s.direct = () => new Promise(resolve => { dials.push(resolve); });
    const tunnel = Promise.withResolvers<boolean>();
    s.forward = () => tunnel.promise;
    // This attempt only looks for a better link than the forwarded one it began beside, which then closes.
    s.forwarded = 'first';
    assert.equal(await control.connectDirect('desk'), true);
    await turn();
    s.forwarded = null;
    const demand = [control.connectDirect('desk', discovery), control.connectDirect('desk', 'user'), control.connectDirect('desk')];
    await turn();
    assert.deepEqual(s.calls, ['lan', 'direct on-demand', 'lan', `direct ${discovery}`]);
    await advance(t, 4_000);
    assert.equal(s.tunnels.length, 1);
    // The end of the replaced attempt neither forgets its successor nor speaks for it.
    dials[0](false);
    await turn();
    demand.push(control.connectDirect('desk', 'user'));
    await turn();
    assert.equal(dials.length, 2);
    s.forwarded = 'second';
    tunnel.resolve(true);
    assert.deepEqual(await Promise.all(demand), [true, true, true, true]);
    assert.equal(s.tunnels.length, 1);
    s.forwarded = null;
    assert.equal(control.connectionError('desk'), 'No data connection to Desk.');
    t.mock.timers.reset();
  }
});

limited('a user request forwards again when the forwarding of a running attempt has already failed', async t => {
  const { s, control } = scripted(t);
  s.direct = never;
  void control.connectDirect('desk');
  await turn();
  void control.connectDirect('desk', 'user');
  await advance(t, 4_000);
  assert.equal(s.tunnels.length, 1, 'joined while the attempt could still forward');
  s.forward = async () => { s.forwarded = 'tunnel'; return true; };
  const user = control.connectDirect('desk', 'user');
  await turn();
  await advance(t, 4_000);
  assert.equal(await user, true);
  assert.equal(s.tunnels.length, 2);
});

limited('a timer dials directly like a request but never forwards', async t => {
  const { s, control } = scripted(t);
  assert.equal(await control.connectDirect('desk', 'timer'), false);
  await assert.rejects(control.http('desk', 'GET', '/api/sessions', undefined, 1_000, 'timer'), { status: 503 });
  assert.deepEqual([...new Set(s.calls)], ['lan', 'direct on-demand']);
  s.direct = never;
  void control.connectDirect('desk', 'timer');
  await turn();
  await advance(t, 10_000);
  assert.equal(s.tunnels.length, 0);
});

limited('queued work goes over LAN or a tunnel, under the backoff and never through hosted signaling', async t => {
  t.mock.method(console, 'log', () => {});
  const { s, control, ended } = scripted(t);
  assert.equal(await control.connectDirect('desk', 'queued'), false);
  assert.deepEqual([s.calls, s.tunnels.length], [['lan'], 1], 'at once: there is no direct attempt to wait for');
  await assert.rejects(control.http('desk', 'POST', '/api/x', {}, 1_000, 'queued'), { status: 503 });
  assert.equal(s.tunnels.length, 1, 'held back');
  assert.equal(s.last, undefined, 'it says nothing about direct dialing');
  await advance(t, MINUTE);
  ended('refused');
  assert.equal(await control.connectDirect('desk', 'queued'), false);
  assert.equal(s.tunnels.length, 1, 'never around a refusal');
  s.last = undefined;
  s.forward = async () => { s.forwarded = 'tunnel'; return true; };
  assert.equal(await control.connectDirect('desk', 'queued'), true);
  assert.equal(await control.connectDirect('desk', 'queued'), true);
  await turn();
  assert.equal(s.tunnels.length, 2);
  assert.deepEqual([...new Set(s.calls)], ['lan']);

  t.mock.timers.reset();
  const relayed = scripted(t, { rendezvous: false });
  relayed.s.relay = 'relay';
  assert.equal(await relayed.control.connectDirect('desk', 'queued'), false);
  assert.deepEqual([relayed.s.calls, relayed.s.tunnels.length], [['lan', 'direct background'], 1], 'without a workspace rendezvous it dials like a background refresh');
});

limited('a request dials for itself beside queued work', async t => {
  const { s, control } = scripted(t);
  const tunnel = Promise.withResolvers<boolean>();
  s.forward = () => tunnel.promise;
  const waiting = control.connectDirect('desk', 'queued');
  await turn();
  const request = control.connectDirect('desk');
  await turn();
  assert.deepEqual(s.calls, ['lan', 'lan', 'direct on-demand']);
  tunnel.resolve(false);
  assert.deepEqual(await Promise.all([waiting, request]), [false, false]);
});

limited('a periodic task that succeeded over a forwarded link is done there; a failed one is retried after a growing delay', async t => {
  const { s, control } = scripted(t);
  const take = (task: string, queued?: boolean) => control.periodicTurn('desk', task, queued);
  assert.ok(take('a') && take('a'), 'no link: nothing to keep open');
  s.forwarded = 'first';
  for (const minutes of [1, 2, 4, 8, 15, 15]) {
    assert.ok(take('a'));
    await advance(t, minutes * MINUTE - 1);
    assert.equal(take('a'), null, `not again within ${minutes} min`);
    await advance(t, 1);
  }
  take('a')!();
  take('b')!();
  await advance(t, 60 * MINUTE);
  assert.deepEqual([take('a'), take('b')], [null, null]);
  s.physical = 'own';
  assert.ok(take('a') && take('a'));
  Object.assign(s, { physical: null, forwarded: 'second' });
  assert.ok(take('a'), 'another link starts over');
  await advance(t, MINUTE);
  assert.ok(take('a'));

  // Queued work that got through may be followed by more, at once.
  take('queue', true)!();
  assert.ok(take('queue', true));
  assert.equal(take('queue', true), null);
});

limited('failed forwarding backs off for requests from 1 to 10 minutes, once logged per step; user requests skip it', async t => {
  const log = t.mock.method(console, 'log', () => {}).mock;
  const { s, control } = scripted(t);
  for (const minutes of [1, 2, 4, 8, 10, 10]) {
    const [asked, logged] = [s.tunnels.length, log.callCount()];
    assert.equal(await control.connectDirect('desk'), false);
    assert.equal(s.tunnels.length, asked + 1);
    assert.equal(log.callCount(), logged + 1);
    await advance(t, minutes * MINUTE - 1);
    assert.equal(await control.connectDirect('desk'), false);
    assert.equal(s.tunnels.length, asked + 1, `still held after ${minutes} min less 1 ms`);
    await advance(t, 1);
  }
  // Neither end of a user request moves the step.
  assert.equal(await control.connectDirect('desk'), false);
  const [asked, logged] = [s.tunnels.length, log.callCount()];
  for (const _ of [1, 2]) assert.equal(await control.connectDirect('desk', 'user'), false);
  assert.equal(s.tunnels.length, asked + 2);
  await advance(t, 10 * MINUTE);
  assert.equal(await control.connectDirect('desk'), false);
  assert.equal(s.tunnels.length, asked + 3);
  assert.equal(log.callCount(), logged + 1);
  assert.equal(log.calls.at(-1)?.arguments[0], '[Peers] No other bridge could forward to Desk');
});

limited('the forwarding backoff ends when any link to the peer opens or the network changes', async t => {
  t.mock.method(console, 'log', () => {});
  const { s, control } = scripted(t);
  const tried = async () => { const before = s.tunnels.length; await control.connectDirect('desk'); return s.tunnels.length > before; };
  assert.deepEqual([await tried(), await tried()], [true, false]);
  control.linkOpened('helper');
  assert.equal(await tried(), false, 'a link to another peer says nothing');
  control.linkOpened('desk');
  assert.equal(control.connectionError('desk'), 'No data connection to Desk.');
  assert.deepEqual([await tried(), await tried()], [true, false]);
  await advance(t, MINUTE - 1);
  assert.equal(await tried(), false, 'the step starts again at 1 minute');
  await advance(t, 1);
  assert.deepEqual([await tried(), await tried()], [true, false]);
  t.mock.timers.setTime(NOW - 60 * MINUTE);
  assert.deepEqual([await tried(), await tried()], [true, false], 'a clock set back does not prolong it');
  s.network = 'office';
  assert.deepEqual([await tried(), await tried()], [true, false]);
  await advance(t, MINUTE);
  assert.equal(await tried(), true, 'and after a network change');
});

limited('without a bridge to ask, or when a refusal ends the setup, forwarding is not held back', async t => {
  const { s, control, ended, untilAborted } = scripted(t);
  s.pins = {};
  assert.equal(await control.connectDirect('desk'), false);
  s.pins = { helper: 'pinned-pq-tls' };
  s.forward = untilAborted;
  const dial = Promise.withResolvers<boolean>();
  s.direct = () => dial.promise;
  const refused = control.connectDirect('desk');
  await turn();
  await advance(t, 4_000);
  assert.equal(s.tunnels.length, 1);
  dial.resolve(ended('refused'));
  assert.equal(await refused, false);
  await advance(t, 10 * MINUTE);
  Object.assign(s, { direct: async () => false, forward: async () => false });
  assert.equal(await control.connectDirect('desk'), false);
  assert.equal(s.tunnels.length, 2);
});

limited('a link the peer opened meanwhile makes forwarding needless', async t => {
  for (const kind of ['physical', 'forwarded'] as const) {
    const { s, control } = scripted(t);
    s.direct = never;
    const user = control.connectDirect('desk', 'user');
    await turn();
    await advance(t, 2_000);
    s[kind] = 'inbound';
    await advance(t, 2_000);
    assert.equal(await user, true);
    assert.equal(s.tunnels.length, 0);
    t.mock.timers.reset();
  }
});

limited('the instruction timer dials directly, opens no tunnel and syncs once over a forwarded link', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ftown-sync-timer-')), oldHome = process.env.HOME;
  process.env.HOME = home;
  await mkdir(join(home, '.ftown'));
  await writeFile(join(home, '.ftown', 'global.md'), 'Guidance');
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    await rm(home, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOW });
  const { s, control } = scripted(t, { roster: ['desk'] });
  s.pins = { desk: 'pinned-pq-tls' };
  const api = new LocalApiServer();
  api.setPeerControl(control);
  api.startInstructionSync('ahead');
  const synced = () => s.exchanges.filter(call => call.path === INSTRUCTIONS_SYNC).map(call => call.channel);
  const tick = async () => { t.mock.timers.tick(30_000); for (let i = 0; i < 5; i++) await turn(); };
  await tick();
  assert.deepEqual([s.calls, s.tunnels, synced()], [['lan', 'direct on-demand'], [], []]);
  s.forwarded = 'first';
  await tick(); await tick();
  assert.deepEqual(synced(), ['first'], 'a failed sync waits');
  s.reply = () => ({ text: 'Guidance', version: NOW });
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(synced(), ['first', 'first'], 'and one that worked is not repeated');
  s.forwarded = 'second';
  await tick(); await tick();
  assert.deepEqual(synced(), ['first', 'first', 'second']);
  s.physical = 'own';
  await tick(); await tick();
  assert.deepEqual(synced(), ['first', 'first', 'second', 'own', 'own']);
});

limited('the sweep opens a tunnel to the manager of a waiting question, gives it time, and opens none without a question', async t => {
  t.mock.method(console, 'log', () => {});
  const { s, control } = scripted(t);
  const api = new LocalApiServer();
  api.setPeerControl(control);
  api.setSecurity({ bridgeId: 'self' } as BridgeSecurityService, { protocolVersion: 1, ownerId: 'o', bridgeId: 'self', endpoint: {} as never, relayUserId: 'o' }, async () => null);
  (api as unknown as { store: unknown }).store = {};
  let running = true, waiting = false;
  s.reply = path => path.endsWith('/running?for=manager-check') ? { running } : { session: { id: 'boss', bridgeId: 'desk', name: 'Boss', status: 'running', shellType: 'claude' } };
  const item = { id: 'q', route: 'parent', routedTo: 'boss' } as never;
  const failures = new Map();
  const sweep = async () => (await escalateOrphanedParentItems({
    failures,
    listSessions: async () => [{ id: 'kid', bridgeId: 'self', parentSessionId: 'boss', parentBridgeId: 'desk' } as never],
    remoteParentRunning: child => api.managerStillAnswers(child),
    attention: { listRouted: async () => waiting ? [item] : [], setRoute: async () => ({ route: 'human' }) as never },
  })).length;
  // LAN takes its 4 s and direct never ends, so the tunnel opens after 8 s.
  s.direct = never;
  s.forward = async () => { s.forwarded = 'tunnel'; return true; };
  const slow = async () => {
    const lan = Promise.withResolvers<boolean>();
    s.lan = () => lan.promise;
    const escalated = sweep();
    await turn(); await advance(t, 4_000);
    lan.resolve(false);
    await turn(); await advance(t, 4_000);
    return escalated;
  };
  assert.equal(await slow(), 0);
  assert.deepEqual([s.calls, s.tunnels.length], [[], 0], 'no question: no dial');
  waiting = true;
  assert.equal(await slow(), 0, 'a busy manager keeps its question');
  assert.equal(s.tunnels.length, 1);
  running = false;
  assert.equal(await sweep(), 1, 'a stopped manager is noticed over the open tunnel');

  // Out of reach: each sweep gives up in bounded time, and only the second in a row gives the question to the human.
  s.forwarded = null;
  await advance(t, 0);
  s.lan = never;
  for (const escalated of [0, 1]) {
    const out = sweep();
    await turn(); await advance(t, 15_000);
    assert.equal(await out, escalated);
  }
});

limited('the sweep tells a manager its bridge reports gone from one it could not ask, and respects the forwarding backoff', async t => {
  t.mock.method(console, 'log', () => {});
  const { s, control } = scripted(t);
  const api = new LocalApiServer();
  api.setPeerControl(control);
  (api as unknown as { store: unknown }).store = {};
  const child = { id: 'kid', bridgeId: 'self', parentSessionId: 'boss', parentBridgeId: 'desk' } as never;
  const ask = () => api.managerStillAnswers(child);
  assert.deepEqual([await ask(), await ask()], ['unreachable', 'held']);
  assert.equal(s.tunnels.length, 1);
  await advance(t, MINUTE);
  assert.deepEqual([await ask(), await ask(), s.tunnels.length], ['unreachable', 'held', 2]);
  s.forwarded = 'tunnel';
  const boss = { session: { id: 'boss', bridgeId: 'desk', name: 'Boss', status: 'running', shellType: 'claude' } };
  const answer = (session: [number, unknown], running: [number, unknown] = [200, { running: true }]) => {
    s.reply = path => (path.endsWith('/running?for=manager-check') ? running : session)[1];
    s.status = path => (path.endsWith('/running?for=manager-check') ? running : session)[0];
  };
  for (const [session, running, expected] of [
    [[200, boss], [200, { running: true }], true],
    [[200, boss], [200, { running: false }], false],
    [[200, boss], [404, {}], false],
    [[200, boss], [503, {}], 'unreachable'],
    [[404, {}], [200, { running: true }], false],
    [[200, { session: { ...boss.session, status: 'completed' } }], [200, { running: true }], false],
    [[503, {}], [200, { running: true }], 'unreachable'],
  ] as [[number, unknown], [number, unknown], boolean | string][]) {
    answer(session, running);
    assert.equal(await ask(), expected, JSON.stringify([session, running]));
  }
});

limited('requests and timers dial for themselves beside a background attempt even when they cannot forward', async t => {
  t.mock.method(console, 'log', () => {});
  for (const discovery of ['on-demand', 'timer'] as const) {
    const { s, control } = scripted(t, { rendezvous: false });
    s.relay = 'relay';
    await control.connectDirect('desk');
    s.calls.length = 0;
    s.direct = never;
    void control.connectDirect('desk', 'background');
    await turn();
    void control.connectDirect('desk', discovery);
    void control.connectDirect('desk', discovery);
    await turn();
    assert.deepEqual(s.calls, ['lan', 'direct background', 'lan', 'direct on-demand']);
    t.mock.timers.reset();
  }
});
