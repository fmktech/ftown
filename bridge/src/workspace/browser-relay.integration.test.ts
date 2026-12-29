import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir, type networkInterfaces } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import jwt from 'jsonwebtoken';
import { cleanup as cleanupRtc, PeerConnection } from 'node-datachannel';
import { freePort } from '../free-port.test.js';
import { connectInOrder, listenForLibraryFault, openDespiteLibraryFault } from '../library-fault.test.js';
import { waitUntil } from '../wait-until.test.js';
import { BROWSER_SESSION_CHANNEL, createBrowserRtcAnswerer } from './browser-rtc.js';
import type { ByteCarrier } from './pq/carrier.js';
import { generateEndpoint } from '../security/crypto.js';
import { createSoftPasskey } from '../security/ledger/testing.js';
import { addAccountCredential, revokeAccountCredential, createSigningKey, exportWorkspaceState, importWorkspaceState, ledgerHooks, readWorkspace, revokeWorkspaceMember, signPq, verifyWorkspaceState } from './authority.js';
import type { BrowserSessionApplication } from './browser-session.js';
import { startBrowserRelay } from './browser-relay.js';
import { approveBridgeGrantRequest, authorizeBrowserDevices, initializeWorkspace, writeBridgeGrantRequest } from './device.js';
import { approveWorkspaceJoin, createWorkspaceInvite } from './enrollment.js';
import { joinNativeWorkspace, nativeLocator, startWorkspaceEnrollmentListener } from './listener.js';
import { connectBrowserSession, connectPairingSession } from './pq/session-client.js';
import { inviteRelayId, inviteRelaySecret } from './pq/relay-identity.js';
import { RelayClient } from './pq/relay-client.js';
import { advanceWorkspaceView } from './pq/ledger-core.js';
import { RelayStreamMux, relayCarrier } from './pq/relay-stream.js';
import { WorkspaceRendezvous } from './rendezvous.js';
import { parseBrokerRequest, relayPairChannel, rendezvousAddress, rendezvousCapabilityDigest, rendezvousNamespace, type BrokerGrant } from './rendezvous-wire.js';
import { swallowingProxy } from './swallowing-proxy.test.js';
import { startWithTest } from '../../../scripts/test-env/with-test.mjs';

const binary = process.env.FTOWN_TEST_CENTRIFUGO_BIN;
const random = () => randomBytes(32).toString('base64url');
const wasmDir = new URL('../../../ui/wasm/ftown-tls/', import.meta.url);
const origin = 'https://workspace.example';
const rpId = 'workspace.example';

