import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { generateEndpoint, seal } from '../crypto.js';
import type { LedgerBridge } from '../ledger/protocol.js';
import type { ApprovedEndpoint, EndpointIdentity, InboundTransportContext, SecureApplication, SecureTransport } from '../protocol.js';
import { TRANSFER_REQUEST_TTL_MS, TRANSFER_WIRE } from '../../folder-transfer-protocol.js';
import { PORT_FORWARD_LOCAL, PORT_FORWARD_WIRE } from '../../port-forward-protocol.js';
import { peerRouteChannel } from '../../protocol/peer-routing.js';
import { NOW } from '../../peer-fixtures.test.js';
import { classifyHttp } from './permissions.js';
import { BridgeSecurityService } from './security.js';

const bridgeId = 'desk';
const pairId = 'pair';
const code = (value: string) => ({ code: value });
const transports: SecureTransport[] = ['cloud', 'local-http', 'local-events', 'loopback-ws', 'webrtc', 'bridge-link', 'peer-hop'];

/** A route on the given transport with the channel the service expects for it. */
function route(transport: SecureTransport, extra: Partial<InboundTransportContext> = {}): InboundTransportContext {
  const channel = transport === 'local-http' || transport === 'local-events' ? `${transport}:${bridgeId}`
    : transport === 'cloud' ? 'commands:rpc#workspace'
      : transport === 'peer-hop' ? peerRouteChannel(pairId, bridgeId)
        : `direct:${transport}:${bridgeId}:${pairId}`;
  const pair = transport === 'local-http' || transport === 'local-events' || transport === 'cloud' ? null : pairId;
  return { bridgeId, pairId: pair, transport, channel, ...extra };
}

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ftown-port-forward-gate-'));
  const ownerId = randomBytes(32).toString('base64url');
  const identity = await generateEndpoint(ownerId, 'bridge');
  const members = new Map<string, ApprovedEndpoint>();
  const peers: LedgerBridge[] = [];
  // Every member may use every route here, so a refusal comes from the bridge's own rules.
  const workspace = { approvedEndpoint: (id: string) => members.get(id) ?? null, peerBridges: () => peers, allowRoute: () => true };
  const security = new BridgeSecurityService(identity, bridgeId, dataDir, { relayUserId: ownerId, now: () => NOW, workspace });
  t.after(async () => { await security.close(); await rm(dataDir, { recursive: true, force: true }); });

  async function addMember(kind: 'bridge' | 'browser') {
    const member = await generateEndpoint(ownerId, kind);
    members.set(member.endpoint.id, { endpoint: member.endpoint, label: 'Member', permissions: ['read', 'control'],
      approvedAt: new Date(0).toISOString(), expiresAt: null, grantId: null });
    return member;
  }
  const peer = await addMember('bridge');
  peers.push({ bridgeId: 'studio', endpoint: peer.endpoint, authPublicKey: peer.endpoint.publicKey, label: 'Studio', approvedAt: 0 });
  const cli = await generateEndpoint(ownerId, 'local-cli');
  await security.policy.provisionLocalEndpoint(cli.endpoint);

  /** Seals one request; the result delivers that same packet each time. */
  async function send(sender: EndpointIdentity, over: InboundTransportContext, path: string,
    { method = 'POST' as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', ttlMs = TRANSFER_REQUEST_TTL_MS, requestId = randomUUID() as string } = {}) {
    const application: SecureApplication = { type: 'application', mcp: null, route: { kind: 'http', method, requestId, path }, data: {} };
    const packet = await seal(sender, security.endpoint, { type: 'ftown_encrypted', version: 1, senderId: sender.endpoint.id,
      recipientId: security.endpoint.id, ownerId, bridgeId, channel: over.channel, purpose: 'application', messageId: requestId,
      createdAt: NOW, expiresAt: NOW + ttlMs, receiverEpoch: security.receiverEpoch }, Buffer.from(JSON.stringify(application)));
    return () => security.acceptApplication(packet, over);
  }
  const accept = async (...args: Parameters<typeof send>) => (await send(...args))();
  const authenticated = { authenticatedEndpointId: peer.endpoint.id };
  return { peer, cli, addMember, send, accept, direct: route('bridge-link', authenticated), forwarded: route('bridge-link', { ...authenticated, forwarded: true }) };
}

