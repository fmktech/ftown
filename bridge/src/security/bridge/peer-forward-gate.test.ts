import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { generateEndpoint, seal } from '../crypto.js';
import type { LedgerBridge } from '../ledger/protocol.js';
import type { ApprovedEndpoint, EndpointIdentity, InboundTransportContext, SecureApplication, SecureTransport } from '../protocol.js';
import { PEER_FORWARD_PATH, PEER_RENDEZVOUS_PATH, peerRouteChannel } from '../../protocol/peer-routing.js';
import { bridge, NOW, world } from '../../peer-fixtures.test.js';
import { BridgeSecurityService } from './security.js';

const bridgeId = 'desk';
const pairId = 'pair';
const code = (value: string) => ({ code: value });

function post(path: string, requestId = randomUUID()): SecureApplication {
  return { type: 'application', mcp: null, route: { kind: 'http', method: 'POST', requestId, path }, data: {} };
}

function envelope(sender: EndpointIdentity, receiver: BridgeSecurityService, route: InboundTransportContext, application?: SecureApplication, now = Date.now()) {
  return seal(sender, receiver.endpoint, { type: 'ftown_encrypted', version: 1, senderId: sender.endpoint.id, recipientId: receiver.endpoint.id,
    ownerId: sender.endpoint.ownerId, bridgeId: receiver.bridgeId, channel: route.channel, purpose: application ? 'application' : 'hello',
    messageId: application?.route.kind === 'http' ? application.route.requestId : randomUUID(),
    createdAt: now, expiresAt: now + 60_000, receiverEpoch: application ? receiver.receiverEpoch : null },
  Buffer.from(JSON.stringify(application ?? { type: 'hello', challenge: randomUUID() })));
}

/** A route on the given transport with the channel the service expects for it. */
function route(transport: SecureTransport, extra: Partial<InboundTransportContext> = {}): InboundTransportContext {
  const channel = transport === 'local-http' ? `local-http:${bridgeId}`
    : transport === 'local-events' ? `local-events:${bridgeId}`
      : transport === 'cloud' ? 'commands:rpc#workspace'
        : transport === 'peer-hop' ? peerRouteChannel(pairId, bridgeId)
          : `direct:${transport}:${bridgeId}:${pairId}`;
  const pair = transport === 'local-http' || transport === 'local-events' || transport === 'cloud' ? null : pairId;
  return { bridgeId, pairId: pair, transport, channel, ...extra };
}

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ftown-peer-forward-gate-'));
  const ownerId = randomBytes(32).toString('base64url');
  const identity = await generateEndpoint(ownerId, 'bridge');
  const members = new Map<string, ApprovedEndpoint>();
  const peers = new Map<string, LedgerBridge>();
  const workspace = {
    approvedEndpoint: (id: string) => members.get(id) ?? null,
    peerBridges: () => [...peers.values()],
    allowRoute: (id: string, transportRoute: InboundTransportContext) => peers.has(id) || transportRoute.authenticatedEndpointId !== undefined,
  };
  const security = new BridgeSecurityService(identity, bridgeId, dataDir, { relayUserId: ownerId, workspace });
  t.after(async () => { await security.close(); await rm(dataDir, { recursive: true, force: true }); });
  async function addPeer() {
    const member = await generateEndpoint(ownerId, 'bridge');
    members.set(member.endpoint.id, { endpoint: member.endpoint, label: 'Peer', permissions: ['read', 'control'],
      approvedAt: new Date(0).toISOString(), expiresAt: null, grantId: null });
    peers.set(member.endpoint.id, { bridgeId: 'studio', endpoint: member.endpoint, authPublicKey: member.endpoint.publicKey, label: 'Studio', approvedAt: 0 });
    return member;
  }
  async function addBrowser() {
    const browser = await generateEndpoint(ownerId, 'browser');
    members.set(browser.endpoint.id, { endpoint: browser.endpoint, label: 'Browser', permissions: ['read', 'control'],
      approvedAt: new Date(0).toISOString(), expiresAt: null, grantId: null });
    return browser;
  }
  return { security, addPeer, addBrowser };
}

