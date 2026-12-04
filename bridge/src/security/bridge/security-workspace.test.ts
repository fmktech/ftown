import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { generateEndpoint, seal } from '../crypto.js';
import type { LedgerBridge } from '../ledger/protocol.js';
import type { ApprovedEndpoint, EndpointIdentity, InboundTransportContext, SecureApplication } from '../protocol.js';
import { executeSecurePacket } from './execute.js';
import { LOCAL_RECOVERY_AUTHORITY } from './policy.js';
import { BridgeSecurityService } from './security.js';

const bridgeId = 'desk';
const pairId = 'pair';
const link: InboundTransportContext = { bridgeId, pairId, transport: 'bridge-link', channel: `direct:bridge-link:${bridgeId}:${pairId}` };
const local: InboundTransportContext = { bridgeId, pairId: null, transport: 'local-http', channel: `local-http:${bridgeId}` };
const events: InboundTransportContext = { bridgeId, pairId: null, transport: 'local-events', channel: `local-events:${bridgeId}` };
const cloud: InboundTransportContext = { bridgeId, pairId: null, transport: 'cloud', channel: 'commands:rpc#workspace' };
const code = (value: string) => ({ code: value });

function http(path = '/api/sessions'): SecureApplication {
  return { type: 'application', mcp: null, route: { kind: 'http', method: 'GET', requestId: randomUUID(), path }, data: {} };
}

function envelope(sender: EndpointIdentity, receiver: BridgeSecurityService, route: InboundTransportContext, application?: SecureApplication) {
  const now = Date.now();
  return seal(sender, receiver.endpoint, { type: 'ftown_encrypted', version: 1, senderId: sender.endpoint.id, recipientId: receiver.endpoint.id,
    ownerId: sender.endpoint.ownerId, bridgeId: receiver.bridgeId, channel: route.channel, purpose: application ? 'application' : 'hello',
    messageId: application?.route.kind === 'http' ? application.route.requestId : randomUUID(),
    createdAt: now, expiresAt: now + 60_000, receiverEpoch: application ? receiver.receiverEpoch : null },
  Buffer.from(JSON.stringify(application ?? { type: 'hello', challenge: randomUUID() })));
}

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ftown-workspace-admission-'));
  const ownerId = randomBytes(32).toString('base64url');
  const identity = await generateEndpoint(ownerId, 'bridge');
  const members = new Map<string, ApprovedEndpoint>();
  const peers = new Map<string, LedgerBridge>();
  const pairedBrowsers = new Set<string>();
  const workspace = {
    approvedEndpoint: (id: string) => members.get(id) ?? null,
    peerBridges: () => [...peers.values()],
    // Exercise the bridge's transport binding separately from the native role's route rule.
    allowRoute: (id: string, route: InboundTransportContext) => peers.has(id)
      || (pairedBrowsers.has(id) ? route.transport === 'local-http' || route.transport === 'local-events' : route.authenticatedEndpointId !== undefined),
  };
  const security = new BridgeSecurityService(identity, bridgeId, dataDir, { relayUserId: ownerId, workspace });
  t.after(async () => { await security.close(); await rm(dataDir, { recursive: true, force: true }); });
  function addMember(member: EndpointIdentity) {
    members.set(member.endpoint.id, { endpoint: member.endpoint, label: 'Member', permissions: ['read', 'control'],
      approvedAt: new Date(0).toISOString(), expiresAt: null, grantId: null });
  }
  async function addPeer() {
    const member = await generateEndpoint(ownerId, 'bridge');
    addMember(member);
    const peer = { bridgeId: 'studio', endpoint: member.endpoint, authPublicKey: member.endpoint.publicKey, label: 'Studio', approvedAt: 0 };
    peers.set(member.endpoint.id, peer);
    return { member, peer };
  }
  return { dataDir, ownerId, identity, security, members, peers, pairedBrowsers, addMember, addPeer };
}

test('workspace admission ignores previous invitations, local grants and identities from another workspace', async t => {
  const f = await fixture(t);
  const legacy = new BridgeSecurityService(f.identity, bridgeId, f.dataDir, { relayUserId: f.ownerId });
  const browser = await generateEndpoint(f.ownerId, 'browser');
  const oldLocal = await generateEndpoint(f.ownerId, 'local-cli');
  const localCli = await generateEndpoint(f.ownerId, 'local-cli');
  const invitation = await legacy.createInvitation(LOCAL_RECOVERY_AUTHORITY, { label: 'Legacy browser' });
  const enrollment = { type: 'enroll' as const, candidate: browser.endpoint, invitationId: invitation.invitationId,
    invitationSecret: invitation.secret, label: browser.endpoint.id };
  await legacy.policy.consumeInvitation(enrollment);
  await legacy.policy.provisionLocalEndpoint(oldLocal.endpoint);
  await legacy.close();
  await f.security.policy.provisionLocalEndpoint(localCli.endpoint);
  await assert.rejects(f.security.policy.principal(localCli.endpoint.id), code('wrong_context'));

  for (const candidate of [browser, oldLocal]) {
    const hello = await envelope(candidate, f.security, local);
    await assert.rejects(f.security.handleHandshake(hello, local), code('approval_required'));
  }
  await assert.rejects(f.security.createInvitation(LOCAL_RECOVERY_AUTHORITY, { label: 'Old flow' }), code('account_managed'));
  await assert.rejects(f.security.policy.consumeInvitation(enrollment), code('account_managed'));

  const foreignOwner = randomBytes(32).toString('base64url');
  const foreignBridge = await generateEndpoint(foreignOwner, 'bridge');
  const foreign = await generateEndpoint(foreignOwner, 'browser');
  const other = new BridgeSecurityService(foreignBridge, bridgeId, f.dataDir, { relayUserId: foreignBridge.endpoint.ownerId });
  t.after(() => other.close());
  const foreignHello = await envelope(foreign, other, local);
  await assert.rejects(f.security.handleHandshake(foreignHello, local), code('approval_required'));

  for (const route of [local, events]) {
    const hello = await envelope(localCli, f.security, route);
    await f.security.handleHandshake(hello, route);
  }
  for (const route of [cloud, link, { ...local, authenticatedEndpointId: localCli.endpoint.id }]) {
    const hello = await envelope(localCli, f.security, route);
    await assert.rejects(f.security.handleHandshake(hello, route), code('wrong_context'));
  }
});