test('writer approval, replica sessions and independent live revocation over a real relay', {
  skip: binary ? false : 'Set FTOWN_TEST_CENTRIFUGO_BIN to a Centrifugo 6 binary', timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-browser-relay-'));
  const cleanup: (() => void | Promise<void>)[] = [() => { cleanupRtc(); }];
  listenForLibraryFault();
  t.after(async () => { for (const close of cleanup.reverse()) await close(); await rm(root, { recursive: true, force: true }); });
  const config = JSON.parse(await readFile(new URL('../../../centrifugo/config.json', import.meta.url), 'utf8'));
  const port = await freePort();
  config.http_server = { address: '127.0.0.1', port };
  config.client.token.hmac_secret_key = random();
  const configPath = join(root, 'centrifugo.json');
  await writeFile(configPath, JSON.stringify(config));
  const child = startWithTest(binary!, ['--config', configPath]); child.stdout.resume(); child.stderr.resume();
  cleanup.push(async () => { if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill(); await done; } });
  const url = `ws://127.0.0.1:${port}/connection/websocket`;
  // The replica's line to the relay: it can die without a word.
  const line = await swallowingProxy(port, fn => cleanup.push(fn));
  const lineUrl = `ws://127.0.0.1:${line.port}/connection/websocket`;
  let replicaCard = '127.0.0.1';
  const grants = new Map<string, BrokerGrant | null>();
  let brokerCalls = 0;
  let delayedPeer = '', replicaAddress = '';
  const grantRefused = Promise.withResolvers<void>();
  const tombstone = Promise.withResolvers<void>();
  let receiptAddress: string | undefined;
  const server = createServer(async (req, res) => {
    brokerCalls++;
    const parts = [];
    for await (const part of req) parts.push(part);
    const message = parseBrokerRequest(JSON.parse(Buffer.concat(parts).toString()));
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (message?.type === 'grant') {
      if (message.peer === receiptAddress && message.grant === null) tombstone.resolve();
      grants.set(rendezvousNamespace(message.authority) + ':' + message.peer, message.grant);
      return send(200, { accepted: true });
    }
    if (message?.type !== 'relay') return send(400, {});
    const grant = grants.get(message.namespace + ':' + message.peer);
    if (!grant || grant.expiresAt <= Date.now() || grant.digest !== rendezvousCapabilityDigest(message.secret)) return send(401, {});
    const peers = message.peers;
    if (message.peer === replicaAddress && peers.includes(delayedPeer)) {
      grantRefused.resolve(); return send(401, {});
    }
    for (const peer of peers) {
      const target = grants.get(message.namespace + ':' + peer);
      if (!target || target.expiresAt <= Date.now() || (grant.only && grant.only !== peer) || (target.only && target.only !== message.peer)) return send(401, {});
    }
    const expiresAt = Date.now() + 120_000;
    const sign = (channel?: string) => jwt.sign({ sub: '', exp: Math.floor(expiresAt / 1000), ...(channel ? { channel } : {}) },
      config.client.token.hmac_secret_key, { audience: config.client.token.audience });
    const channels = peers.map(peer => { const channel = relayPairChannel(message.namespace, message.peer, peer);
      return { peer, channel, token: sign(channel) }; });
    send(200, { url: message.peer === replicaAddress ? lineUrl : url, token: sign(), expiresAt, channels });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  cleanup.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const brokerOrigin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const writerDir = join(root, 'writer'), replicaDir = join(root, 'replica'), kit = join(root, 'kit');
  const phrase = 'disposable workspace fixture passphrase';
  const initial = await initializeWorkspace(writerDir, kit, phrase, 'strict', { label: 'Writer' });
  const listener = await startWorkspaceEnrollmentListener(writerDir, { host: '127.0.0.1', port: 0 });
  cleanup.push(() => listener.close());
  const invite = createWorkspaceInvite(writerDir, { role: 'bridge' });
  await joinNativeWorkspace(replicaDir, nativeLocator({ host: '127.0.0.1', port: listener.port, workspaceId: initial.workspaceId,
    fingerprint: invite.writer.certFingerprint! }, invite.inviteId), invite.secret, { label: 'Replica', lanOnly: true,
    onPending: (code, id) => { approveWorkspaceJoin(writerDir, id, code); } });
  const replica = readWorkspace(writerDir)!.members.find(m => m.label === 'Replica')!;
  const state = await authorizeBrowserDevices(writerDir, kit, phrase, { origin, acknowledge: [replica.id] });
  const writer = state.members.find(m => m.id === state.writerId)!;
  const sync = () => importWorkspaceState(replicaDir, exportWorkspaceState(writerDir));
  sync();
  const publisher = new WorkspaceRendezvous({ dataDir: writerDir, snapshot: () => readWorkspace(writerDir)!, memberId: writer.id,
    brokerOrigin, localOnly: false, signingKey: '', linked: () => [], accept: async () => { throw Error(); }, introduce: async () => { throw Error(); } });
  cleanup.push(() => publisher.close());
  const application: BrowserSessionApplication = {
    rpc: async () => ({ status: 200, body: 'response' }),
    openSocket: (_session, _id, peer) => ({ receive: data => peer.send(data), close() {} }),
  };
  const run = (dir: string, memberId: string) => {
    // IPv4 loopback only: on macOS a default dual-stack bind can share a port with another process (see browser-rtc.test.ts).
    const rtc = createBrowserRtcAnswerer({ localOnly: true, bindAddress: '127.0.0.1', onCarrier: (carrier, info) => service.sessions.accept(carrier, { mode: 'session', memberId: info.memberId }) });
    const service = startBrowserRelay({ dataDir: dir, memberId, application: { ...application,
      acceptOffer: (context, id, sdp) => rtc.acceptOffer(context, id, sdp) }, brokerOrigin, refreshMemberGrants: () => publisher.refreshGrants(),
      ...(dir === replicaDir ? { line: { interfaces: () => ({ card: [{ address: replicaCard }] }) as unknown as ReturnType<typeof networkInterfaces>, second: async () => replicaCard } } : {}) });
    const timer = setInterval(service.tick, 50);
    const close = () => { clearInterval(timer); service.close(); rtc.close(); };
    cleanup.push(close); return { close, rtc };
  };
  const writerService = run(writerDir, writer.id);
  const served = run(replicaDir, replica.id);
  assert.equal(brokerCalls, 0);
  const { workspaceId } = state;
  const address = (id: string) => rendezvousAddress(workspaceId, id);
  replicaAddress = address(replica.id);
  const tls = await (await import(new URL('ftown-tls.node.mjs', wasmDir).href)).loadFtownTls(await readFile(new URL('dist/ftown-tls.wasm', wasmDir)));
  const dialled = new Map<string, RelayStreamMux>();
  async function open(id: string, secret: string, target: string) {
    const relay = new RelayClient({ brokerOrigin, fetch, identity: { namespace: state.rendezvousNamespace!, peer: address(id), secret }, peers: [address(target)] });
    cleanup.push(() => relay.close());
    // Wait for the bridge's independently authenticated Centrifugo subscription before initiating TLS.
    const channel = relayPairChannel(state.rendezvousNamespace!, address(id), address(target));
    const deadline = Date.now() + 12_000;
    while (true) {
      const response = await fetch(`http://127.0.0.1:${port}/api/channels`, { method: 'POST', headers: {
        'Content-Type': 'application/json', 'X-API-Key': config.http_api.key }, body: '{}' });
      const body = await response.json() as { result?: { channels: Record<string, unknown> } };
      if (Object.hasOwn(body.result?.channels ?? {}, channel)) break;
      if (Date.now() > deadline) throw new Error('Bridge subscription unavailable');
      await delay(25);
    }
    const [ch] = await relay.connect();
    const mux = new RelayStreamMux({ publish: data => ch.publish(data) });
    ch.onPublication(data => mux.receive(data)); await ch.ready(5000);
    cleanup.push(() => mux.close());
    dialled.set(id, mux);
    return relayCarrier(await mux.openWhenReady());
  }
  const pk = await createSoftPasskey({ origin, rpId });
  const accountId = random();
  let lastInviteSecret: string | undefined;
  async function enroll(first: boolean) {
    const invitation = createWorkspaceInvite(writerDir, { role: 'pq-browser' });
    const secret = inviteRelaySecret(ledgerHooks, invitation.secret);
    const carrier = await open(inviteRelayId(invitation.inviteId), secret, writer.id);
    const pair = await connectPairingSession({ tls, carrier, workspaceId, writer: { memberId: writer.id,
      spkiSha256: createHash('sha256').update(Buffer.from(writer.publicKey, 'base64url')).digest() }, inviteId: invitation.inviteId });
    cleanup.push(() => pair.close());
    const scoped = grants.get(state.rendezvousNamespace + ':' + address(inviteRelayId(invitation.inviteId)));
    assert.equal(scoped?.only, address(writer.id));
    const inviteAddress = address(inviteRelayId(invitation.inviteId));
    for (const [namespace, target] of [[state.rendezvousNamespace!, address(replica.id)], [random(), address(writer.id)]]) {
      const other = new RelayClient({ brokerOrigin, fetch, identity: { namespace, peer: inviteAddress, secret }, peers: [target] });
      await assert.rejects(other.connect(), /refused/);
    }
    if (!first) { receiptAddress = inviteAddress; lastInviteSecret = secret; }
    const key = createSigningKey(), relaySecret = random();
    const { endpoint } = await generateEndpoint(workspaceId, 'browser');
    const credentials = { inviteId: invitation.inviteId, secret: invitation.secret };
    const member = { role: 'pq-browser', id: endpoint.id, label: first ? 'Browser' : 'App', endpoint, publicKey: key.publicKey,
      keyProtection: 'wrapped', appContext: first ? 'browser' : 'standalone', account: accountId, rendezvousGrantDigest: rendezvousCapabilityDigest(relaySecret) };
    const { result } = await pair.request('begin', { ...credentials, nonce: random(), member, ...(first ? {
      credential: { credentialId: pk.credentialId, publicKey: pk.publicKey } } : {}) });
    const begin = result as { requestId: string; comparison: string; challenge: string };
    const challenge = Buffer.from(begin.challenge, 'base64url');
    const request = { ...credentials, requestId: begin.requestId };
    await pair.request('proof', { ...request, proof: { account: await pk.sign(challenge), device: signPq(key.privateKey, challenge), credentialId: pk.credentialId } });
    assert.deepEqual((await pair.request('receipt', request)).result, { status: 'pending' });
    approveWorkspaceJoin(writerDir, invitation.inviteId, begin.comparison);
    const receipt = await pair.request('receipt', request);
    assert.equal(advanceWorkspaceView(null, receipt.roster, workspaceId, ledgerHooks).state.members.find(m => m.id === endpoint.id)?.publicKey, key.publicKey);
    if (!first) delayedPeer = address(endpoint.id);
    pair.close(); await publisher.refreshGrants(); sync();
    return { memberId: endpoint.id, accountId, sign: async (bytes: Uint8Array) => Buffer.from(signPq(key.privateKey, Buffer.from(bytes)), 'base64url'), relaySecret };
  }
  const first = await enroll(true), sibling = await enroll(false);
  t.diagnostic('Both independently approved devices received their signed receipts');
  assert.ok(!grants.get(state.rendezvousNamespace + ':' + address(replica.id)));
  const grantRequest = join(root, 'replica-grant.json');
  await writeBridgeGrantRequest(replicaDir, grantRequest);
  approveBridgeGrantRequest(writerDir, grantRequest, kit, phrase);
  sync();
  await publisher.refreshGrants();

  async function connect(device: typeof first, direct?: ByteCarrier) {
    const carrier = direct ?? await open(device.memberId, device.relaySecret, replica.id);
    const session = await connectBrowserSession({ tls, carrier, workspaceId, bridge: { memberId: replica.id, spki: Buffer.from(replica.publicKey, 'base64url'),
      certSha256: Buffer.from(replica.certFingerprint!.replaceAll(':', ''), 'hex') }, device, view: readWorkspace(replicaDir)!, hooks: ledgerHooks });
    cleanup.push(() => session.close());
    await session.unlock(async bytes => ({ credentialId: pk.credentialId, assertion: await pk.sign(bytes) }));
    return session;
  }
  writerService.close();
  await grantRefused.promise;
  const head = readWorkspace(replicaDir)!.head;
  const one = await connect(first);
  delayedPeer = '';
  const two = await connect(sibling);
  assert.equal(readWorkspace(replicaDir)!.head, head);
  assert.equal(verifyWorkspaceState(await two.fetchRoster(), workspaceId).head, head);
  assert.equal((await one.rpc('envelope', {})).status, 200);
  t.diagnostic('Both devices unlocked the replica while writer services were offline');
  const offer = (): Promise<ByteCarrier> => openDespiteLibraryFault(async () => {
    const own = served.rtc.size();
    const pc = new PeerConnection('browser-relay-integration', { iceServers: [], bindAddress: '127.0.0.1' });
    cleanup.push(() => pc.close());
    const gathered = new Promise<string>(resolve => pc.onGatheringStateChange(state => {
      if (state === 'complete') resolve(pc.localDescription()!.sdp);
    }));
    const dc = pc.createDataChannel(BROWSER_SESSION_CHANNEL, {});
    await connectInOrder(pc, await gathered, async sdp => ({ sdp: await two.offerDirect(sdp, true) }));
    await waitUntil(() => dc.isOpen() || ['failed', 'closed'].includes(pc.state()));
    if (!dc.isOpen()) {
      // Until then the failed one takes one of the places of this device.
      await waitUntil(() => served.rtc.size() <= own);
      return undefined;
    }
    return { kind: 'direct', onData: fn => dc.onMessage(bytes => { if (typeof bytes !== 'string') fn(new Uint8Array(bytes)); }),
      onClose: fn => dc.onClosed(() => fn()), close: () => pc.close(),
      async write(bytes) {
        for (let i = 0; i < bytes.length; i += 16_384) {
          if (!dc.sendMessageBinary(Buffer.from(bytes.subarray(i, i + 16_384)))) throw new Error('Direct test carrier closed');
        }
      } };
  });
  const direct = await connect(sibling, await offer());
  assert.equal((await direct.rpc('envelope', {})).status, 200);
  // The offer authorizes its sender on the new path. Both devices are currently enrolled.
  const otherCarrier = await offer();
  await assert.rejects(connect(first, otherCarrier), /refused|closed/i);
  direct.close();
  const terminal = await two.openSocket('terminal');
  const output = new Promise<string>(resolve => terminal.onMessage(resolve));
  await terminal.send('device input');
  assert.equal(await output, 'device input');
  // Restore the writer before the owner changes the roster.
  run(writerDir, writer.id);
  const closed = new Promise<void>(resolve => one.onClose(() => resolve()));
  revokeWorkspaceMember(writerDir, first.memberId, readWorkspace(writerDir)!.head);
  sync(); await closed;
  assert.deepEqual(await two.rpc('envelope', {}), { status: 200, body: 'response' });
  await publisher.refreshGrants();
  for (const [id, secret] of [[first.memberId, first.relaySecret], [random(), random()]]) {
    const unapproved = new RelayClient({ brokerOrigin, fetch, identity: { namespace: state.rendezvousNamespace!, peer: address(id), secret }, peers: [address(replica.id)] });
    await assert.rejects(unapproved.connect(), /refused/);
  }
  const replacement = await createSoftPasskey({ origin, rpId });
  addAccountCredential(writerDir, accountId, { credentialId: replacement.credentialId, publicKey: replacement.publicKey }, readWorkspace(writerDir)!.head);
  const locked = new Promise<void>(resolve => two.onLocked(resolve));
  revokeAccountCredential(writerDir, accountId, pk.credentialId, readWorkspace(writerDir)!.head);
  sync(); await locked;
  assert.equal(two.unlockState.unlocked, false);
  await two.unlock(async bytes => ({ credentialId: replacement.credentialId, assertion: await replacement.sign(bytes) }));
  assert.equal((await two.rpc('events', {})).status, 200);
  // The replica changes its network: its old connection is dead and nobody is told.
  const over = new Promise<void>(resolve => two.onClose(() => resolve()));
  line.state.away = true; line.swallow(); replicaCard = '127.0.0.2';
  // Longer than the relay client keeps a frame: the end of the session must be told again.
  await delay(9_000);
  line.state.away = false;
  const from = performance.now();
  await over;
  await (await dialled.get(sibling.memberId)!.openWhenReady()).close();
  assert.ok(performance.now() - from < 10_000, `back after ${performance.now() - from} ms`);
  t.diagnostic('A new network of the replica ended the old session and left it reachable');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(16 * 60_000);
  await tombstone.promise;
  assert.equal(grants.get(state.rendezvousNamespace + ':' + receiptAddress), null);
  const spent = new RelayClient({ brokerOrigin, fetch, identity: { namespace: state.rendezvousNamespace!, peer: receiptAddress!, secret: lastInviteSecret! },
    peers: [address(writer.id)] });
  await assert.rejects(spent.connect(), /refused/);
});