test('POST peer forward is refused on every transport that is not an authenticated, physical bridge link', async t => {
  const f = await fixture(t);
  const peer = await f.addPeer();
  // A peer-hop frame only carries browser traffic, so the sender there is a paired browser.
  const browser = await f.addBrowser();
  // Each sender is authenticated where the transport allows it, so only the transport itself can be the reason.
  const authenticated = { authenticatedEndpointId: peer.endpoint.id };
  const refused: Array<[SecureTransport, Partial<InboundTransportContext>, EndpointIdentity]> = [
    ['cloud', authenticated, peer],
    ['local-http', authenticated, peer],
    ['local-events', authenticated, peer],
    ['webrtc', authenticated, peer],
    ['loopback-ws', authenticated, peer],
    ['peer-hop', { authenticatedEndpointId: browser.endpoint.id }, browser],
    ['bridge-link', {}, peer],
    ['bridge-link', { ...authenticated, forwarded: true }, peer],
  ];
  for (const [transport, extra, sender] of refused) {
    const transportRoute = route(transport, extra);
    const packet = await envelope(sender, f.security, transportRoute, post(PEER_FORWARD_PATH));
    await assert.rejects(f.security.acceptApplication(packet, transportRoute), code('wrong_context'), `${transport} ${JSON.stringify(extra)}`);
  }
});

test('POST peer forward is admitted only on an authenticated bridge link without the forwarded flag', async t => {
  const f = await fixture(t);
  const peer = await f.addPeer();
  const authenticated = route('bridge-link', { authenticatedEndpointId: peer.endpoint.id });
  await f.security.handleHandshake(await envelope(peer, f.security, authenticated), authenticated);
  const packet = await envelope(peer, f.security, authenticated, post(PEER_FORWARD_PATH));
  const admitted = await f.security.acceptApplication(packet, authenticated);
  assert.equal(admitted.principal.endpoint.id, peer.endpoint.id);
  assert.equal(admitted.application.route.kind === 'http' && admitted.application.route.path, PEER_FORWARD_PATH);
});

test('a signed account, whose bridges may link without a pin, still refuses peer forward on an unpinned link', async t => {
  const w = await world();
  const desk = await bridge(t, w, w.desk, w.both);
  const channel = `direct:bridge-link:${desk.bridgeId}:${pairId}`;
  const unpinned: InboundTransportContext = { transport: 'bridge-link', channel, bridgeId: desk.bridgeId, pairId };
  const send = async (over: InboundTransportContext, path: string) =>
    desk.acceptApplication(await envelope(w.studio.identity, desk, over, post(path), NOW), over);
  await desk.handleHandshake(await envelope(w.studio.identity, desk, unpinned, undefined, NOW), unpinned);
  assert.equal((await send(unpinned, '/api/peers/link')).principal.endpoint.id, w.studio.identity.endpoint.id);
  await assert.rejects(send(unpinned, PEER_FORWARD_PATH), code('wrong_context'));
  const pinned = { ...unpinned, authenticatedEndpointId: w.studio.identity.endpoint.id };
  assert.equal((await send(pinned, PEER_FORWARD_PATH)).principal.endpoint.id, w.studio.identity.endpoint.id);
});

test('peer rendezvous is refused over a forwarded bridge link and admitted over a direct one', async t => {
  const f = await fixture(t);
  const peer = await f.addPeer();
  const forwarded = route('bridge-link', { authenticatedEndpointId: peer.endpoint.id, forwarded: true });
  const packet = await envelope(peer, f.security, forwarded, post(PEER_RENDEZVOUS_PATH));
  await assert.rejects(f.security.acceptApplication(packet, forwarded), code('wrong_context'));

  const direct = route('bridge-link', { authenticatedEndpointId: peer.endpoint.id });
  await f.security.handleHandshake(await envelope(peer, f.security, direct), direct);
  const directPacket = await envelope(peer, f.security, direct, post(PEER_RENDEZVOUS_PATH));
  assert.equal((await f.security.acceptApplication(directPacket, direct)).principal.endpoint.id, peer.endpoint.id);
});