test('workspace bridge-link and native envelopes require the matching authenticated outer endpoint', async t => {
  const f = await fixture(t);
  const { member: bridge } = await f.addPeer();
  const native = await generateEndpoint(f.ownerId, 'browser');
  f.addMember(native);

  for (const [member, route, wrongEndpointId] of [[bridge, link, native.endpoint.id], [native, local, bridge.endpoint.id]] as const) {
    const hello = await envelope(member, f.security, route);
    const packet = await envelope(member, f.security, route, http());
    for (const received of [route, { ...route, authenticatedEndpointId: wrongEndpointId }]) {
      await assert.rejects(f.security.handleHandshake(hello, received), code('wrong_context'));
      await assert.rejects(f.security.acceptApplication(packet, received), code('wrong_context'));
    }
    const authenticated = { ...route, authenticatedEndpointId: member.endpoint.id };
    await f.security.handleHandshake(hello, authenticated);
    assert.equal((await f.security.acceptApplication(packet, authenticated)).principal.endpoint.id, member.endpoint.id);
  }
  const relayHello = await envelope(native, f.security, cloud);
  await assert.rejects(f.security.handleHandshake(relayHello, { ...cloud, authenticatedEndpointId: native.endpoint.id }), code('wrong_context'));
});

test('a queued workspace request rechecks its original route before dispatch', async t => {
  const f = await fixture(t);
  const browser = await generateEndpoint(f.ownerId, 'browser');
  f.addMember(browser);
  f.pairedBrowsers.add(browser.endpoint.id);
  const packet = await envelope(browser, f.security, local, http());
  let dispatched = false;
  await assert.rejects(executeSecurePacket(f.security, packet, local, async () => {
    dispatched = true;
    return null;
  }, async accept => {
    const admitted = await accept();
    f.pairedBrowsers.delete(browser.endpoint.id);
    return admitted;
  }), code('wrong_context'));
  assert.equal(dispatched, false);
});

test('workspace revocation notifies observed endpoints and suppresses outstanding replies', async t => {
  const f = await fixture(t);
  const browser = await generateEndpoint(f.ownerId, 'browser');
  f.addMember(browser);
  f.pairedBrowsers.add(browser.endpoint.id);
  const { peer, member } = await f.addPeer();
  assert.deepEqual(f.security.peerBridges(), [peer]);
  const channel = `direct:bridge-link:${peer.bridgeId}:${pairId}`;
  const challenge = randomUUID();
  const request = await f.security.sealToPeer(peer, 'hello', { type: 'hello', challenge }, channel, randomUUID(), null);
  const now = Date.now();
  const welcome = { type: 'welcome', challenge, receiverEpoch: randomUUID() };
  const peerReply = await seal(member, f.identity.endpoint, { type: 'ftown_encrypted', version: 1, senderId: member.endpoint.id,
    recipientId: f.identity.endpoint.id, ownerId: f.ownerId, bridgeId: peer.bridgeId, channel, purpose: 'welcome',
    messageId: request.messageId, createdAt: now, expiresAt: now + 60_000, receiverEpoch: null }, Buffer.from(JSON.stringify(welcome)));
  assert.deepEqual(await f.security.openFromPeer(peer, peerReply, 'welcome', channel), welcome);
  const revoked: string[] = [];
  f.security.onRevoked(id => revoked.push(id));

  const packet = await envelope(browser, f.security, events, http('/api/browser/events?after=0'));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reply = executeSecurePacket(f.security, packet, events, async () => {
    started.resolve();
    await release.promise;
    return { status: 200, body: { events: ['workspace event'] } };
  });
  const rejected = assert.rejects(reply, code('approval_required'));
  await Promise.race([started.promise, reply]);
  try {
    f.members.delete(browser.endpoint.id);
    f.members.delete(peer.endpoint.id);
    f.peers.delete(peer.endpoint.id);
    f.security.workspaceChanged();
    f.security.workspaceChanged();
    assert.deepEqual(revoked.sort(), [browser.endpoint.id, peer.endpoint.id].sort());
    assert.deepEqual(f.security.peerBridges(), []);
    await assert.rejects(f.security.sealToPeer(peer, 'hello', { type: 'hello', challenge }, channel,
      randomUUID(), null), code('permission_denied'));
    await assert.rejects(f.security.openFromPeer(peer, peerReply, 'welcome', channel), code('permission_denied'));
  } finally { release.resolve(); }
  await rejected;
});