test('both port forward paths are control-class POSTs with no query and no other method', () => {
  for (const [path, operation] of [[PORT_FORWARD_LOCAL, 'port_forward_local'], [PORT_FORWARD_WIRE, 'port_forward_wire']]) {
    assert.deepEqual(classifyHttp('POST', path), { permission: 'control', mutating: true, operation, sessionId: null });
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) assert.throws(() => classifyHttp(method, path), code('permission_denied'), `${method} ${path}`);
    for (const other of [`${path}?x=1`, `${path}/x`]) assert.throws(() => classifyHttp('POST', other), code('permission_denied'), other);
  }
});

test('opening a port is admitted from a bridge on a direct and on a forwarded bridge link', async t => {
  const f = await fixture(t);
  for (const over of [f.direct, f.forwarded]) {
    const admitted = await f.accept(f.peer, over, PORT_FORWARD_WIRE);
    assert.equal(admitted.principal.endpoint.id, f.peer.endpoint.id);
    assert.equal(admitted.application.route.kind === 'http' && admitted.application.route.path, PORT_FORWARD_WIRE);
    await assert.rejects(f.accept(f.peer, over, `${PORT_FORWARD_WIRE}?x=1`), code('permission_denied'));
    await assert.rejects(f.accept(f.peer, over, PORT_FORWARD_WIRE, { method: 'GET' }), code('permission_denied'));
  }
});

test('opening a port is refused on every other transport', async t => {
  const f = await fixture(t);
  const browser = await f.addMember('browser');
  for (const transport of transports.filter(item => item !== 'bridge-link')) {
    // Only a browser can be behind a peer-hop frame.
    const sender = transport === 'peer-hop' ? browser : f.peer;
    const over = route(transport, { authenticatedEndpointId: sender.endpoint.id });
    await assert.rejects(f.accept(sender, over, PORT_FORWARD_WIRE), code('wrong_context'), transport);
  }
  await assert.rejects(f.accept(f.cli, route('local-http'), PORT_FORWARD_WIRE), code('wrong_context'));
});

test('forwards are managed only by the local command line, over local HTTP', async t => {
  const f = await fixture(t);
  const local = route('local-http');
  assert.equal((await f.accept(f.cli, local, PORT_FORWARD_LOCAL)).principal.endpoint.id, f.cli.endpoint.id);
  await assert.rejects(f.accept(f.cli, local, `${PORT_FORWARD_LOCAL}?x=1`), code('permission_denied'));
  await assert.rejects(f.accept(f.cli, local, PORT_FORWARD_LOCAL, { method: 'GET' }), code('permission_denied'));
  await assert.rejects(f.accept(f.cli, route('local-events'), PORT_FORWARD_LOCAL), code('wrong_context'));
  for (const over of [f.direct, f.forwarded]) await assert.rejects(f.accept(f.peer, over, PORT_FORWARD_LOCAL), code('wrong_context'));
  await assert.rejects(f.accept(f.peer, route('local-http', { authenticatedEndpointId: f.peer.endpoint.id }), PORT_FORWARD_LOCAL), code('permission_denied'));
});

test('a browser and a native client are refused on both paths over every transport', async t => {
  const f = await fixture(t);
  const refused = (error: unknown) => ['wrong_context', 'permission_denied'].includes((error as { code: string }).code);
  // A native client is a member whose own TLS connection vouches for it.
  for (const native of [false, true]) {
    const member = await f.addMember('browser');
    const extra = native ? { authenticatedEndpointId: member.endpoint.id } : {};
    assert.equal((await f.accept(member, route('local-http', extra), '/api/sessions', { method: 'GET' })).principal.endpoint.id, member.endpoint.id);
    for (const path of [PORT_FORWARD_WIRE, PORT_FORWARD_LOCAL]) {
      for (const transport of transports) {
        await assert.rejects(f.accept(member, route(transport, extra), path), refused, `${native ? 'native' : 'browser'} ${transport} ${path}`);
      }
    }
  }
});

test('an open request must expire within the short window and is accepted once', async t => {
  const f = await fixture(t);
  await assert.rejects(f.accept(f.peer, f.direct, PORT_FORWARD_WIRE, { ttlMs: TRANSFER_REQUEST_TTL_MS + 1 }), code('expired'));
  const accept = await f.send(f.peer, f.direct, PORT_FORWARD_WIRE);
  await accept();
  await assert.rejects(accept(), code('replayed'));
});

test('open requests share the replay window of folder transfers, not that of control requests', async t => {
  const f = await fixture(t);
  const requestId = randomUUID();
  await f.accept(f.peer, f.direct, PORT_FORWARD_WIRE, { requestId });
  await assert.rejects(f.accept(f.peer, f.direct, TRANSFER_WIRE, { requestId }), code('replayed'));
  await f.accept(f.peer, f.direct, '/api/peers/link', { requestId });
});
