import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { generateEndpoint, open, seal } from '../security/crypto.js';
import type { ApprovedEndpoint, EndpointIdentity, InboundTransportContext, SecureApplication, SecureEnvelope, VerifiedApplication } from '../security/protocol.js';
import { BridgeSecurityService } from '../security/bridge/security.js';
import { LocalApiServer } from '../local-api-server.js';
import { LoopbackPeerServer } from '../direct-transport/loopback-server.js';
import { DIRECT_PROTOCOL_VERSION, type DirectMessage } from '../direct-transport/contract.js';
import { ENROLLMENT_CAPABILITY_REQUEST } from './pq/enrollment-rpc.js';
import { createBrowserSessionApplication } from './browser-application.js';
import type { SessionContext } from './browser-session.js';
import { waitUntil } from '../wait-until.test.js';

const bridgeId = 'desk';
const localChannel = `local-http:${bridgeId}`;
const eventsChannel = `local-events:${bridgeId}`;

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ftown-browser-application-'));
  const ownerId = randomBytes(32).toString('base64url');
  const identity = await generateEndpoint(ownerId, 'bridge');
  const members = new Map<string, ApprovedEndpoint>();
  // Stand-in for WorkspaceRuntime.allowRoute: the member role may use the gateway's three entry points.
  const workspace = {
    approvedEndpoint: (id: string) => members.get(id) ?? null,
    peerBridges: () => [],
    allowRoute: (id: string, route: InboundTransportContext) => members.has(id)
      && (route.transport === 'local-http' || route.transport === 'local-events' || route.transport === 'loopback-ws'),
  };
  const security = new BridgeSecurityService(identity, bridgeId, dataDir, { relayUserId: ownerId, workspace });
  const addMember = async () => {
    const member = await generateEndpoint(ownerId, 'browser');
    members.set(member.endpoint.id, { endpoint: member.endpoint, label: 'Device', permissions: ['read', 'control'],
      approvedAt: new Date(0).toISOString(), expiresAt: null, grantId: null });
    return member;
  };
  const device = await addMember();
  const other = await addMember();
  const commands: VerifiedApplication[] = [];
  const localApi = new LocalApiServer();
  localApi.setSecurity(security, { protocolVersion: 1, ownerId, bridgeId, endpoint: identity.endpoint, relayUserId: ownerId },
    async message => {
      commands.push(message);
      const route = message.application.route as { requestId: string };
      return { type: 'command_response', response: { requestId: route.requestId, success: true, data: { ok: true } } };
    });
  const inputs: [string, string][] = [];
  const loopback = new LoopbackPeerServer({ security, bridgeId, nonce: 'unused', allowedOrigins: [],
    onInput: (sessionId, data) => inputs.push([sessionId, data]), onResize: () => {}, onAttach: () => 'screen' });
  t.after(async () => { loopback.closeAll(); localApi.stop(); await security.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { ownerId, security, device, other, commands, localApi, loopback, inputs };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function packet(f: Fixture, sender: EndpointIdentity, channel: string, application?: SecureApplication): Promise<SecureEnvelope> {
  const now = Date.now();
  const messageId = application && 'requestId' in application.route ? application.route.requestId : randomUUID();
  return seal(sender, f.security.endpoint, { type: 'ftown_encrypted', version: 1, senderId: sender.endpoint.id, recipientId: f.security.endpoint.id,
    ownerId: sender.endpoint.ownerId, bridgeId, channel, purpose: application ? 'application' : 'hello', messageId,
    createdAt: now, expiresAt: now + 60_000, receiverEpoch: application ? f.security.receiverEpoch : null },
  Buffer.from(JSON.stringify(application ?? { type: 'hello', challenge: randomUUID() })));
}

const command = (): SecureApplication => {
  const requestId = randomUUID();
  return { type: 'application', mcp: null, route: { kind: 'command', requestId, command: 'list_sessions', sessionId: null },
    data: { type: 'list_sessions', requestId, payload: { bridgeId } } };
};
const http = (path: string): SecureApplication => ({ type: 'application', mcp: null,
  route: { kind: 'http', method: 'GET', requestId: randomUUID(), path }, data: {} });

async function opened(f: Fixture, recipient: EndpointIdentity, envelope: unknown, channel: string) {
  const value = envelope as SecureEnvelope;
  return JSON.parse(new TextDecoder().decode(await open(recipient, f.security.endpoint, value,
    { ownerId: f.ownerId, bridgeId, channel, recipientId: recipient.endpoint.id, purpose: value.purpose }))) as { data: Record<string, unknown> };
}

const session = (memberId: string): SessionContext => ({ memberId, accountId: 'account', carrier: 'relay', sessionId: 'session' });

test('the session packet path dispatches only for the endpoint the transport authenticated; the HTTP route is unchanged', async t => {
  const f = await fixture(t);
  const app = createBrowserSessionApplication({ localApi: f.localApi, loopback: f.loopback });
  const signal = new AbortController().signal;
  const device = session(f.device.endpoint.id);

  const refused = { status: 400, body: { error: 'invalid_envelope', code: 'invalid_envelope' } };
  assert.deepEqual(await app.rpc(device, 'envelope', ENROLLMENT_CAPABILITY_REQUEST, signal), refused);
  assert.equal((await app.rpc(device, 'envelope', await packet(f, f.device, localChannel), signal)).status, 200);
  const sent = await packet(f, f.device, localChannel, command());
  const answer = await app.rpc(device, 'envelope', sent, signal);
  assert.equal(answer.status, 200);
  assert.equal(f.commands.length, 1);
  assert.equal(f.commands[0].principal.endpoint.id, f.device.endpoint.id);
  assert.equal((await opened(f, f.device, answer.body, localChannel)).data.type, 'command_response');

  // The same member's packet arriving on another member's authenticated session, and the reverse, are refused.
  assert.deepEqual(await app.rpc(session(f.other.endpoint.id), 'envelope', await packet(f, f.device, localChannel, command()), signal), refused);
  assert.deepEqual(await app.rpc(device, 'envelope', await packet(f, f.other, localChannel), signal), refused);
  assert.deepEqual(await app.rpc(device, 'envelope', await packet(f, f.other, localChannel, command()), signal), refused);
  assert.equal(f.commands.length, 1);

  // HTTP: no authenticated endpoint, so the member's packets still pass the route's existing rules.
  const port = await f.localApi.start(0);
  const post = async (body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/security/envelope`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as unknown };
  };
  assert.equal((await post(await packet(f, f.other, localChannel))).status, 200);
  const viaHttp = await post(await packet(f, f.other, localChannel, command()));
  assert.equal(viaHttp.status, 200);
  assert.equal(f.commands.length, 2);
  assert.equal(f.commands[1].principal.endpoint.id, f.other.endpoint.id);
  assert.deepEqual(await post({ type: 'nonsense' }), refused);
});

test('the session events path accepts only the events long-poll and stops when aborted', async t => {
  const f = await fixture(t);
  const app = createBrowserSessionApplication({ localApi: f.localApi, loopback: f.loopback });
  const device = session(f.device.endpoint.id);
  const idle = new AbortController().signal;
  assert.equal((await app.rpc(device, 'events', await packet(f, f.device, eventsChannel), idle)).status, 200);

  const wrongRoute = await app.rpc(device, 'events', await packet(f, f.device, eventsChannel, http('/api/sessions')), idle);
  assert.equal(wrongRoute.status, 200);
  const sealed = await opened(f, f.device, wrongRoute.body, eventsChannel);
  assert.equal(sealed.data.status, 500);
  assert.equal((sealed.data.body as { error: string }).error, 'outcome_unknown');
  // A command is not an events route either.
  const commandAnswer = await app.rpc(device, 'events', await packet(f, f.device, eventsChannel, command()), idle);
  assert.equal((await opened(f, f.device, commandAnswer.body, eventsChannel)).data.status, 500);
  assert.equal(f.commands.length, 0);

  // A pending page with no new events would wait 20 s; the abort ends it.
  f.localApi.recordPublication('test:channel', { n: 1 });
  const page = await app.rpc(device, 'events', await packet(f, f.device, eventsChannel, http('/api/browser/events?after=0')), idle);
  assert.equal(page.status, 200);
  const events = (await opened(f, f.device, page.body, eventsChannel)).data as { events: unknown[]; cursor: number };
  assert.equal(events.events.length, 1);
  // The last state of each session comes at once, whatever place is named, and without the other news.
  f.localApi.recordPublication('events:s#o', { type: 'hook_event', eventName: 'Stop', data: { last_assistant_message: 'words' }, at: 'then' });
  const recentPage = await app.rpc(device, 'events', await packet(f, f.device, eventsChannel, http('/api/browser/events?after=99&recent=1')), idle);
  assert.deepEqual((await opened(f, f.device, recentPage.body, eventsChannel)).data,
    { events: [{ channel: 'events:s#o', cursor: 2, data: { type: 'hook_event', eventName: 'Stop', data: {}, at: 'then' } }], cursor: 2, reset: false });
  events.cursor = 2;
  const controller = new AbortController();
  const started = performance.now();
  const waiting = app.rpc(device, 'events', await packet(f, f.device, eventsChannel, http(`/api/browser/events?after=${events.cursor}`)), controller.signal);
  setTimeout(() => controller.abort(), 100);
  assert.deepEqual(await waiting, { status: 400, body: { error: 'invalid_envelope', code: 'invalid_envelope' } });
  assert.ok(performance.now() - started < 20_000, 'it waited');
  assert.equal((await app.rpc(device, 'events', await packet(f, f.device, eventsChannel), controller.signal)).status, 400);
});

test('the packet path answers 503 until security is set up', async () => {
  const localApi = new LocalApiServer();
  const app = createBrowserSessionApplication({ localApi, loopback: { acceptSessionSocket: () => null } });
  assert.deepEqual(await app.rpc(session('member'), 'envelope', {}, new AbortController().signal),
    { status: 503, body: { error: 'security_setup_required', code: 'security_setup_required' } });
  localApi.stop();
});

function terminalClient(f: Fixture, sender: EndpointIdentity, pairId: string) {
  const channel = `direct:loopback-ws:${bridgeId}:${pairId}`;
  const received: DirectMessage[] = [];
  let inbound = Promise.resolve();
  let closed = 0;
  const peer = {
    send(data: string) {
      inbound = inbound.then(async () => {
        const value = JSON.parse(data) as SecureEnvelope;
        const body = JSON.parse(new TextDecoder().decode(await open(sender, f.security.endpoint, value,
          { ownerId: f.ownerId, bridgeId, channel, recipientId: sender.endpoint.id, purpose: value.purpose })));
        received.push(value.purpose === 'welcome' ? { kind: 'hello_ack', bridgeId, protocolVersion: DIRECT_PROTOCOL_VERSION } : body.data);
      });
    },
    close() { closed++; },
  };
  const frame = async (message: DirectMessage | null) => {
    const now = Date.now();
    const hello = message === null;
    const body = hello ? { type: 'hello', challenge: randomUUID() } : { type: 'application', mcp: null, data: message,
      route: { kind: 'terminal', sessionId: 'sessionId' in message ? message.sessionId : '', frameType: message.kind, pairId } };
    return JSON.stringify(await seal(sender, f.security.endpoint, { type: 'ftown_encrypted', version: 1, senderId: sender.endpoint.id,
      recipientId: f.security.endpoint.id, ownerId: sender.endpoint.ownerId, bridgeId, channel, purpose: hello ? 'hello' : 'application',
      messageId: randomUUID(), createdAt: now, expiresAt: now + 60_000, receiverEpoch: hello ? null : f.security.receiverEpoch },
    new TextEncoder().encode(JSON.stringify(body))));
  };
  return { peer, received, frame, get closed() { return closed; } };
}

test('a session terminal socket completes the encrypted hello, exchanges frames and cleans up from either side', async t => {
  const f = await fixture(t);
  const app = createBrowserSessionApplication({ localApi: f.localApi, loopback: f.loopback });
  const client = terminalClient(f, f.device, 'pair-1');
  const handle = app.openSocket(session(f.device.endpoint.id), 'pair-1', client.peer);
  assert.ok(handle);
  handle.receive(await client.frame(null));
  await waitUntil(() => client.received.length === 1);
  handle.receive(await client.frame({ kind: 'hello', protocolVersion: DIRECT_PROTOCOL_VERSION } as DirectMessage));
  await waitUntil(() => client.received.length === 2);
  assert.equal(client.received[1].kind, 'hello_ack');
  handle.receive(await client.frame({ kind: 'input', sessionId: 'term', data: 'ls\n' } as DirectMessage));
  await waitUntil(() => f.inputs.length === 1);
  assert.deepEqual(f.inputs, [['term', 'ls\n']]);
  handle.receive(await client.frame({ kind: 'attach', sessionId: 'term' } as DirectMessage));
  await waitUntil(() => client.received.some(message => message.kind === 'screen'));
  f.loopback.sendOutput('term', 'out');
  await waitUntil(() => client.received.some(message => message.kind === 'output'));
  assert.ok(f.loopback.hasAttachedPeers('term'));

  // A second socket on a live pairId is refused, whoever asks.
  assert.equal(app.openSocket(session(f.device.endpoint.id), 'pair-1', terminalClient(f, f.device, 'pair-1').peer), null);
  assert.equal(app.openSocket(session(f.other.endpoint.id), 'pair-1', terminalClient(f, f.other, 'pair-1').peer), null);
  assert.equal(app.openSocket(session(f.device.endpoint.id), 'bad pair', terminalClient(f, f.device, 'x').peer), null);

  // The session closes its side: the peer is gone and the pairId is free again.
  handle.close();
  assert.equal(client.closed, 1);
  assert.equal(f.loopback.hasAttachedPeers('term'), false);
  handle.receive(await client.frame({ kind: 'input', sessionId: 'term', data: 'late' } as DirectMessage));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.inputs.length, 1);

  // The bridge closes its side: the session's peer is told once.
  const again = terminalClient(f, f.device, 'pair-1');
  const second = app.openSocket(session(f.device.endpoint.id), 'pair-1', again.peer);
  assert.ok(second);
  f.loopback.disconnectPeers();
  assert.equal(again.closed, 1);
  second.close();
  assert.equal(again.closed, 1);
});

test('a session terminal socket from another endpoint, or without a hello, is dropped', async t => {
  const f = await fixture(t);
  // Without the encrypted hello the socket is dropped after the hello timeout.
  const silent = terminalClient(f, f.device, 'pair-2');
  assert.ok(f.loopback.acceptSessionSocket('pair-2', f.device.endpoint.id, silent.peer, { helloTimeoutMs: 50 }));
  await waitUntil(() => silent.closed === 1);
  assert.ok(f.loopback.acceptSessionSocket('pair-2', f.device.endpoint.id, terminalClient(f, f.device, 'pair-2').peer));

  // A hello sealed by a different member than the authenticated one is refused by the policy and drops the socket.
  const impostor = terminalClient(f, f.other, 'pair-3');
  const handle = f.loopback.acceptSessionSocket('pair-3', f.device.endpoint.id, impostor.peer);
  assert.ok(handle);
  handle.receive(await impostor.frame(null));
  await waitUntil(() => impostor.closed === 1);
  assert.equal(impostor.received.length, 0);

  // Oversized input drops the socket.
  const big = terminalClient(f, f.device, 'pair-4');
  const bigHandle = f.loopback.acceptSessionSocket('pair-4', f.device.endpoint.id, big.peer);
  assert.ok(bigHandle);
  bigHandle.receive('x'.repeat(450_001));
  assert.equal(big.closed, 1);
});

test('session terminal sockets require workspace mode', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ftown-browser-application-legacy-'));
  const identity = await generateEndpoint(randomBytes(32).toString('base64url'), 'bridge');
  const security = new BridgeSecurityService(identity, bridgeId, dataDir, { relayUserId: 'owner' });
  const loopback = new LoopbackPeerServer({ security, bridgeId, nonce: 'unused', allowedOrigins: [], onInput: () => {}, onResize: () => {}, onAttach: () => '' });
  t.after(async () => { loopback.closeAll(); await security.close(); await rm(dataDir, { recursive: true, force: true }); });
  assert.equal(loopback.acceptSessionSocket('pair', 'member', { send() {}, close() {} }), null);
  const bare = new LoopbackPeerServer({ bridgeId, nonce: 'unused', allowedOrigins: [], onInput: () => {}, onResize: () => {}, onAttach: () => '' });
  assert.equal(bare.acceptSessionSocket('pair', 'member', { send() {}, close() {} }), null);
});
