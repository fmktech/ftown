import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, X509Certificate } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selfSignedCertificate } from './direct-transport/dtls-identity.js';
import { ICE_DISCONNECT_GRACE_MS } from './direct-transport/contract.js';
import { test, type TestContext } from 'node:test';
import { FrameAssembler, frameMessage, peerLinkChannel, PeerLinks, PeerLinkError, PeerLinkRefusedError, type ExchangeWait, type LinkDataChannel, type LinkPeerConnection, type PeerLinkDialOptions, type PeerLinkNetwork, type PeerDialResult, type PeerLinksOptions } from './peer-link.js';
import { ROSTER_PREFIX } from './workspace/peer-sync.js';
import { createPeerPqIdentity, type PeerPqIdentity } from './peer-pq-identity.js';
import { wrapPeerTlsChannel } from './peer-tls-channel.js';
import { trio } from './peer-trio-fixtures.test.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import type { InboundTransportContext, SecureEnvelope } from './security/protocol.js';

test('a message survives framing whatever its size', () => {
  for (const size of [0, 1, 31_999, 32_000, 32_001, 250_000]) {
    const message = 'é'.repeat(size);
    const frames = frameMessage(message);
    assert.equal(frames.length, Math.max(1, Math.ceil(size / 32_000)));
    const assembler = new FrameAssembler();
    const out = frames.map(frame => assembler.push(frame));
    assert.equal(out.at(-1), message);
    assert.ok(out.slice(0, -1).every(part => part === null));
  }
});

test('interleaved messages are reassembled independently', () => {
  const a = frameMessage('a'.repeat(70_000), 'a'.repeat(16));
  const b = frameMessage('b'.repeat(70_000), 'b'.repeat(16));
  const assembler = new FrameAssembler();
  const results = [a[0], b[0], a[1], b[1], b[2], a[2]].map(frame => assembler.push(frame));
  assert.equal(results[4], 'b'.repeat(70_000));
  assert.equal(results[5], 'a'.repeat(70_000));
});

test('malformed, out-of-order and oversized frames are refused', () => {
  const frames = frameMessage('x'.repeat(70_000), 'c'.repeat(16));
  assert.throws(() => new FrameAssembler().push('not a frame'));
  assert.throws(() => new FrameAssembler().push(frames[1]), 'a message must start at its first frame');
  const skipping = new FrameAssembler(); skipping.push(frames[0]);
  assert.throws(() => skipping.push(frames[2]));
  assert.throws(() => new FrameAssembler().push(`${'d'.repeat(16)}.0.9999.x`), 'too many frames');
  assert.throws(() => new FrameAssembler().push(`${'d'.repeat(16)}.0.1.${'x'.repeat(32_001)}`), 'frame too long');
  const flooded = new FrameAssembler();
  for (let i = 0; i < 32; i++) flooded.push(`${i.toString(16).padStart(16, '0')}.0.2.x`);
  assert.throws(() => flooded.push(`${'e'.repeat(16)}.0.2.x`), 'too many unfinished messages');
});

const peer = {
  bridgeId: 'other', endpoint: { version: 1, id: 'endpoint', ownerId: 'account', kind: 'bridge', publicKey: 'key' },
  authPublicKey: 'auth', label: 'Other', approvedAt: 1,
} satisfies LedgerBridge;
const fingerprint = Array(32).fill('A5').join(':');
const attribute = 'a=x-ftown-peer-tls:1 ' + fingerprint;
const description = 'v=0\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';

/** Drive native-open and authenticated-answer independently, as the real signaling and WebRTC transports do. */
function fixture(available: boolean, requireHybrid: boolean, pinned = false,
  independentTrust?: NonNullable<PeerLinksOptions['hybridTls']>['independentTrust']) {
  let nativeOpen = true;
  let stateChange: (state: string) => void = () => {};
  let message: (data: Buffer) => void = () => {};
  let remote: string | undefined;
  const dc: LinkDataChannel = {
    isOpen: () => nativeOpen, onOpen() {}, close() { nativeOpen = false; }, onMessage(cb) { message = cb; },
    onClosed() {}, onError() {}, sendMessage: () => true,
  };
  const pc: LinkPeerConnection = {
    createDataChannel: () => dc, gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange(cb) { stateChange = cb; }, onDataChannel() {},
    setRemoteDescription(sdp) { remote = sdp; }, localDescription: () => ({ type: 'offer', sdp: description }),
    onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, close() { dc.close(); },
  };
  const seen: Buffer[] = [];
  const links = new PeerLinks({
    bridgeId: 'self', endpointId: 'me', peers: () => [peer], factory: () => pc,
    hybridTls: { available, requireHybrid, cert: '', key: '', fingerprint, independentTrust, has: () => pinned, remember: () => { pinned = true; } },
    execute: async () => { throw new Error('Unexpected request'); }, log() {},
  });
  links.setBinaryHandler((_from, _channel, data) => seen.push(data));
  return { links, state: (state: string) => stateChange(state), remote: () => remote, seen, receive: () => message(Buffer.from('payload')), pin: () => { pinned = true; } };
}

test('a native-open socket waits for the authenticated answer; an optional peer can negotiate a classical link', async t => {
  const f = fixture(true, false);
  t.after(() => f.links.closeAll());
  const answer = Promise.withResolvers<{ sdp: string }>();
  const offer = Promise.withResolvers<string>();
  const connecting = f.links.ensure(peer, async request => { offer.resolve(request.sdp); return answer.promise; });
  assert.equal(await offer.promise, description.replace('m=', attribute + '\r\nm='));
  assert.equal(f.links.protection(peer.bridgeId), null);
  f.receive();
  assert.equal(f.seen.length, 0);
  answer.resolve({ sdp: description });
  assert.equal(await connecting, true);
  assert.equal(f.remote(), description);
  assert.equal(f.links.protection(peer.bridgeId), 'classical');
  f.receive();
  assert.equal(f.seen.length, 1);
  // A concurrent successful hybrid connection can persist its pin first.
  f.pin();
  f.receive();
  assert.equal(f.seen.length, 1);
  assert.equal(f.links.channel(peer.bridgeId), null);
});

test('a message that cannot be handled closes its link and nothing else', async t => {
  const f = fixture(false, false);
  t.after(() => f.links.closeAll());
  const logged = t.mock.method(console, 'error', () => {});
  const connect = () => f.links.ensure(peer, async () => ({ sdp: description }));
  assert.equal(await connect(), true);
  const fault = new Error('a fault of the handler');
  f.links.setBinaryHandler(() => { throw fault; });
  f.receive();
  assert.equal(f.links.channel(peer.bridgeId), null);
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(logged.mock.calls[0].arguments.at(-1), fault);
});

test('a brief WebRTC disconnect preserves the channel while a sustained disconnect retires it', async t => {
  const f = fixture(false, false);
  t.after(() => f.links.closeAll());
  assert.equal(await f.links.ensure(peer, async () => ({ sdp: description })), true);
  const channel = f.links.channel(peer.bridgeId);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.state('disconnected');
  t.mock.timers.tick(ICE_DISCONNECT_GRACE_MS - 1);
  f.state('connected');
  t.mock.timers.tick(ICE_DISCONNECT_GRACE_MS);
  assert.equal(f.links.channel(peer.bridgeId), channel);
  f.state('disconnected');
  t.mock.timers.tick(ICE_DISCONNECT_GRACE_MS - 1);
  f.state('disconnected');
  assert.equal(f.links.channel(peer.bridgeId), channel);
  t.mock.timers.tick(1);
  assert.equal(f.links.channel(peer.bridgeId), null);
});

test('idle workspace peers retain one authenticated roster channel and retire duplicate links', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const links = new PeerLinks({
    bridgeId: 'self', endpointId: 'me', peers: () => [peer], timings: { idleMs: 1000 },
    hybridTls: { available: true, requireHybrid: true, cert: '', key: '', fingerprint, has: () => true, remember() {},
      independentTrust: { cert: '', key: '', fingerprint256: fingerprint, requireAll: true, fingerprint: () => fingerprint } },
    roster: { attach: () => ({ draining: () => false, receive() {}, close() {} }), close() {} },
    execute: async () => { throw new Error('Unexpected request'); }, log() {},
  });
  t.after(() => links.closeAll());
  for (const pair of ['second', 'first']) {
    const dc: LinkDataChannel = { isOpen: () => true, onOpen() {}, onMessage() {}, onClosed() {}, onError() {}, sendMessage: () => true, close() {} };
    assert.equal(links.adoptLan(peer, pair, dc, fingerprint), true);
  }
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  assert.deepEqual(links.status(), [{ bridgeId: peer.bridgeId, pairId: 'first' }]);
});

test('one that fails when a link opens stops neither the others nor the link', t => {
  const logged: string[] = [], heard: string[] = [];
  const links = new PeerLinks({
    bridgeId: 'self', endpointId: 'me', peers: () => [peer],
    hybridTls: { available: true, requireHybrid: true, cert: '', key: '', fingerprint, has: () => true, remember() {},
      independentTrust: { cert: '', key: '', fingerprint256: fingerprint, requireAll: true, fingerprint: () => fingerprint } },
    execute: async () => { throw new Error('Unexpected request'); }, log: line => { logged.push(line); },
  });
  t.after(() => links.closeAll());
  links.onOpen(() => { throw new Error('the disk is full'); });
  links.onOpen(id => { heard.push(id); });
  let opened: (() => void) | undefined, isOpen = false;
  const dc: LinkDataChannel = { isOpen: () => isOpen, onOpen(cb) { opened = cb; }, onMessage() {}, onClosed() {}, onError() {}, sendMessage: () => true, close() {} };
  links.adoptLan(peer, 'one', dc, fingerprint);
  assert.deepEqual(heard, []);
  isOpen = true;
  opened!(); // from the event of a connection: an error here would end the whole program
  assert.deepEqual(heard, [peer.bridgeId]);
  assert.deepEqual(links.status(), [{ bridgeId: peer.bridgeId, pairId: 'one' }]);
  assert.ok(logged.some(line => line.includes('the disk is full')), logged.join('\n'));
});

test('a repeated setup for an active pair leaves the connection usable', async t => {
  const f = fixture(false, false);
  t.after(() => f.links.closeAll());
  let pairId = '';
  assert.equal(await f.links.ensure(peer, async offer => { pairId = offer.pairId; return { sdp: description }; }), true);
  const channel = f.links.channel(peer.bridgeId);
  await assert.rejects(f.links.accept(peer, pairId, description));
  assert.ok(channel);
  assert.equal(f.links.channel(peer.bridgeId), channel);
  f.receive();
  assert.equal(f.seen.length, 1);
});

test('both directions enforce a required or previously confirmed hybrid link, including on a runtime without the group', async t => {
  for (const available of [false, true]) {
    for (const [required, pinned] of [[true, false], [false, true]]) {
      const f = fixture(available, required, pinned);
      t.after(() => f.links.closeAll());
      await assert.rejects(f.links.accept(peer, 'offer', description), /requires hybrid TLS/);
      assert.equal(await f.links.ensure(peer, async () => ({ sdp: description })), false);
      assert.equal(f.remote(), undefined);
      assert.equal(f.links.protection(peer.bridgeId), null);
      if (!available) await assert.rejects(f.links.accept(peer, 'offer', description.replace('m=', attribute + '\r\nm=')), /requires hybrid TLS/);
    }
  }
});

test('declines ambiguous peer TLS advertisements before passing descriptions to WebRTC', async t => {
  const f = fixture(true, false);
  t.after(() => f.links.closeAll());
  for (const invalid of [
    description + attribute + '\r\n', // media scope
    description.replace('m=', attribute + '\r\n' + attribute + '\r\nm='),
    description.replace('m=', attribute.replace(':1 ', ':2 ') + '\r\nm='),
    description.replace('m=', attribute.slice(0, -1) + '\r\nm='),
  ]) {
    await assert.rejects(f.links.accept(peer, 'offer', invalid), /Invalid peer TLS capability/);
    assert.equal(f.remote(), undefined);
  }
});


test('an independently provisioned peer uses the local PQ identity and cannot negotiate an advertised substitute', async t => {
  const local = Array(32).fill('AB').join(':');
  const trusted = Array(32).fill('42').join(':');
  let provisioned: string | undefined;
  const trust = { fingerprint: (endpoint: string) => endpoint === peer.endpoint.id ? provisioned : undefined,
    requireAll: false, cert: '', key: '', fingerprint256: local };
  const f = fixture(true, false, false, trust);
  t.after(() => f.links.closeAll());
  assert.equal(await f.links.ensure(peer, async () => ({ sdp: description })), true);
  assert.equal(f.links.protection(peer.bridgeId), 'classical');

  provisioned = trusted;
  assert.equal(f.links.channel(peer.bridgeId), null);
  f.receive();
  assert.equal(f.seen.length, 0);
  const offered = description.replace('m=', attribute + '\r\nm=');
  await assert.rejects(f.links.accept(peer, 'legacy', description), /independently provisioned/);
  await assert.rejects(f.links.accept(peer, 'substitute', offered), /independently provisioned/);
  let localOffer = '';
  assert.equal(await f.links.ensure(peer, async offer => { localOffer = offer.sdp; return { sdp: offered }; }), false);
  assert.equal(localOffer, description.replace('m=', 'a=x-ftown-peer-tls:1 ' + local + '\r\nm='));
  assert.equal(f.links.protection(peer.bridgeId), null);
});

test('a strict PQ link requires an independent pin before sending its offer or accepting an advertised identity', async t => {
  const trust = { fingerprint: () => undefined, requireAll: true, cert: '', key: '', fingerprint256: fingerprint };
  const f = fixture(true, false, false, trust);
  t.after(() => f.links.closeAll());
  let signaled = false;
  assert.equal(await f.links.ensure(peer, async () => { signaled = true; return { sdp: description }; }), false);
  assert.equal(signaled, false);
  await assert.rejects(f.links.accept(peer, 'unregistered', description.replace('m=', attribute + '\r\nm=')), /independently provisioned/);
  assert.equal(f.links.protection(peer.bridgeId), null);
});

test('an independent revocation or bridge identity mismatch immediately disallows active links and new offers', async t => {
  let accept = true;
  const f = fixture(true, false, false, { cert: '', key: '', fingerprint256: fingerprint, requireAll: false,
    fingerprint: () => undefined, accepts: (id, endpoint) => accept && id === peer.bridgeId && endpoint === peer.endpoint.id });
  t.after(() => f.links.closeAll());
  assert.equal(await f.links.ensure(peer, async () => ({ sdp: description })), true);
  accept = false;
  assert.equal(f.links.channel(peer.bridgeId), null);
  f.receive();
  assert.equal(f.seen.length, 0);
  let signaled = false;
  assert.equal(await f.links.ensure(peer, async () => { signaled = true; return { sdp: description }; }), false);
  assert.equal(signaled, false);
  await assert.rejects(f.links.accept(peer, 'withdrawn', description), /revoked or conflicts/);
});


test('user retries bypass backoff but coalesce and respect a monotonic floor', async t => {
  let now = 0; let calls = 0;
  const f = fixture(false, false);
  t.after(() => f.links.closeAll());
  // Inject the monotonic clock through the public options on a fresh instance.
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer],
    execute: async () => { throw new Error('unexpected'); }, now: () => now,
    factory: () => { calls++; throw new Error('factory'); }, log() {} });
  t.after(() => links.closeAll());
  assert.equal(await links.ensure(peer, async () => ({ sdp: description })), false);
  assert.equal(await links.ensure(peer, async () => ({ sdp: description }), { discovery: 'user' }), false);
  assert.equal(await links.ensure(peer, async () => ({ sdp: description }), { discovery: 'user' }), false);
  assert.equal(calls, 2);
  now = 10_000;
  assert.equal(await links.ensure(peer, async () => ({ sdp: description }), { discovery: 'user' }), false);
  assert.equal(calls, 3);
  assert.equal(await links.ensure(peer, async () => ({ sdp: description })), false);
  assert.equal(calls, 3);
});


test('network changes reset automated backoff while IPv6 privacy suffixes and interface names do not', async t => {
  let now = 0, calls = 0;
  let address = '2001:db8:0:1::1'; let name = 'one';
  const interfaces: NonNullable<PeerLinksOptions['interfaces']> = () => ({ [name]: [{ address, family: 'IPv6', internal: false, netmask: 'ffff:ffff:ffff:ffff::', mac: '', cidr: null, scopeid: 0 }] });
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], now: () => now, interfaces,
    execute: async () => { throw new Error('unexpected'); }, factory: () => { calls++; throw new Error('factory'); }, log() {} });
  t.after(() => links.closeAll());
  const dial = () => links.ensure(peer, async () => ({ sdp: description }));
  await dial(); address = '2001:0db8:0000:0001::abcd'; name = 'two'; await dial();
  assert.equal(calls, 1);
  address = '2001:db8:0:2::1'; await dial(); assert.equal(calls, 2);
  now = 60_000; await dial(); assert.equal(calls, 2); // the change kept the doubled delay
  now = 120_000; await dial(); assert.equal(calls, 3);
});

test('the system does not tell the interfaces (no file descriptor left): the network counts as the same, and a dial does not throw', async t => {
  let calls = 0, blind = true, address = '192.168.1.2';
  const interfaces: NonNullable<PeerLinksOptions['interfaces']> = () => {
    if (blind) throw new Error('uv_interface_addresses returned Unknown system error 24');
    return { eth: [{ address, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null }] };
  };
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], now: () => 0, interfaces,
    execute: async () => { throw new Error('unexpected'); }, factory: () => { calls++; throw new Error('factory'); }, log() {} });
  t.after(() => links.closeAll());
  const dial = () => links.ensure(peer, async () => ({ sdp: description }));
  assert.equal(links.networkFingerprint(), '');
  blind = false; await dial(); assert.equal(calls, 1);
  const known = links.networkFingerprint();
  blind = true; assert.equal(await dial(), false); assert.equal(calls, 1);
  assert.equal(links.networkFingerprint(), known);
  blind = false; address = '10.0.0.2'; await dial(); assert.equal(calls, 2);
});

test('flapping interfaces allow one immediate automated dial per minute and keep the accumulated delay', async t => {
  let now = 0, calls = 0, address = '192.0.2.1';
  const interfaces: NonNullable<PeerLinksOptions['interfaces']> = () => ({ eth: [{ address, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null }] });
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], now: () => now, interfaces,
    execute: async () => { throw new Error('unexpected'); }, factory: () => { calls++; throw new Error('factory'); }, log() {} });
  t.after(() => links.closeAll());
  const dial = () => links.ensure(peer, async () => ({ sdp: description }));
  await dial(); assert.equal(calls, 1);
  address = '198.51.100.8'; await dial(); assert.equal(calls, 2);
  address = '192.0.2.1'; await dial(); assert.equal(calls, 2);
  address = '203.0.113.4'; await dial(); assert.equal(calls, 2);
  now = 60_000; address = '192.0.2.10'; await dial(); assert.equal(calls, 3);
  address = '198.51.100.9'; await dial(); assert.equal(calls, 3);
});

function failingDialFixture(answer: string | Error, publicIce = true, offerSdp = description) {
  const configs: string[][] = [], logs: string[] = [];
  let fallback = 0;
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], iceServers: ['stun:a', 'stun:b'],
    execute: async () => { throw new Error('unexpected'); }, log: message => logs.push(message),
    factory: (_name, config) => {
      configs.push(config.iceServers);
      let state: (state: string) => void = () => {};
      const dc: LinkDataChannel = { isOpen: () => false, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true };
      return { createDataChannel: () => dc, gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange(cb) { state = cb; }, onDataChannel() {},
        onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, localDescription: () => ({ type: 'offer', sdp: offerSdp }),
        setRemoteDescription() { queueMicrotask(() => state('failed')); }, close() {} };
    } });
  const run = () => links.ensure(peer, async () => { if (answer instanceof Error) throw answer; return { sdp: answer }; },
    { publicIce, remoteFallback: async () => { fallback++; throw new Error('private fallback detail'); } });
  return { links, run, configs, logs, fallback: () => fallback };
}

test('fallback eligibility, diagnostic categories, redaction and local-only ICE', async t => {
  const srflx = 'a=candidate:1 1 UDP 1 192.0.2.1 42 typ srflx\r\n';
  for (const [answer, expected, retries, offer] of [
    [new Error('secret candidate 192.0.2.1'), 'no-signal', 1, description],
    [description, 'no-path', 1, description], // a silent fallback does not erase the answered ICE failure
    [description, 'no-path', 1, description + srflx], // only a missing reflexive candidate in the answer earns a repeat
    [description + srflx, 'no-path', 0, description], // our own missing one would send the same offer again
    [description + srflx, 'no-path', 0, description + srflx],
    ['invalid\rdescription', 'refused', 0, description],
  ] as const) {
    const f = failingDialFixture(answer, false, offer); t.after(() => f.links.closeAll());
    assert.equal(await f.run(), false); assert.equal(f.fallback(), retries);
    assert.equal(f.links.lastDial(peer.bridgeId)?.outcome, expected);
    assert.match(f.logs.at(-1) ?? '', new RegExp(`Direct link not opened with Other: ${expected}`));
    assert.ok(f.configs.every(config => config.length === 0));
    assert.ok(f.logs.every(line => !line.includes('192.0.2.1') && !line.includes('secret') && !line.includes('private')));
  }
  const publicCase = failingDialFixture(new Error('signal'), true); t.after(() => publicCase.links.closeAll());
  await publicCase.run(); assert.deepEqual(publicCase.configs, [['stun:a', 'stun:b'], ['stun:a', 'stun:b']]);
  const trust = { fingerprint: () => undefined, requireAll: true, cert: '', key: '', fingerprint256: fingerprint };
  const refused = fixture(true, false, false, trust); t.after(() => refused.links.closeAll());
  let fallback = 0;
  await refused.links.ensure(peer, async () => ({ sdp: description }), { remoteFallback: async () => { fallback++; return { sdp: description }; } });
  assert.equal(fallback, 0); assert.equal(refused.links.lastDial(peer.bridgeId)?.outcome, 'refused');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now - 1_000); // set back: the refusal is still recent
  refused.links.noteNoSignal(peer.bridgeId); assert.equal(refused.links.lastDial(peer.bridgeId)?.outcome, 'refused');
});

/** Dials of which each one ends as the test says: how ICE and the connection report it, and whether the channel had opened before. */
function dials(t: TestContext, ends: { ice?: string[]; opens?: boolean; channelCloses?: boolean; state?: string }[], answer = description, accepts = (_open: boolean) => true) {
  const pairs: string[] = [], logs: string[] = [], via: string[] = [];
  let now = 1_000_000, used = 0, everOpen = false;
  const hybridTls = { available: false, requireHybrid: false, cert: '', key: '', fingerprint, has: () => false, remember() {},
    independentTrust: { fingerprint: () => undefined, accepts: () => accepts(everOpen), requireAll: false, cert: '', key: '', fingerprint256: fingerprint } };
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], iceServers: [], hybridTls, now: () => now, log: message => logs.push(message),
    execute: async () => { throw new Error('unexpected'); }, factory: () => {
      const end = ends[used++] ?? {}; let state = (_: string) => {}, ice = (_: string) => {}, opened = () => {}, channelClosed = () => {}, open = false;
      const dc: LinkDataChannel = { isOpen: () => open, onOpen(cb) { opened = cb; }, onClosed(cb) { channelClosed = cb; }, onError() {}, onMessage() {}, close() { open = false; }, sendMessage: () => true };
      return { createDataChannel: () => dc, gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange(cb) { state = cb; }, onIceStateChange(cb) { ice = cb; }, onDataChannel() {},
        onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, localDescription: () => ({ type: 'offer', sdp: description }), close() {},
        setRemoteDescription() { setImmediate(() => {
          for (const each of end.ice ?? []) ice(each);
          if (end.opens) { open = everOpen = true; opened(); }
          if (end.channelCloses) channelClosed();
          if (end.state !== '') state(end.state ?? 'failed');
        }); } };
    } });
  t.after(() => links.closeAll());
  /** From offer number `silentFrom` on nobody answers; `asked` runs before each one. */
  const quiet = { silentFrom: Infinity, asked: () => {} };
  const signal = (name: string) => async (offer: { pairId: string }) => {
    pairs.push(offer.pairId); via.push(name); quiet.asked();
    if (pairs.length >= quiet.silentFrom) throw new Error('no answer');
    return { sdp: answer };
  };
  return { links, pairs, via, logs, quiet, used: () => used, later: (ms: number) => { now += ms; }, outcome: () => links.lastDial(peer.bridgeId)?.outcome,
    dial: (options: PeerLinkDialOptions = {}) => links.ensure(peer, signal('first'), options), signal };
}
const BREAKS = { ice: ['checking', 'connected'] }, NO_PATH = { ice: ['checking', 'failed'] }, OPENS = { ice: ['connected'], opens: true, state: '' };

test('a connection that breaks after a path was found is dialed once more at once, as a new pair', async t => {
  const f = dials(t, [BREAKS, OPENS]);
  assert.equal(await f.dial(), true);
  assert.equal(f.used(), 2); assert.equal(new Set(f.pairs).size, 2); assert.equal(f.outcome(), undefined);
});

test('a connection that closes by itself on a path that was found broke as well, whichever event tells it first', async t => {
  for (const closes of [{ ...BREAKS, state: 'closed' }, { ...BREAKS, channelCloses: true, state: 'closed' }]) {
    const f = dials(t, [closes, OPENS]);
    assert.equal(await f.dial(), true); assert.equal(f.used(), 2);
    const g = dials(t, [closes, closes, OPENS]);
    assert.equal(await g.dial(), false); assert.equal(g.used(), 2, 'never a loop'); assert.equal(g.outcome(), 'broken');
  }
});

test('when the second one breaks too it counts as one failed attempt, and does not say that there is no path', async t => {
  const f = dials(t, [BREAKS, BREAKS, OPENS], description + 'a=candidate:1 1 UDP 1 192.0.2.1 42 typ srflx\r\n');
  assert.equal(await f.dial(), false);
  assert.equal(f.used(), 2, 'never a loop'); assert.equal(f.outcome(), 'broken');
  assert.match(f.logs.at(-1)!, /not opened with Other: broken/);
  f.later(59_000); assert.equal(await f.dial(), false); assert.equal(f.used(), 2, 'the pause is that of one failure');
  f.later(2_000); assert.equal(await f.dial(), true); assert.equal(f.used(), 3);
});

test('an attempt has one extra dial, also when it goes on over the hosted way', async t => {
  const f = dials(t, [BREAKS, BREAKS, BREAKS, OPENS]);
  assert.equal(await f.dial({ remoteFallback: f.signal('hosted') }), false);
  assert.deepEqual(f.via, ['first', 'first', 'hosted']);
  const g = dials(t, [NO_PATH, BREAKS, OPENS]);
  assert.equal(await g.dial({ remoteFallback: g.signal('hosted') }), true);
  assert.deepEqual(g.via, ['first', 'hosted', 'hosted']);
});

test('without a path, or after a refusal, nothing is dialed again', async t => {
  for (const [end, outcome] of [[NO_PATH, 'no-path'], [{}, 'no-path'], [{ state: 'closed' }, 'no-path'], [{ channelCloses: true }, 'no-path']] as const) {
    const f = dials(t, [end as object, OPENS], description + 'a=candidate:1 1 UDP 1 192.0.2.1 42 typ srflx\r\n');
    assert.equal(await f.dial(), false); assert.equal(f.used(), 1); assert.equal(f.outcome(), outcome);
  }
  const refused = dials(t, [{ ice: ['connected'], opens: true }, OPENS], description, open => !open);
  assert.equal(await refused.dial(), false); assert.equal(refused.used(), 1); assert.equal(refused.outcome(), 'refused');
});

test('when nobody answers the second offer, the first result counts: the computer did answer', async t => {
  const srflx = description + 'a=candidate:1 1 UDP 1 192.0.2.1 42 typ srflx\r\n';
  const f = dials(t, [BREAKS, OPENS], srflx); f.quiet.silentFrom = 2;
  const during: unknown[] = []; f.quiet.asked = () => during.push(f.outcome());
  assert.equal(await f.dial({ remoteFallback: f.signal('hosted') }), false);
  assert.deepEqual(f.via, ['first', 'first'], 'the hosted way would find the same path');
  assert.deepEqual(during, [undefined, 'broken'], 'a caller may stop waiting meanwhile');
  assert.equal(f.outcome(), 'broken');
  // Without a public address in the answer the hosted way is still tried, as after any first dial.
  const g = dials(t, [BREAKS, OPENS]); g.quiet.silentFrom = 2;
  assert.equal(await g.dial({ remoteFallback: g.signal('hosted') }), false);
  assert.deepEqual(g.via, ['first', 'first', 'hosted']); assert.equal(g.outcome(), 'broken');
});

test('a requested dial has its 10 seconds after both', async t => {
  const f = dials(t, [BREAKS, BREAKS, OPENS]);
  assert.equal(await f.dial({ discovery: 'user' }), false); assert.equal(f.used(), 2);
  f.later(9_000); assert.equal(await f.dial({ discovery: 'user' }), false); assert.equal(f.used(), 2);
  f.later(1_500); assert.equal(await f.dial({ discovery: 'user' }), true);
});

test('an introduced dial records its outcome before the broker repeat starts', async t => {
  const f = failingDialFixture(description); t.after(() => f.links.closeAll());
  let during: string | undefined;
  assert.equal(await f.links.ensure(peer, async () => ({ sdp: description }), { remoteFallback: async () => {
    during = f.links.lastDial(peer.bridgeId)?.outcome;
    throw new Error('offline');
  } }), false);
  assert.equal(during, 'no-path');
  assert.equal(f.links.lastDial(peer.bridgeId)?.outcome, 'no-path');
});

test('a failed user dial leaves the automated backoff as it was', async t => {
  let now = 0, calls = 0;
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], now: () => now, log() {},
    execute: async () => { throw new Error('unexpected'); }, factory: () => { calls++; throw new Error('factory'); } });
  t.after(() => links.closeAll());
  const dial = (discovery: 'on-demand' | 'user') => links.ensure(peer, async () => ({ sdp: description }), { discovery });
  await dial('on-demand'); assert.equal(calls, 1);
  now = 30_000; await dial('user'); assert.equal(calls, 2);
  now = 59_999; await dial('on-demand'); assert.equal(calls, 2);
  now = 60_000; await dial('on-demand'); assert.equal(calls, 3);
  // The second automated failure doubles the first delay once, whatever the user dial did.
  now = 179_999; await dial('on-demand'); assert.equal(calls, 3);
  now = 180_000; await dial('on-demand'); assert.equal(calls, 4);
});

test('a user request joins an automated dial without spending its forced retry', async t => {
  const f = fixture(false, false); t.after(() => f.links.closeAll());
  const started = Promise.withResolvers<void>(); const answer = Promise.withResolvers<{ sdp: string }>();
  let fallbackCalls = 0;
  const automatic = f.links.ensure(peer, async () => { started.resolve(); return answer.promise; });
  await started.promise;
  const user = f.links.ensure(peer, async () => { fallbackCalls++; return { sdp: description }; }, { discovery: 'user' });
  answer.reject(new Error('offline'));
  assert.equal(await automatic, false); assert.equal(await user, false); assert.equal(fallbackCalls, 0);
  assert.equal(await f.links.ensure(peer, async () => { fallbackCalls++; throw new Error('offline'); }, { discovery: 'user' }), false);
  assert.equal(fallbackCalls, 1);
});


test('an old-network failure cannot back off a peer on a newer network', async t => {
  let address = '192.0.2.1'; let calls = 0;
  const other = { ...peer, bridgeId: 'third', endpoint: { ...peer.endpoint, id: 'third-endpoint' } };
  const interfaces: NonNullable<PeerLinksOptions['interfaces']> = () => ({ eth: [{ address, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null }] });
  const started = Promise.withResolvers<void>(); const pending = Promise.withResolvers<{ sdp: string }>();
  const f = fixture(false, false); t.after(() => f.links.closeAll());
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer, other], interfaces,
    execute: async () => { throw new Error('unexpected'); }, log() {}, factory: () => {
      calls++;
      return { createDataChannel: () => ({ isOpen: () => false, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true }),
        gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange() {}, onDataChannel() {},
        onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, localDescription: () => ({ type: 'offer', sdp: description }), setRemoteDescription() {}, close() {} };
    } });
  t.after(() => links.closeAll());
  const first = links.ensure(peer, async () => { started.resolve(); return pending.promise; }); await started.promise;
  address = '192.0.2.2'; await links.ensure(other, async () => { throw new Error('offline'); });
  pending.reject(new Error('offline')); await first;
  await links.ensure(peer, async () => { throw new Error('offline'); });
  assert.equal(calls, 3);
});


test('local setup failure and invalid answer do not claim an ICE path failure', async t => {
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], execute: async () => { throw new Error('unexpected'); },
    factory: () => { throw new Error('local factory'); }, log() {} });
  t.after(() => links.closeAll()); let fallback = 0;
  await links.ensure(peer, async () => ({ sdp: description }), { remoteFallback: async () => { fallback++; return { sdp: description }; } });
  assert.equal(links.lastDial(peer.bridgeId)?.outcome, 'no-signal'); assert.equal(fallback, 0);
  const f = failingDialFixture('invalid\rdescription'); t.after(() => f.links.closeAll());
  await f.run(); assert.equal(f.links.lastDial(peer.bridgeId)?.outcome, 'refused'); assert.equal(f.fallback(), 0);
});


test('an inbound LAN success wins over an overlapping outbound failure', async t => {
  const started = Promise.withResolvers<void>(); const pending = Promise.withResolvers<{ sdp: string }>();
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], execute: async () => { throw new Error('unexpected'); }, log() {},
    hybridTls: { available: true, requireHybrid: true, cert: '', key: '', fingerprint, has: () => true, remember() {},
      independentTrust: { cert: '', key: '', fingerprint256: fingerprint, requireAll: true, fingerprint: () => fingerprint } },
    factory: () => ({ createDataChannel: () => ({ isOpen: () => false, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true }),
      gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange() {}, onDataChannel() {},
      onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, localDescription: () => ({ type: 'offer', sdp: description }), setRemoteDescription() {}, close() {} }) });
  t.after(() => links.closeAll());
  const outbound = links.ensure(peer, async () => { started.resolve(); return pending.promise; }); await started.promise;
  const dc: LinkDataChannel = { isOpen: () => true, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true };
  assert.equal(links.adoptLan(peer, 'inbound', dc, fingerprint), true);
  pending.reject(new Error('offline')); assert.equal(await outbound, true); assert.equal(links.lastDial(peer.bridgeId), undefined);
  assert.equal(links.network(peer.bridgeId), 'lan');
});

test('accept respects public and local-only ICE configuration', async t => {
  const configs: string[][] = [];
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], iceServers: ['stun:a', 'stun:b'],
    execute: async () => { throw new Error('unexpected'); }, log() {}, factory: (_name, config) => {
      configs.push(config.iceServers); return { createDataChannel() { throw new Error('unexpected'); }, gatheringState: () => 'complete',
        onLocalCandidate() {}, onStateChange() {}, onDataChannel() {}, onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); },
        localDescription: () => ({ type: 'answer', sdp: description }), setRemoteDescription() {}, close() {} };
    } });
  t.after(() => links.closeAll());
  await links.accept(peer, 'public', description, true); await links.accept(peer, 'local', description, false);
  assert.deepEqual(configs, [['stun:a', 'stun:b'], []]);
});


test('an asynchronous encrypted transport failure does not retry broker or claim ICE failure', async t => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const cert = selfSignedCertificate(key, 'test', new Date(Date.now() - 60_000), new Date(Date.now() + 86_400_000));
  const tlsFingerprint = new X509Certificate(cert).fingerprint256;
  let rawError: (reason: string) => void = () => {}; let fallback = 0;
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], execute: async () => { throw new Error('unexpected'); }, log() {},
    hybridTls: { available: true, requireHybrid: false, cert, key, fingerprint: tlsFingerprint, has: () => false, remember() {} },
    factory: () => ({ createDataChannel: () => ({ isOpen: () => true, onOpen() {}, onClosed() {}, onError(cb) { rawError = cb; }, onMessage() {}, close() {}, sendMessage: () => true, sendMessageBinary: () => true }),
      gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange() {}, onDataChannel() {},
      onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, localDescription: () => ({ type: 'offer', sdp: description }),
      setRemoteDescription() { queueMicrotask(() => rawError('arbitrary private transport detail')); }, close() {} }) });
  t.after(() => links.closeAll());
  const answer = description.replace('m=', `a=x-ftown-peer-tls:1 ${tlsFingerprint}\r\nm=`);
  assert.equal(await links.ensure(peer, async () => ({ sdp: answer }), { remoteFallback: async () => { fallback++; throw new Error('offline'); } }), false);
  assert.equal(fallback, 0); assert.equal(links.lastDial(peer.bridgeId)?.outcome, 'refused');
});


test('repeated user dials inside the floor make one attempt and keep its outcome', async t => {
  let now = 0; let calls = 0;
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], now: () => now, log() {},
    execute: async () => { throw new Error('unexpected'); }, factory: () => { calls++; throw new Error('factory'); } });
  t.after(() => links.closeAll());
  for (let i = 0; i < 8; i++) {
    now = i * 1_000;
    assert.equal(await links.ensure(peer, async () => ({ sdp: description }), { discovery: 'user' }), false);
  }
  assert.equal(calls, 1);
  assert.equal(links.lastDial(peer.bridgeId)?.outcome, 'no-signal');
  now = 10_000;
  assert.equal(await links.ensure(peer, async () => ({ sdp: description }), { discovery: 'user' }), false);
  assert.equal(calls, 2);
});

test('a user dial goes out after an open link drops inside the floor', async t => {
  let now = 0; let calls = 0; let state: (next: string) => void = () => {};
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], now: () => now, log() {},
    execute: async () => { throw new Error('unexpected'); }, factory: () => {
      calls++;
      const dc: LinkDataChannel = { isOpen: () => true, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true };
      return { createDataChannel: () => dc, gatheringState: () => 'complete', onLocalCandidate() {}, onDataChannel() {},
        onStateChange(cb) { state = cb; }, onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); },
        localDescription: () => ({ type: 'offer', sdp: description }), setRemoteDescription() {}, close() {} };
    } });
  t.after(() => links.closeAll());
  assert.equal(await links.ensure(peer, async () => ({ sdp: description }), { discovery: 'user' }), true);
  now = 3_000; state('failed');
  assert.equal(links.channel(peer.bridgeId), null);
  assert.equal(await links.ensure(peer, async () => ({ sdp: description }), { discovery: 'user' }), true);
  assert.equal(calls, 2);
});

const mixedOffer = [
  'v=0', 's=-', 't=0 0', attribute,
  'a=candidate:1 1 UDP 2130706431 192.168.1.5 9 typ host',
  'a=candidate:2 1 UDP 1694498815 203.0.113.8 9 typ host',
  'a=candidate:3 1 UDP 1694498815 2001:db8::5 9 typ host',
  'a=candidate:4 1 UDP 16777215 fe80::1 9 typ host',
  'a=candidate:5 1 UDP 16777215 fd00::5 9 typ host',
  'a=candidate:6 1 UDP 16777215 192.0.2.20 9 typ srflx raddr 192.168.1.5 rport 9',
  'a=candidate:7 1 UDP 16777215 10.1.1.1 9 typ relay',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', '',
].join('\r\n');
const privateOnlySdp = [
  'v=0', 's=-', 't=0 0',
  'a=candidate:1 1 UDP 2130706431 192.168.1.5 9 typ host',
  'a=candidate:5 1 UDP 16777215 fd00::5 9 typ host',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', '',
].join('\r\n');

test('local-only dial and accept keep only private host candidates from the other side', async t => {
  const trust = { fingerprint: () => fingerprint, requireAll: false, cert: '', key: '', fingerprint256: fingerprint };
  const applied: string[] = [];
  const connection = (): LinkPeerConnection => ({
    createDataChannel: () => ({ isOpen: () => false, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true }),
    gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange() {}, onDataChannel() {},
    onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); },
    localDescription: () => ({ type: 'answer', sdp: description }),
    setRemoteDescription(sdp) { applied.push(sdp); }, close() {},
  });
  const options = { bridgeId: 'self', endpointId: 'me', peers: () => [peer], execute: async () => { throw new Error('unexpected'); }, log() {},
    hybridTls: { available: true, requireHybrid: true, cert: '', key: '', fingerprint, has: () => true, remember() {}, independentTrust: trust } };
  const answerer = new PeerLinks({ ...options, factory: () => connection() });
  t.after(() => answerer.closeAll());
  await answerer.accept(peer, 'from-public', mixedOffer, false);
  assert.equal(applied[0], privateOnlySdp);
  const dialer = new PeerLinks({ ...options, factory: () => ({ ...connection(), localDescription: () => ({ type: 'offer', sdp: description }) }) });
  t.after(() => dialer.closeAll());
  applied.length = 0;
  assert.equal(await dialer.ensure(peer, async () => ({ sdp: mixedOffer }), { publicIce: false }), false);
  assert.equal(applied[0], privateOnlySdp);
  const publicSide = new PeerLinks({ ...options, factory: () => connection() });
  t.after(() => publicSide.closeAll());
  applied.length = 0;
  await publicSide.accept(peer, 'public', mixedOffer, true);
  assert.ok(applied[0].includes('203.0.113.8') && applied[0].includes('2001:db8::5') && applied[0].includes('typ srflx'));
  assert.equal(applied[0].includes('x-ftown-peer-tls'), false);
  await assert.rejects(publicSide.accept(peer, 'broken', mixedOffer.replace(':1 ', ':2 '), false), /Invalid peer TLS capability/);
});

test('a raw channel that dies before the secure link opens is refused without a broker retry', async t => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const cert = selfSignedCertificate(key, 'test', new Date(Date.now() - 60_000), new Date(Date.now() + 86_400_000));
  const tlsFingerprint = new X509Certificate(cert).fingerprint256;
  let state: (next: string) => void = () => {}; let fallback = 0;
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], execute: async () => { throw new Error('unexpected'); }, log() {},
    hybridTls: { available: true, requireHybrid: false, cert, key, fingerprint: tlsFingerprint, has: () => false, remember() {} },
    factory: () => ({ createDataChannel: () => ({ isOpen: () => true, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true, sendMessageBinary: () => true }),
      gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange(cb) { state = cb; }, onDataChannel() {},
      onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, localDescription: () => ({ type: 'offer', sdp: description }),
      setRemoteDescription() { queueMicrotask(() => state('failed')); }, close() {} }) });
  t.after(() => links.closeAll());
  const answer = description.replace('m=', `a=x-ftown-peer-tls:1 ${tlsFingerprint}\r\nm=`);
  assert.equal(await links.ensure(peer, async () => ({ sdp: answer }), { remoteFallback: async () => { fallback++; throw new Error('offline'); } }), false);
  assert.equal(fallback, 0); assert.equal(links.lastDial(peer.bridgeId)?.outcome, 'refused');
});

const localGatheredSdp = [
  'v=0', 's=-', 'c=IN IP4 203.0.113.9', 't=0 0',
  'a=candidate:1 1 UDP 2130706431 192.168.1.5 9 typ host',
  'a=candidate:2 1 UDP 1694498815 2001:db8::9 9 typ host',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP6 2001:db8::1', '',
].join('\r\n');
const localPrivateSdp = [
  'v=0', 's=-', 'c=IN IP4 0.0.0.0', 't=0 0',
  'a=candidate:1 1 UDP 2130706431 192.168.1.5 9 typ host',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', '',
].join('\r\n');

test('local-only offer and answer omit our own public candidates and connection addresses; public ones keep them', async t => {
  const connection = (type: 'offer' | 'answer'): LinkPeerConnection => ({
    createDataChannel: () => ({ isOpen: () => false, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true }),
    gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange() {}, onDataChannel() {},
    onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); },
    localDescription: () => ({ type, sdp: localGatheredSdp }),
    setRemoteDescription() {}, close() {},
  });
  const options = { bridgeId: 'self', endpointId: 'me', peers: () => [peer], execute: async () => { throw new Error('unexpected'); }, log() {} };
  for (const [publicIce, expected] of [[false, localPrivateSdp], [true, localGatheredSdp]] as const) {
    let offered = '';
    const dialer = new PeerLinks({ ...options, factory: () => connection('offer') });
    t.after(() => dialer.closeAll());
    await dialer.ensure(peer, async offer => { offered = offer.sdp; throw new Error('stop'); }, { publicIce });
    assert.equal(offered, expected);
    const answerer = new PeerLinks({ ...options, factory: () => connection('answer') });
    t.after(() => answerer.closeAll());
    assert.equal((await answerer.accept(peer, 'pair', description, publicIce)).sdp, expected);
  }
});

test('a TLS wrapper that throws before the raw channel opens is refused without a broker retry', async t => {
  let fallback = 0;
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], execute: async () => { throw new Error('unexpected'); }, log() {},
    hybridTls: { available: true, requireHybrid: false, cert: '', key: '', fingerprint, has: () => false, remember() {} },
    factory: () => ({ createDataChannel: () => ({ isOpen: () => false, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true }),
      gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange() {}, onDataChannel() {},
      onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, localDescription: () => ({ type: 'offer', sdp: description }),
      setRemoteDescription() {}, close() {} }) });
  t.after(() => links.closeAll());
  const answer = description.replace('m=', `a=x-ftown-peer-tls:1 ${fingerprint}\r\nm=`);
  assert.equal(await links.ensure(peer, async () => ({ sdp: answer }), { remoteFallback: async () => { fallback++; throw new Error('offline'); } }), false);
  assert.equal(fallback, 0);
  assert.equal(links.lastDial(peer.bridgeId)?.outcome, 'refused');
});

test('an explicit signalling refusal is reported without broker fallback', async t => {
  const f = failingDialFixture(new PeerLinkRefusedError()); t.after(() => f.links.closeAll());
  assert.equal(await f.run(), false);
  assert.equal(f.fallback(), 0);
  assert.equal(f.links.lastDial(peer.bridgeId)?.outcome, 'refused');
});

interface Member { entry: LedgerBridge; id: string; tls: PeerPqIdentity }
let built: Promise<Member[]> | undefined;
/** self, other and carrier: real ML-DSA identities, because a forwarded link always runs the pinned TLS, and endpoint ids that envelopes accept. */
function members(): Promise<Member[]> {
  return built ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ftown-peer-link-'));
    try {
      return await Promise.all(['self', 'other', 'carrier'].map(async (bridgeId, index) => {
        const id = Buffer.alloc(32, index + 1).toString('base64url');
        return { id, entry: { ...peer, bridgeId, label: bridgeId, endpoint: { ...peer.endpoint, id } }, tls: await createPeerPqIdentity(join(dir, bridgeId)) };
      }));
    } finally { await rm(dir, { recursive: true, force: true }); }
  })();
}

/** One end of an in-memory binary channel. `order` lists the writers of both ends; nothing is delivered before `gate`. */
class RawChannel implements LinkDataChannel {
  peer!: RawChannel;
  gate = Promise.resolve();
  readonly wrote = Promise.withResolvers<void>();
  readonly gone = Promise.withResolvers<void>();
  private live = true;
  private receive: (message: Buffer) => void = () => {};
  private ended = () => {};
  constructor(private readonly name: string, private readonly order: string[]) {}
  sendMessage(): boolean { this.order.push(this.name); return true; }
  sendMessageBinary(message: Buffer) {
    const copy = Buffer.from(message);
    this.order.push(this.name); this.wrote.resolve();
    this.gate = this.gate.then(() => { if (this.peer.live) this.peer.receive(copy); });
    return true;
  }
  isOpen() { return this.live; }
  close() { if (!this.live) return; this.live = false; this.gone.resolve(); this.ended(); this.peer.close(); }
  onOpen() {}
  onError() {}
  onClosed(cb: () => void) { this.ended = cb; }
  onMessage(cb: (message: Buffer) => void) { this.receive = cb; }
}
function rawPair() {
  const order: string[] = [];
  const client = new RawChannel('client', order), server = new RawChannel('server', order);
  client.peer = server; server.peer = client;
  return { client, server, order };
}

/** The secured socket of a LAN link, open from the start. */
class LanChannel implements LinkDataChannel {
  live = true;
  sent: (string | Buffer)[] = [];
  onSent = () => {};
  receive: (message: string | Buffer) => void = () => {};
  private ended = () => {};
  sendMessage(message: string) { this.sent.push(message); this.onSent(); return true; }
  sendMessageBinary(message: Buffer) { this.sent.push(message); return true; }
  isOpen() { return this.live; }
  close() { if (!this.live) return; this.live = false; this.ended(); }
  onOpen() {}
  onError() {}
  onClosed(cb: () => void) { this.ended = cb; }
  onMessage(cb: (message: string | Buffer) => void) { this.receive = cb; }
}

const inbound = (pairId: string) => peerLinkChannel('self', pairId);
const outbound = (pairId: string) => peerLinkChannel('other', pairId);

/** PeerLinks of `me` pinning each of `others`. `calls` records, in order, what reaches the forwarder, the binary handler and the open listener. */
function pinnedBridge(t: TestContext, me: Member, others: Member[], options: Partial<PeerLinksOptions> = {}) {
  const calls: unknown[][] = [];
  const waiting = new Map<string, () => void>();
  const record = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); waiting.get(name)?.(); };
  const pins = new Map(others.map(other => [other.id, other.tls.fingerprint256]));
  const trust: NonNullable<NonNullable<PeerLinksOptions['hybridTls']>['independentTrust']> = {
    fingerprint: id => pins.get(id), requireAll: true, cert: me.tls.cert, key: me.tls.key, fingerprint256: me.tls.fingerprint256 };
  const hybridTls: NonNullable<PeerLinksOptions['hybridTls']> = {
    available: true, requireHybrid: true, cert: '', key: '', fingerprint, has: () => true, remember() {}, independentTrust: trust };
  const b = { me, calls, pins, trust, hybridTls, peers: others.map(other => other.entry), consumes: false,
    revoke: (_id: string) => {}, dataChannel: (_dc: LinkDataChannel) => {},
    next: (name: string) => new Promise<void>(resolve => { waiting.set(name, resolve); }), links: null as unknown as PeerLinks };
  b.links = new PeerLinks({
    bridgeId: me.entry.bridgeId, endpointId: me.id, peers: () => b.peers, hybridTls, interfaces: () => ({}), log() {},
    execute: async () => { throw new Error('Unexpected request'); }, onRevoked: listener => { b.revoke = listener; return () => {}; },
    factory: () => ({ createDataChannel() { throw new Error('Unexpected dial'); }, gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange() {},
      onDataChannel(cb) { b.dataChannel = cb; }, onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); },
      localDescription: () => ({ type: 'answer', sdp: description }), setRemoteDescription() {}, close() {} }),
    ...options });
  b.links.onOpen(id => record('open', id));
  b.links.setBinaryHandler((...args) => record('binary', ...args));
  b.links.setForwarder({
    receive: (...args) => { record('receive', ...args); return b.consumes; }, outerClosed: (...args) => record('outerClosed', ...args),
    rosterChanged: () => record('rosterChanged'), tlsOpened: id => record('tlsOpened', id), close: () => record('close') });
  t.after(() => b.links.closeAll());
  return b;
}
type PinnedBridge = ReturnType<typeof pinnedBridge>;

function openLan(b: PinnedBridge, to: Member, pairId = 'lan'): LanChannel {
  const dc = new LanChannel();
  assert.equal(b.links.adoptLan(to.entry, pairId, dc, to.tls.fingerprint256), true);
  return dc;
}
/** `to`'s TLS end over `raw`; its promise resolves once that end may send. */
function farEnd(b: PinnedBridge, to: Member, raw: RawChannel, server: boolean) {
  const end = wrapPeerTlsChannel(raw, { server, cert: to.tls.cert, key: to.tls.key, peerFingerprint: b.me.tls.fingerprint256, requireMlDsa: true });
  return { end, ready: new Promise<void>(resolve => end.onOpen(resolve)) };
}
/** Opens a forwarded link as the dialing side and returns the peer's end of its TLS. */
async function openForwarded(b: PinnedBridge, to: Member, via: Member, pairId = 'forwarded'): Promise<LinkDataChannel> {
  const { client, server } = rawPair();
  const { end, ready } = farEnd(b, to, server, true);
  // Either signal: tests that check one of them then fail on their assertion instead of waiting here.
  const open = Promise.race([b.next('tlsOpened'), b.next('open')]);
  assert.equal(b.links.adoptForwarded(to.id, pairId, client, false, via.id), true);
  await Promise.all([open, ready]);
  return end;
}
/** Answers a WebRTC offer, which works whatever other links are open, and returns the dialer's end of its TLS. */
async function openWebrtc(b: PinnedBridge, to: Member, pairId = 'webrtc'): Promise<LinkDataChannel> {
  const { client, server } = rawPair();
  await b.links.accept(to.entry, pairId, description.replace('m=', `a=x-ftown-peer-tls:1 ${to.tls.fingerprint256}\r\nm=`));
  const { end, ready } = farEnd(b, to, client, false);
  const open = b.next('open');
  b.dataChannel(server);
  await Promise.all([open, ready]);
  return end;
}
const envelope = (from: Member, to: Member, channel: string): SecureEnvelope => ({
  type: 'ftown_encrypted', version: 1, senderId: from.id, recipientId: to.id, ownerId: Buffer.alloc(32).toString('base64url'),
  bridgeId: to.entry.bridgeId, channel, purpose: 'application', messageId: randomUUID(), createdAt: 1, expiresAt: 2, receiverEpoch: null,
  enc: Buffer.alloc(65, 4).toString('base64url'), ciphertext: Buffer.alloc(16).toString('base64url'),
});
const unsent = (error: unknown) => error instanceof PeerLinkError && error.reason === 'unsent';
const lost = (error: unknown) => error instanceof PeerLinkError && error.reason === 'lost';

test('a tunnel is adopted only for a pinned, permitted peer through another listed bridge, with a free pair id and link slot', async t => {
  const [self, other, carrier] = await members();
  const cases: [string, (b: PinnedBridge) => { via?: Member } | void, boolean?][] = [
    ['everything in order', () => {}, true],
    ['31 other links', b => { for (let i = 0; i < 31; i++) openLan(b, other, `lan-${i}`); }, true],
    ['32 other links', b => { for (let i = 0; i < 32; i++) openLan(b, other, `lan-${i}`); }],
    ['no pin', b => { b.pins.delete(other.id); }],
    ['a malformed pin', b => { b.pins.set(other.id, other.tls.fingerprint256.toLowerCase()); }],
    ['a revoked peer', b => { b.trust.accepts = bridgeId => bridgeId !== 'other'; }],
    ['a retired fingerprint', b => { b.trust.acceptsFingerprint = (id, value) => id !== other.id || value !== other.tls.fingerprint256; }],
    ['no hybrid TLS', b => { b.hybridTls.available = false; }],
    ['no independent trust', b => { b.hybridTls.independentTrust = undefined; }],
    ['an unlisted peer', b => { b.peers = [carrier.entry]; }],
    ['an unlisted carrier', b => { b.peers = [other.entry]; }],
    ['the peer as its own carrier', () => ({ via: other })],
    ['a pair id in use', b => { openLan(b, other, 'forwarded'); }],
    ['a stopped bridge', b => { b.links.closeAll(); }],
  ];
  for (const [name, arrange, adopted = false] of cases) {
    const b = pinnedBridge(t, self, [other, carrier]);
    const via = arrange(b)?.via ?? carrier;
    const before = b.links['links'].size;
    assert.equal(b.links.adoptForwarded(other.id, 'forwarded', rawPair().client, false, via.id), adopted, name);
    assert.equal(b.links['links'].size, before + (adopted ? 1 : 0), name);
  }
});

test('two bridges open a forwarded link end to end, and the server end stays silent until the client speaks', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const a = pinnedBridge(t, self, [other, carrier]), b = pinnedBridge(t, other, [self, carrier]);
  const { client, server, order } = rawPair();
  const held = Promise.withResolvers<void>(); client.gate = held.promise;
  const opened = Promise.all([a.next('open'), b.next('open')]);
  const id = randomUUID();
  // The server end starts first, so anything it wrote unprompted would come before the client's first bytes.
  assert.equal(b.links.adoptForwarded(self.id, id, server, true, carrier.id), true);
  assert.equal(a.links.adoptForwarded(other.id, id, client, false, carrier.id), true);
  await client.wrote.promise;
  assert.equal(order.includes('server'), false);
  assert.deepEqual([a.links.network('other'), b.links.network('self')], [null, null]);
  held.resolve(); await opened;
  assert.ok(order.includes('server'));
  for (const [side, to] of [[a, 'other'], [b, 'self']] as const) {
    assert.equal(side.links.network(to), 'forwarded');
    assert.equal(side.links.via(to), 'carrier');
    assert.equal(side.links.protection(to), 'pinned-pq-tls');
    assert.equal(side.links.physicalProtection(to), null);
    assert.equal(side.links.channel(to), peerLinkChannel(to, id));
    assert.equal(side.links.channel(to, true), null);
    assert.deepEqual(side.calls, [['tlsOpened', id], ['open', to]]);
  }
});

test('a tunnel to a bridge with another identity than the pinned one never opens on either end', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  for (const wrong of ['client', 'server']) {
    const a = pinnedBridge(t, self, [other, carrier]), b = pinnedBridge(t, other, [self, carrier]);
    if (wrong === 'client') a.pins.set(other.id, carrier.tls.fingerprint256); else b.pins.set(self.id, carrier.tls.fingerprint256);
    const { client, server } = rawPair();
    assert.equal(b.links.adoptForwarded(self.id, 'pair', server, true, carrier.id), true);
    assert.equal(a.links.adoptForwarded(other.id, 'pair', client, false, carrier.id), true);
    await Promise.all([client.gone.promise, server.gone.promise]);
    assert.deepEqual([a.calls, b.calls, a.links['links'].size, b.links['links'].size], [[], [], 0, 0], wrong);
  }
});

test('LAN is preferred to WebRTC and WebRTC to forwarded, whatever the opening order, and a lost link falls back', { timeout: 30_000 }, async t => {
  const [self, other, carrier] = await members();
  const rank: PeerLinkNetwork[] = ['lan', 'webrtc', 'forwarded'];
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const b = pinnedBridge(t, self, [other, carrier]);
    const up = new Map<PeerLinkNetwork, LinkDataChannel>();
    const check = () => {
      const best = rank.find(network => up.has(network)) ?? null;
      const physical = best === 'forwarded' ? null : best;
      assert.deepEqual([b.links.network('other'), b.links.via('other'), b.links.channel('other'), b.links.channel('other', true), b.links.physicalProtection('other')],
        [best, best === 'forwarded' ? 'carrier' : null, best && outbound(best), physical && outbound(physical), physical && 'pinned-pq-tls'], order.join());
    };
    for (const network of order.map(index => rank[index])) {
      up.set(network, network === 'lan' ? openLan(b, other) : network === 'webrtc' ? await openWebrtc(b, other) : await openForwarded(b, other, carrier));
      check();
    }
    for (const network of rank) { up.get(network)!.close(); up.delete(network); check(); }
  }
});

test('a forwarded link reports open but leaves direct dialing, its backoff, user floor and last outcome alone; a LAN link resets them', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  let now = 0, dials = 0, lanDials = 0;
  const b = pinnedBridge(t, self, [other, carrier], { now: () => now, factory: () => { dials++; throw new Error('factory'); } });
  b.links.setLan({ dial: async () => { lanDials++; return false; }, close() {} });
  const dial = (discovery?: 'user') => b.links.ensure(other.entry, async () => ({ sdp: description }), { discovery });
  await dial(); await dial('user');
  const last = b.links.lastDial('other');
  assert.equal(last?.outcome, 'no-signal'); assert.equal(dials, 2);

  await openForwarded(b, other, carrier);
  assert.deepEqual(b.calls.filter(([name]) => name === 'open'), [['open', 'other']]);
  assert.equal(b.links.lastDial('other'), last);
  assert.equal(await dial(), false); assert.equal(await dial('user'), false);
  assert.equal(dials, 2);
  now = 60_000;
  assert.equal(await dial(), false); assert.equal(dials, 3);
  assert.equal(await dial(), false); assert.equal(dials, 3); // the failure backed off again
  assert.equal(await dial('user'), false); assert.equal(dials, 4);
  assert.equal(await b.links.ensureLan(other.entry), false); assert.equal(lanDials, 1);

  const lan = openLan(b, other);
  assert.equal(b.calls.filter(([name]) => name === 'open').length, 2);
  assert.equal(b.links.lastDial('other'), undefined);
  assert.equal(await dial(), true); assert.equal(await b.links.ensureLan(other.entry), true);
  assert.deepEqual([dials, lanDials], [4, 1]);
  lan.close();
  await dial(); await dial('user');
  assert.equal(dials, 6);
});

test('binary frames of a physical link are offered to the forwarder first, those of a forwarded link never', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const b = pinnedBridge(t, self, [other, carrier]);
  const frame = Buffer.from('frame');
  const lan = openLan(b, other);
  b.calls.length = 0; b.consumes = true;
  lan.receive(frame);
  assert.deepEqual(b.calls, [['receive', other.id, inbound('lan'), frame]]);
  b.calls.length = 0; b.consumes = false;
  lan.receive(frame);
  assert.deepEqual(b.calls, [['receive', other.id, inbound('lan'), frame], ['binary', other.id, inbound('lan'), frame]]);
  const end = await openForwarded(b, other, carrier);
  b.calls.length = 0;
  const handled = b.next('binary');
  end.sendMessageBinary!(frame); await handled;
  assert.deepEqual(b.calls, [['binary', other.id, inbound('forwarded'), frame]]);
});

test('the forwarder learns of closed physical links, roster changes and shutdown, but not of closed forwarded links', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const b = pinnedBridge(t, self, [other, carrier]);
  const seen = () => b.calls.splice(0);
  const end = await openForwarded(b, other, carrier);
  const lan = openLan(b, other);
  seen();
  end.close();
  assert.deepEqual(b.links.status(), [{ bridgeId: 'other', pairId: 'lan' }]);
  assert.deepEqual(seen(), []);
  lan.close();
  assert.deepEqual(seen(), [['outerClosed', other.id, inbound('lan')]]);
  openLan(b, other); openLan(b, carrier, 'carrier-lan'); seen();
  b.revoke(other.id);
  assert.deepEqual(seen(), [['outerClosed', other.id, inbound('lan')], ['rosterChanged']]);
  b.links.revalidate();
  assert.deepEqual(seen(), [['rosterChanged']]);
  b.links.closeAll();
  assert.deepEqual(seen(), [['close'], ['outerClosed', carrier.id, inbound('carrier-lan')]]);
});

test('a request or frame goes on exactly the link it names, and new ones move to a LAN link that opens later', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const b = pinnedBridge(t, self, [other, carrier]);
  const signal = new AbortController().signal;
  const end = await openForwarded(b, other, carrier);
  const lan = openLan(b, other);
  const arrived = new Promise(resolve => end.onMessage(resolve));
  await b.links.sendBinary('other', Buffer.from('named'), signal, outbound('forwarded'));
  assert.deepEqual(await arrived, Buffer.from('named'));
  assert.deepEqual(lan.sent, []);
  await b.links.sendBinary('other', Buffer.from('best'), signal);
  assert.deepEqual(lan.sent.splice(0), [Buffer.from('best')]);

  const request = envelope(self, other, b.links.channel('other')!);
  const answered = b.links.exchange('other', request, 1_000);
  assert.equal(new FrameAssembler().push(String(lan.sent.splice(0)[0])), JSON.stringify(request));
  const answer = { ...envelope(other, self, inbound('lan')), messageId: request.messageId };
  for (const part of frameMessage(JSON.stringify(answer))) lan.receive(part);
  assert.deepEqual(await answered, answer);

  end.close();
  await assert.rejects(b.links.sendBinary('other', Buffer.from('late'), signal, outbound('forwarded')), unsent);
  assert.deepEqual(lan.sent, []);
});

test('tunnels are carried only on an open, pinned link of its own, named exactly', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const b = pinnedBridge(t, self, [other, carrier]);
  const signal = new AbortController().signal, frame = Buffer.from('tunnel');
  const refused = async (links: PeerLinks, endpointId: string, channel: string) => {
    assert.equal(links.isForwardChannel(endpointId, channel), false, channel);
    assert.equal(links.forwardRequestChannel(endpointId, channel), null, channel);
    await assert.rejects(links.sendForward(endpointId, channel, frame, signal), unsent, channel);
  };
  await openForwarded(b, other, carrier);
  assert.equal(b.links.forwardChannel(other.id), null);
  await refused(b.links, other.id, inbound('forwarded'));

  const lans = ['first', 'second'].map(pairId => openLan(b, other, pairId));
  assert.equal(b.links.forwardChannel(other.id), inbound('first'));
  for (const pairId of ['first', 'second']) {
    assert.equal(b.links.isForwardChannel(other.id, inbound(pairId)), true);
    assert.deepEqual(b.links.forwardRequestChannel(other.id, inbound(pairId)), { bridgeId: 'other', channel: outbound(pairId) });
  }
  await b.links.sendForward(other.id, inbound('second'), frame, signal);
  assert.deepEqual(lans.map(lan => lan.sent), [[], [frame]]);
  await refused(b.links, other.id, inbound('forwarded'));
  await refused(b.links, other.id, outbound('second'));
  await refused(b.links, carrier.id, inbound('second'));

  // Withdrawn trust or membership counts at once, before the link itself is closed.
  b.trust.accepts = () => false;
  assert.equal(b.links.forwardChannel(other.id), null); await refused(b.links, other.id, inbound('second'));
  b.trust.accepts = undefined; b.peers = [carrier.entry];
  assert.equal(b.links.forwardChannel(other.id), null); await refused(b.links, other.id, inbound('second'));

  const classical = fixture(false, false);
  t.after(() => classical.links.closeAll());
  let pairId = '';
  assert.equal(await classical.links.ensure(peer, async offer => { pairId = offer.pairId; return { sdp: description }; }), true);
  assert.equal(classical.links.forwardChannel(peer.endpoint.id), null);
  await refused(classical.links, peer.endpoint.id, inbound(pairId));
});

test('a request that arrives on a forwarded link is marked so and answered there; on a LAN link the mark is absent', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const routes: InboundTransportContext[] = [];
  const answer = envelope(self, other, outbound('answer'));
  const b = pinnedBridge(t, self, [other, carrier], { execute: async (_packet, route) => { routes.push(route); return answer; } });
  const parts = (pairId: string) => frameMessage(JSON.stringify(envelope(other, self, inbound(pairId))));
  const route = (pairId: string) => ({ transport: 'bridge-link', channel: inbound(pairId), bridgeId: 'self', pairId, authenticatedEndpointId: other.id });

  const end = await openForwarded(b, other, carrier);
  const answered = new Promise(resolve => end.onMessage(resolve));
  for (const part of parts('forwarded')) end.sendMessage(part);
  assert.equal(new FrameAssembler().push(String(await answered)), JSON.stringify(answer));
  assert.deepEqual(routes.splice(0), [{ ...route('forwarded'), forwarded: true }]);

  const lan = openLan(b, other);
  const sent = new Promise<void>(resolve => { lan.onSent = resolve; });
  for (const part of parts('lan')) lan.receive(part);
  await sent;
  assert.deepEqual(routes, [route('lan')]);
});

test('an idle forwarded link closes and never retires the LAN link kept for the workspace', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let attached = 0;
  const b = pinnedBridge(t, self, [other, carrier], { timings: { idleMs: 1_000 },
    roster: { attach: () => { attached++; return { draining: () => false, receive() {}, close() {} }; }, close() {} } });
  // The LAN link is checked first, while the forwarded one is still open and has the pair id that would win a tie.
  openLan(b, other, 'b-lan');
  await openForwarded(b, other, carrier, 'a-forwarded');
  assert.equal(attached, 2);
  t.mock.timers.tick(999);
  assert.equal(b.links.status().length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(b.links.status(), [{ bridgeId: 'other', pairId: 'b-lan' }]);
  t.mock.timers.tick(1_000);
  assert.deepEqual(b.links.status(), [{ bridgeId: 'other', pairId: 'b-lan' }]);
});

/** Adds a port forwarder that records into `b.calls` too. */
function attachPorts(b: PinnedBridge) {
  const ports = { consumes: false };
  b.links.setPortForwarder({ receive: (...args) => { b.calls.push(['port', ...args]); return ports.consumes; },
    linkClosed: (...args) => { b.calls.push(['linkClosed', ...args]); }, rosterChanged: () => { b.calls.push(['port roster']); } });
  return ports;
}

test('a port stream names one exact open link, of its own or forwarded, for its requests and frames', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const b = pinnedBridge(t, self, [other, { ...carrier, entry: { ...carrier.entry, label: 'Carrier' } }]);
  const signal = new AbortController().signal, frame = Buffer.from('stream');
  const refused = async (endpointId: string, channel: string, error = unsent) => {
    assert.equal(b.links.isLinkOpen(endpointId, channel), false, channel);
    assert.equal(b.links.linkRequestChannel(endpointId, channel), null, channel);
    await assert.rejects(b.links.sendOnLink(endpointId, channel, frame, signal), error, channel);
  };
  assert.equal(b.links.preferredLink('other'), null);
  await refused(other.id, inbound('forwarded'));

  const end = await openForwarded(b, other, carrier);
  const forwarded = { endpointId: other.id, channel: inbound('forwarded'), network: 'forwarded' };
  assert.deepEqual(b.links.preferredLink('other'), { ...forwarded, via: 'Carrier' });

  const lan = openLan(b, other);
  assert.deepEqual(b.links.preferredLink('other'), { endpointId: other.id, channel: inbound('lan'), network: 'lan' });
  for (const pairId of ['forwarded', 'lan']) {
    assert.equal(b.links.isLinkOpen(other.id, inbound(pairId)), true, pairId);
    assert.deepEqual(b.links.linkRequestChannel(other.id, inbound(pairId)), { bridgeId: 'other', channel: outbound(pairId) });
    await refused(carrier.id, inbound(pairId));
    await refused(other.id, outbound(pairId));
  }
  const arrived = new Promise(resolve => end.onMessage(resolve));
  await b.links.sendOnLink(other.id, inbound('forwarded'), frame, signal);
  assert.deepEqual(await arrived, frame);
  assert.deepEqual(lan.sent, []);
  await b.links.sendOnLink(other.id, inbound('lan'), frame, signal);
  assert.deepEqual(lan.sent, [frame]);

  // Withdrawn trust or membership counts at once, before the link itself is closed.
  b.trust.accepts = () => false;
  assert.equal(b.links.preferredLink('other'), null);
  for (const pairId of ['forwarded', 'lan']) await refused(other.id, inbound(pairId), lost);
  b.trust.accepts = undefined; b.peers = [carrier.entry];
  assert.equal(b.links.preferredLink('other'), null);
  for (const pairId of ['forwarded', 'lan']) await refused(other.id, inbound(pairId), lost);
  b.peers = [other.entry, carrier.entry];
  assert.deepEqual(lan.sent, [frame]);
  lan.close();
  await refused(other.id, inbound('lan'));
  assert.deepEqual(b.links.preferredLink('other'), { ...forwarded, via: 'Carrier' });
});

test('a forwarded link through a bridge without a label is named by its id, and port streams may use an unpinned link', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const b = pinnedBridge(t, self, [other, { ...carrier, entry: { ...carrier.entry, label: '' } }]);
  await openForwarded(b, other, carrier);
  assert.equal(b.links.preferredLink('other')?.via, 'carrier');

  const classical = fixture(false, false);
  t.after(() => classical.links.closeAll());
  let pairId = '';
  assert.equal(await classical.links.ensure(peer, async offer => { pairId = offer.pairId; return { sdp: description }; }), true);
  const link = classical.links.preferredLink(peer.bridgeId);
  assert.equal(link?.network, 'webrtc');
  assert.equal(classical.links.isLinkOpen(peer.endpoint.id, link!.channel), true);
  assert.deepEqual(classical.links.linkRequestChannel(peer.endpoint.id, link!.channel), { bridgeId: peer.bridgeId, channel: peerLinkChannel(peer.bridgeId, pairId) });
});

test('a binary frame goes to the tunnel forwarder on a link of its own, then to the port forwarder, then to the binary handler', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const b = pinnedBridge(t, self, [other, carrier]);
  const ports = attachPorts(b);
  const frame = Buffer.from('frame'), names = () => b.calls.splice(0).map(call => call[0]);
  const lan = openLan(b, other);
  b.calls.length = 0;
  lan.receive(frame);
  assert.deepEqual(b.calls.splice(0), ['receive', 'port', 'binary'].map(name => [name, other.id, inbound('lan'), frame]));
  ports.consumes = true; lan.receive(frame);
  assert.deepEqual(names(), ['receive', 'port']);
  b.consumes = true; lan.receive(frame);
  assert.deepEqual(names(), ['receive']);

  const end = await openForwarded(b, other, carrier);
  b.calls.length = 0; ports.consumes = false;
  const handled = b.next('binary');
  end.sendMessageBinary!(frame); await handled;
  assert.deepEqual(b.calls.splice(0), ['port', 'binary'].map(name => [name, other.id, inbound('forwarded'), frame]));
});

test('the port forwarder learns of every closed link, and of roster changes once their links are closed', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const b = pinnedBridge(t, self, [other, carrier]);
  attachPorts(b);
  const seen = () => b.calls.splice(0);
  const closedLan = [['outerClosed', other.id, inbound('lan')], ['linkClosed', other.id, inbound('lan')]];
  const closedForwarded = ['linkClosed', other.id, inbound('forwarded')];
  const lan = openLan(b, other);
  const end = await openForwarded(b, other, carrier);
  seen();
  end.close();
  assert.deepEqual(seen(), [closedForwarded]);
  lan.close();
  assert.deepEqual(seen(), closedLan);

  openLan(b, other); await openForwarded(b, other, carrier); seen();
  b.revoke(other.id);
  assert.deepEqual(seen(), [...closedLan, closedForwarded, ['rosterChanged'], ['port roster']]);
  openLan(b, other); await openForwarded(b, other, carrier); seen();
  b.peers = [carrier.entry];
  b.links.revalidate();
  assert.deepEqual(seen(), [...closedLan, closedForwarded, ['rosterChanged'], ['port roster']]);
});

/** Mocked clock that moves in small steps, because a timer armed during a tick counts from the end of that tick. */
function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  return (ms: number) => { for (let left = ms; left > 0; left -= 500) t.mock.timers.tick(Math.min(500, left)); };
}

for (const kind of ['lan', 'forwarded'] as const) {
  test(`a held ${kind} link outlives its idle period and closes one period after the last release`, { timeout: 15_000 }, async t => {
    const [self, other, carrier] = await members();
    const advance = clock(t);
    const b = pinnedBridge(t, self, [other, carrier], { timings: { idleMs: 60_000 } });
    if (kind === 'lan') openLan(b, other); else await openForwarded(b, other, carrier);
    const channel = inbound(kind), open = () => b.links.isLinkOpen(other.id, channel);
    const first = b.links.holdLink(channel), second = b.links.holdLink(channel);
    advance(300_000);
    assert.equal(open(), true);
    first(); first();
    advance(310_000);
    assert.equal(open(), true);
    second();
    advance(20_000);
    second(); first();
    advance(39_999);
    assert.equal(open(), true);
    advance(1);
    assert.equal(open(), false);
  });
}

test('a hold names the channel this bridge receives on; any other changes nothing', async t => {
  const [self, other] = await members();
  const advance = clock(t);
  const b = pinnedBridge(t, self, [other], { timings: { idleMs: 60_000 } });
  openLan(b, other);
  for (const channel of [outbound('lan'), inbound('unknown')]) b.links.holdLink(channel);
  advance(60_000);
  assert.equal(b.links.isLinkOpen(other.id, inbound('lan')), false);
});

test('a held link of its own is checked once per idle period and sends nothing', async t => {
  const [self, other] = await members();
  const advance = clock(t);
  const b = pinnedBridge(t, self, [other], { timings: { idleMs: 60_000 } });
  const lan = openLan(b, other);
  b.links.holdLink(inbound('lan'));
  const timers = t.mock.method(globalThis, 'setTimeout');
  advance(600_000);
  assert.equal(timers.mock.callCount(), 10);
  assert.deepEqual(lan.sent, []);
});

test('a held forwarded link sends a one-byte frame every half idle period from the first hold until the last release', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const advance = clock(t);
  const b = pinnedBridge(t, self, [other, carrier], { timings: { idleMs: 60_000 } });
  const end = await openForwarded(b, other, carrier);
  const signal = new AbortController().signal, channel = inbound('forwarded'), mark = Buffer.from('mark');
  let received = 0, arrived = () => {};
  end.onMessage(message => { if (Buffer.from(message as Buffer).equals(mark)) arrived(); else { assert.equal((message as Buffer).length, 1); received++; } });
  /** Keepalives that arrived since the last call: the channel is ordered, so all sent before the mark are counted. */
  const keepalives = async () => {
    const marked = new Promise<void>(resolve => { arrived = resolve; });
    await b.links.sendOnLink(other.id, channel, mark, signal); await marked;
    return received - (received = 0);
  };
  advance(50_000);
  const first = b.links.holdLink(channel);
  advance(29_999);
  assert.equal(await keepalives(), 0);
  advance(1);
  assert.equal(await keepalives(), 1);
  advance(10_000);
  const second = b.links.holdLink(channel);
  advance(20_000);
  assert.equal(await keepalives(), 1);
  first();
  advance(90_000);
  assert.equal(await keepalives(), 3);

  // While trust is withdrawn nothing can be sent. The failure ends neither the link nor the later keepalives.
  b.trust.accepts = () => false;
  advance(30_000);
  b.trust.accepts = undefined;
  assert.equal(await keepalives(), 0);
  advance(30_000);
  assert.equal(await keepalives(), 1);

  second();
  advance(59_999);
  assert.equal(await keepalives(), 0);
});

test('a one-byte binary frame counts as traffic and is handed to nobody', { timeout: 15_000 }, async t => {
  const [self, other, carrier] = await members();
  const advance = clock(t);
  const b = pinnedBridge(t, self, [other, carrier], { timings: { idleMs: 60_000 } });
  attachPorts(b);
  const lan = openLan(b, other);
  advance(50_000);
  const end = await openForwarded(b, other, carrier);
  b.calls.length = 0;
  lan.receive(Buffer.of(0));
  const handled = b.next('binary');
  end.sendMessageBinary!(Buffer.of(0)); end.sendMessageBinary!(Buffer.of(0, 0)); await handled;
  assert.deepEqual(b.calls, ['port', 'binary'].map(name => [name, other.id, inbound('forwarded'), Buffer.of(0, 0)]));
  advance(59_999);
  assert.equal(b.links.isLinkOpen(other.id, inbound('lan')), true);
  advance(1);
  assert.equal(b.links.isLinkOpen(other.id, inbound('lan')), false);
});

const FULL = 2 * 1024 * 1024;
/** A LAN socket whose send buffer the test drains. */
class SlowChannel extends LanChannel {
  buffered = 0;
  reads = 0;
  bufferedAmount() { this.reads++; return this.buffered; }
  protected wrote(bytes: number) { this.buffered += bytes; }
  override sendMessage(message: string) { this.wrote(Buffer.byteLength(message)); return super.sendMessage(message); }
  override sendMessageBinary(message: Buffer) { this.wrote(message.length); return super.sendMessageBinary(message); }
}
/** Like TLS over a tunnel: a write counts twice for 300 ms, as plaintext and as ciphertext, and then once with 27 bytes of overhead. */
class DoubleChannel extends SlowChannel {
  protected override wrote(bytes: number) {
    this.buffered += 2 * bytes;
    setTimeout(() => { this.buffered -= bytes - 27; }, 300);
  }
}
/** A link over a SlowChannel that holds one written frame of `fill` bytes, with a mocked clock. `checks` counts reads of the roster and of the trust store. */
async function slowLink(t: TestContext, { dc = new SlowChannel(), fill = FULL + 100 }: { dc?: SlowChannel; fill?: number } = {}) {
  const [self, other] = await members();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const checks = { roster: 0, trust: 0 };
  const lines: string[] = [];
  let sendRoster: (frame: string) => boolean = () => false;
  const b: PinnedBridge = pinnedBridge(t, self, [other], { now: () => Date.now(), peers: () => { checks.roster++; return b.peers; }, log: line => { lines.push(line); },
    roster: { attach: (_peer, send) => { sendRoster = send; return { draining: () => false, receive() {}, close() {} }; }, close() {} } });
  b.trust.accepts = () => { checks.trust++; return true; };
  assert.equal(b.links.adoptLan(other.entry, 'lan', dc, other.tls.fingerprint256), true);
  const send = (frame: Buffer, signal = new AbortController().signal) => b.links.sendOnLink(other.id, inbound('lan'), frame, signal);
  await send(Buffer.alloc(fill));
  dc.sent = []; dc.reads = checks.roster = checks.trust = 0;
  /** Sends and records the outcome under the frame's text. */
  const outcomes: string[] = [];
  const track = (name: string, signal?: AbortSignal) => send(Buffer.from(name), signal).then(() => { outcomes.push(`${name} sent`); },
    (error: unknown) => { outcomes.push(`${name} ${error instanceof PeerLinkError ? error.reason : String(error)}`); });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  const advance = async (ms: number) => { for (let left = ms; left > 0; left -= 100) await tick(Math.min(left, 100)); };
  /** The clock moves on while no timer runs, as when the computer sleeps; then everything that is due runs at once. */
  const sleep = async (ms: number) => { t.mock.timers.setTime(Date.now() + ms); await tick(1); };
  const seen = async () => { await settle(); return outcomes.splice(0); };
  /** A request that stays unanswered; it rejects when the link closes. */
  const request = (timeoutMs = 300_000) => { void b.links.exchange('other', envelope(self, other, outbound('lan')), timeoutMs, false, 15_000).then(() => {}, () => {}); };
  const hold = () => b.links.holdLink(inbound('lan'));
  /** A request with its outcome, and how to answer it. */
  const ask = ({ timeoutMs, close, silentMs, wait }: { timeoutMs: number; close?: boolean; silentMs?: number; wait?: ExchangeWait }) => {
    const packet = envelope(self, other, outbound('lan'));
    return { reply: () => { for (const part of frameMessage(JSON.stringify({ ...envelope(other, self, inbound('lan')), messageId: packet.messageId }))) dc.receive(part); },
      outcome: b.links.exchange('other', packet, timeoutMs, close, silentMs, wait).then(() => 'answered', (error: unknown) => error instanceof PeerLinkError ? error.reason : (error as Error).message) };
  };
  /** Requests that hold a place on the link. */
  const waiting = () => { const { links } = b.links as unknown as { links: Set<{ pending: Map<string, unknown> }> }; return [...links].reduce((sum, link) => sum + link.pending.size, 0); };
  return { b, dc, checks, send, hold, track, tick, advance, sleep, seen, settle, request, ask, waiting, roster: (frame = 'frame') => sendRoster(frame), open: () => b.links.isLinkOpen(other.id, inbound('lan')),
    reason: () => /, ([^,]+)\)$/.exec(lines.at(-1) ?? '')?.[1], sent: () => dc.sent.splice(0).map(String) };
}

test('128 senders on a full link cost one poll of the buffer and one trust check per frame, and their frames leave in order', async t => {
  const { dc, checks, track, tick, seen, sent } = await slowLink(t);
  const names = Array.from({ length: 128 }, (_, index) => `frame ${index}`);
  for (const name of names) void track(name);
  for (let i = 0; i < 500; i++) await tick(2);
  assert.ok(dc.reads >= 500 && dc.reads <= 502, `${dc.reads} reads`);
  assert.deepEqual(checks, { roster: 0, trust: 0 });
  assert.deepEqual(await seen(), []);
  dc.buffered = 0;
  await tick(2);
  assert.deepEqual(sent(), names);
  assert.deepEqual(await seen(), names.map(name => `${name} sent`));
  assert.deepEqual(checks, { roster: 128, trust: 128 });

  // With nobody waiting there is no poll, and a frame with room leaves before the call returns.
  dc.reads = 0;
  await tick(2); await tick(2);
  assert.equal(dc.reads, 0);
  void track('direct');
  assert.deepEqual(sent(), ['direct']);
  assert.deepEqual(checks, { roster: 129, trust: 129 });
});

test('a frame that finds room still goes behind those that wait', async t => {
  const { dc, track, tick, sent } = await slowLink(t);
  void track('first');
  dc.buffered = 0;
  void track('second');
  assert.deepEqual(sent(), []);
  await tick(2);
  assert.deepEqual(sent(), ['first', 'second']);
});

test('on a slowly draining link every stream gets its turn, however long a round takes', async t => {
  const { dc, send, tick } = await slowLink(t);
  const turns = Array<number>(96).fill(0);
  let failed = 0, stopped = false;
  const frame = Buffer.alloc(60 * 1024);
  const streams = turns.map(async (_, index) => { while (!stopped) try { await send(frame); turns[index]++; } catch { failed++; return; } });
  // 250 kB/s for 60 s: one round of 96 frames takes over 23 s.
  for (let i = 0; i < 3_000; i++) { dc.buffered = Math.max(0, dc.buffered - 5_000); await tick(20); }
  assert.equal(failed, 0);
  assert.ok(Math.min(...turns) >= 2 && Math.max(...turns) - Math.min(...turns) <= 1, turns.join());
  stopped = true; dc.close();
  await Promise.all(streams);
});

test('a buffer that stands still for 45 s and then empties at once drops nobody', async t => {
  const { dc, track, advance, seen, sent, open } = await slowLink(t);
  void track('a'); void track('b');
  for (let round = 0; round < 3; round++) {
    await advance(45_000);
    assert.deepEqual(await seen(), []);
    dc.buffered = 0;
    await advance(100);
    assert.deepEqual([sent(), await seen()], [['a', 'b'], ['a sent', 'b sent']]);
    dc.buffered = FULL + 1;
    void track('a'); void track('b');
  }
  assert.equal(open(), true);
});

test('a link whose full buffer shows no life for 60 s closes, which fails every waiting sender', async t => {
  const { dc, send, track, advance, seen, open, reason } = await slowLink(t);
  void track('a');
  await advance(50_000);
  void track('b');
  // Growth is no life.
  dc.buffered += 1_000;
  await advance(9_900);
  assert.deepEqual([open(), await seen()], [true, []]);
  await advance(100);
  assert.deepEqual([open(), reason(), await seen()], [false, 'send stalled', ['a lost', 'b lost']]);
  await assert.rejects(send(Buffer.from('late')), unsent);
});

test('a full link stays open while anything arrives, or while its buffer shrinks at all', async t => {
  const { dc, track, advance, seen, open } = await slowLink(t);
  void track('a');
  for (const life of [() => dc.receive(Buffer.of(0)), () => dc.receive(Buffer.from('frame')), () => dc.receive(ROSTER_PREFIX), () => { dc.buffered -= 1; }]) {
    await advance(59_000);
    life();
  }
  await advance(59_900);
  assert.deepEqual([open(), await seen()], [true, []]);
  await advance(200);
  assert.equal(open(), false);
});

test('time without traffic does not count when frames start to wait, whatever is sent first', async t => {
  for (const first of ['binary', 'text', 'roster'] as const) {
    t.mock.timers.reset();
    const { dc, track, tick, advance, request, roster, open } = await slowLink(t, { dc: new DoubleChannel() });
    // The check of this request sees the buffer empty, so nothing is left to drain when the quiet hour starts.
    request();
    await advance(300);
    dc.buffered = 0;
    await advance(14_700);
    dc.receive(Buffer.of(0));
    for (let minutes = 0; minutes < 60; minutes++) await tick(60_000);
    if (first === 'text') request(); else if (first === 'roster') roster();
    void track('burst');
    dc.buffered += FULL;
    void track('waits');
    // The request must not decide here.
    await advance(14_000);
    assert.equal(open(), true, first);
    dc.receive(Buffer.of(0));
    await advance(59_900);
    assert.equal(open(), true, first);
    await advance(200);
    assert.equal(open(), false, first);
  }
});

test('what left the buffer between two writes counts as life, although it holds more than before the first', async t => {
  for (const first of ['binary', 'text'] as const) {
    t.mock.timers.reset();
    const { dc, track, advance, roster, open } = await slowLink(t);
    dc.buffered = 0;
    if (first === 'text') roster('x'.repeat(100_000)); else void track('x'.repeat(100_000));
    await advance(50_000);
    dc.buffered -= 10_000;
    void track('y');
    dc.buffered += FULL;
    void track('waits');
    await advance(59_900);
    assert.equal(open(), true, first);
    await advance(100);
    assert.equal(open(), false, first);
  }
});

test('waiting senders fail at once when the link closes, at the next poll when its channel ended, and none is sent once trust is withdrawn', async t => {
  const closing = await slowLink(t);
  void closing.track('a'); void closing.track('b');
  closing.dc.close();
  assert.deepEqual(await closing.seen(), ['a lost', 'b lost']);
  closing.dc.reads = 0;
  await closing.tick(2);
  assert.equal(closing.dc.reads, 0);
  await assert.rejects(closing.send(Buffer.from('late')), unsent);

  t.mock.timers.reset();
  const ended = await slowLink(t);
  void ended.track('a'); void ended.track('b');
  ended.dc.live = false;
  await ended.tick(2);
  assert.deepEqual(await ended.seen(), ['a lost', 'b lost']);

  t.mock.timers.reset();
  const withdrawn = await slowLink(t);
  void withdrawn.track('a'); void withdrawn.track('b');
  withdrawn.b.peers = [];
  withdrawn.dc.buffered = 0;
  await withdrawn.tick(2);
  assert.deepEqual([withdrawn.sent(), await withdrawn.seen()], [[], ['a lost', 'b lost']]);
});

test('an abort takes only its own frame out of the queue, at once and with its reason', async t => {
  const { dc, track, tick, seen, sent } = await slowLink(t);
  const abort = new AbortController(), kept = new AbortController();
  void track('a', kept.signal); void track('b', abort.signal); void track('c', kept.signal);
  abort.abort('stopped');
  assert.deepEqual(await seen(), ['b stopped']);
  dc.buffered = 0;
  await tick(2);
  assert.deepEqual([sent(), await seen()], [['a', 'c'], ['a sent', 'c sent']]);
  assert.equal(getEventListeners(kept.signal, 'abort').length, 0);

  void track('d', abort.signal);
  assert.deepEqual([sent(), await seen()], [[], ['d stopped']]);

  dc.buffered = FULL + 1;
  const last = new AbortController();
  void track('e', last.signal); last.abort('stopped');
  assert.deepEqual(await seen(), ['e stopped']);
  dc.reads = 0;
  await tick(2);
  assert.equal(dc.reads, 0);
});

test('a link on which nothing arrives after a request is closed after silentMs; any message, or the answer, keeps it', async t => {
  const [self, other] = await members();
  const advance = clock(t);
  const lines: string[] = [];
  const b = pinnedBridge(t, self, [other], { log: line => { lines.push(line); },
    roster: { attach: () => ({ draining: () => false, receive() {}, close() {} }), close() {} } });
  const open = () => b.links.isLinkOpen(other.id, inbound('lan'));
  const request = (silentMs?: number) => {
    const packet = envelope(self, other, outbound('lan'));
    const answer = { ...envelope(other, self, inbound('lan')), messageId: packet.messageId };
    return { answer, answered: b.links.exchange('other', packet, 30_000, false, silentMs), reply: () => { for (const part of frameMessage(JSON.stringify(answer))) lan.receive(part); } };
  };
  let lan = openLan(b, other);
  lan.receive(Buffer.from('before'));
  const silent = request(15_000);
  const failed = assert.rejects(silent.answered, lost);
  advance(14_999);
  assert.equal(open(), true);
  advance(1);
  assert.equal(open(), false);
  await failed;
  assert.match(lines.at(-1)!, /no answer\)$/);

  const [part] = frameMessage(JSON.stringify({ ...envelope(other, self, inbound('lan')), purpose: 'welcome' }));
  for (const [name, message] of [['text', part], ['binary', Buffer.from('frame')], ['keepalive', Buffer.of(0)], ['roster', ROSTER_PREFIX]] as const) {
    lan = openLan(b, other);
    const late = request(15_000);
    advance(1);
    lan.receive(message);
    advance(28_000);
    assert.equal(open(), true, name);
    late.reply();
    assert.deepEqual(await late.answered, late.answer, name);
    lan.close();
  }

  lan = openLan(b, other);
  const quick = request(15_000);
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  quick.reply();
  assert.equal(cleared.mock.callCount(), 2, 'both timers of an answered request end');
  assert.deepEqual(await quick.answered, quick.answer);
  const unwatched = request();
  const expired = assert.rejects(unwatched.answered, lost);
  advance(30_000);
  await expired;
  assert.equal(open(), true);
});

test('a repeated watch closes a link that dies after something arrived; a request that ends takes its watch along', async t => {
  const { b, dc, tick, advance, open, reason, ask } = await slowLink(t, { fill: 0 });
  dc.buffered = 0;
  dc.onSent = () => { dc.buffered = 0; };
  const watched = ask({ timeoutMs: 300_000, close: false, silentMs: 60_000, wait: { repeat: true } });
  await advance(10_000);
  dc.receive(Buffer.of(0));
  await advance(109_999);
  assert.equal(open(), true);
  await tick(1);
  assert.deepEqual([open(), reason(), await watched.outcome], [false, 'no answer', 'lost']);
  assert.deepEqual(b.links.status(), []);
});

test('a link counts what everybody handed to it, and nothing that still waits or was refused', async t => {
  const { b, dc, track, tick, ask, seen } = await slowLink(t, { fill: 0 });
  const handed = () => b.links.handedOver('other', outbound('lan'));
  const from = handed()!;
  dc.buffered = FULL + 1;
  void track('x'.repeat(1_000));
  assert.equal(handed(), from);
  dc.buffered = 0;
  await tick(2);
  assert.deepEqual([await seen(), handed()], [[`${'x'.repeat(1_000)} sent`], from + 1_000]);
  void ask({ timeoutMs: 1_000, close: false }).outcome;
  assert.equal(handed(), from + 1_000 + dc.sent.filter(item => typeof item === 'string').reduce((sum, item) => sum + Buffer.byteLength(item), 0));
  assert.equal(b.links.handedOver('other', outbound('forwarded')), null);
  assert.equal(b.links.handedOver('nobody', outbound('lan')), null);
});

test('an abort takes a waiting request off its link at once, with its timers', async t => {
  const { dc, advance, open, ask, waiting, settle } = await slowLink(t, { fill: 0 });
  dc.buffered = 0;
  dc.onSent = () => { dc.buffered = 0; };
  const abort = new AbortController();
  const asked = ask({ timeoutMs: 300_000, close: false, silentMs: 60_000, wait: { repeat: true, signal: abort.signal } });
  assert.equal(waiting(), 1);
  abort.abort(new Error('stopped'));
  assert.equal(waiting(), 0);
  assert.equal(await asked.outcome, 'stopped');
  await settle();
  assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
  await advance(400_000);
  assert.equal(open(), true, 'nothing watches for a request that nobody waits for');
  const patient = new AbortController();
  const answered = ask({ timeoutMs: 300_000, close: false, wait: { signal: patient.signal } });
  assert.equal(getEventListeners(patient.signal, 'abort').length, 1);
  answered.reply();
  assert.equal(await answered.outcome, 'answered');
  assert.equal(getEventListeners(patient.signal, 'abort').length, 0, 'a copy asks thousands of times with one signal');
  const late = ask({ timeoutMs: 1_000, close: false, wait: { signal: abort.signal } });
  assert.equal(await late.outcome, 'stopped');
  assert.equal(waiting(), 0);
});

test('a request that runs out of time closes a link on which nothing but keepalives arrived, and only fails on one that is alive', async t => {
  for (const [name, message, stays] of [['nothing', undefined, false], ['a keepalive', Buffer.of(0), false], ['a frame', Buffer.of(0, 0), true]] as const) {
    t.mock.timers.reset();
    const { dc, tick, advance, open, reason, ask, waiting } = await slowLink(t);
    const asked = ask({ timeoutMs: 20_000 });
    await advance(10_000);
    if (message) dc.receive(message);
    await advance(9_999);
    assert.deepEqual([open(), waiting()], [true, 1], name);
    await tick(1);
    assert.deepEqual([open(), waiting(), await asked.outcome], [stays, 0, 'lost'], name);
    if (!stays) assert.equal(reason(), 'request timeout', name);
  }
});

test('requests that run out of time together count once, and an answer that comes late starts the count again', async t => {
  const { b, dc, advance, open, reason, ask, settle } = await slowLink(t);
  const executed = t.mock.method(b.links, 'execute').mock;
  const unanswered = async (count = 1) => {
    const asked = Array.from({ length: count }, () => ask({ timeoutMs: 20_000 }));
    dc.receive(Buffer.of(0, 0));
    await advance(20_000);
    assert.deepEqual(await Promise.all(asked.map(({ outcome }) => outcome)), asked.map(() => 'lost'));
    return asked;
  };
  await unanswered(5);
  const [, late] = await unanswered(5);
  assert.equal(open(), true, 'ten requests, but only two rounds');
  late.reply();
  await settle();
  assert.equal(executed.callCount(), 0, 'a late answer is no request');
  await unanswered(); await unanswered();
  assert.equal(open(), true);
  await unanswered();
  assert.deepEqual([open(), reason()], [false, 'request timeout']);
});

test('a request sent before the last counted one ran out does not count', async t => {
  const { dc, advance, open, ask } = await slowLink(t);
  // One more every 5 s, each for 20 s: after 55 s two rounds are over, although eight have run out of time.
  for (let at = 0; at < 55_000; at += 5_000) {
    void ask({ timeoutMs: 20_000 });
    dc.receive(Buffer.of(0, 0));
    await advance(5_000);
  }
  assert.equal(open(), true);
  await advance(5_000);
  assert.equal(open(), false);
});

test('the third request in a row that runs out of time closes a link that is alive; an answered one starts the count again', async t => {
  const { dc, advance, open, reason, ask } = await slowLink(t);
  const unanswered = async () => {
    const asked = ask({ timeoutMs: 20_000 });
    dc.receive(Buffer.of(0, 0));
    await advance(20_000);
    assert.equal(await asked.outcome, 'lost');
  };
  await unanswered(); await unanswered();
  const answered = ask({ timeoutMs: 20_000 });
  answered.reply();
  assert.equal(await answered.outcome, 'answered');
  await unanswered(); await unanswered();
  assert.equal(open(), true);
  await unanswered();
  assert.deepEqual([open(), reason()], [false, 'request timeout']);
});

test('an unanswered request closes a silent link at the first check when its buffer is empty, and only after 60 s without life when it is not', async t => {
  for (const [buffered, closesAt] of [[0, 15_000], [5_000, 60_000], [FULL + 1, 60_000]]) {
    t.mock.timers.reset();
    const { dc, tick, advance, request, open, reason } = await slowLink(t);
    dc.buffered = 0;
    dc.onSent = () => { dc.buffered = buffered; };
    request();
    await advance(closesAt - 1);
    assert.equal(open(), true, `${buffered} buffered`);
    await tick(1);
    assert.deepEqual([open(), reason()], [false, 'no answer'], `${buffered} buffered`);
  }
});

test('a silent link with an unanswered request stays open when a batch leaves its buffer after 45 s', async t => {
  const { dc, tick, advance, request, open } = await slowLink(t);
  request();
  await advance(44_900);
  dc.buffered = 1_000;
  await advance(60_000);
  assert.equal(open(), true);
  await tick(100);
  assert.equal(open(), false);
});

test('a request that waited behind a batch has a full period for its answer after the batch left', async t => {
  for (const answered of [false, true]) {
    t.mock.timers.reset();
    const { dc, tick, advance, request, open, reason } = await slowLink(t);
    dc.buffered = FULL;
    request();
    await advance(44_000);
    dc.buffered = 0;
    await advance(1_000);
    assert.equal(open(), true);
    await advance(5_000);
    if (answered) dc.receive(Buffer.of(0));
    await advance(9_999);
    assert.equal(open(), true);
    await tick(1);
    assert.equal(open(), answered);
    if (answered) { await advance(60_000); assert.equal(open(), true); } else assert.equal(reason(), 'no answer');
  }
});

test('bytes that a channel counts twice for a moment are no life when they settle, whoever looks at that moment', async t => {
  // With 15 s between requests a write sees the settled buffer. With 14.9 s the check of an earlier request, and with a waiting frame the queue, looks before.
  for (const [fill, every, reason] of [[1_000, 15_000, 'no answer'], [1_000, 14_900, 'no answer'], [FULL + 100, 15_000, 'send stalled']] as const) {
    t.mock.timers.reset();
    const link = await slowLink(t, { dc: new DoubleChannel(), fill });
    if (fill > FULL) void link.track('waits');
    for (let at = 0; at < 59_900; at += 100) {
      if (at % every === 0) link.request();
      await link.advance(100);
    }
    assert.equal(link.open(), true, `${fill} bytes, a request every ${every} ms`);
    await link.advance(100);
    assert.deepEqual([link.open(), link.reason()], [false, reason], `${fill} bytes, a request every ${every} ms`);
  }
});

test('a real drain is life on a channel that counts bytes twice for a moment', async t => {
  const { dc, advance, request, open } = await slowLink(t, { dc: new DoubleChannel(), fill: 100_000 });
  for (let at = 0; at < 89_900; at += 100) {
    if (at === 30_000) dc.buffered -= 1_000;
    if (at % 15_000 === 0) request();
    await advance(100);
  }
  assert.equal(open(), true);
  await advance(100);
  assert.equal(open(), false);
});

test('a write that the channel refuses is no life', async t => {
  const { dc, track, advance, request, roster, seen, open } = await slowLink(t, { fill: 1_000 });
  request();
  dc.sendMessage = dc.sendMessageBinary = () => { throw new Error('refused'); };
  for (let round = 0; round < 5; round++) {
    await advance(10_000);
    void track('x'.repeat(50_000));
    assert.match((await seen()).join(), / Error: refused$/);
    assert.throws(() => roster('x'.repeat(50_000)), /refused/);
  }
  await advance(9_900);
  assert.equal(open(), true);
  await advance(100);
  assert.equal(open(), false);
});

const STUCK = 1024 * 1024;

test('a held link closes when its buffer stands still for 60 s, although no request and no frame waits', async t => {
  const { hold, advance, open, reason } = await slowLink(t, { fill: STUCK });
  hold();
  await advance(59_900);
  assert.equal(open(), true);
  await advance(5_100);
  assert.deepEqual([open(), reason()], [false, 'send stalled']);
});

for (const [name, everyMs, life] of [
  ['its buffer empties in one step every 45 s', 45_000, ({ dc, send }) => { dc.buffered = 0; void send(Buffer.alloc(STUCK)); }],
  ['its buffer shrinks by a byte every 50 s', 50_000, ({ dc }) => { dc.buffered -= 1; }],
  ['something arrives every 50 s', 50_000, ({ dc }) => { dc.receive(Buffer.of(0)); }],
] as [string, number, (link: Awaited<ReturnType<typeof slowLink>>) => void][]) {
  test(`a held link with bytes to send stays open while ${name}`, async t => {
    const link = await slowLink(t, { fill: STUCK });
    link.hold();
    for (let ms = 0; ms < 660_000; ms += everyMs) { await link.advance(everyMs); life(link); }
    assert.equal(link.open(), true);
    await link.advance(70_000);
    assert.equal(link.open(), false);
  });
}

test('a held link with nothing to send stays open for hours, and a later burst does not count them', async t => {
  const { dc, send, hold, tick, advance, open } = await slowLink(t, { fill: 1 });
  dc.buffered = 0;
  hold();
  for (let minutes = 0; minutes < 180; minutes++) await tick(60_000);
  assert.equal(open(), true);
  void send(Buffer.alloc(STUCK));
  await advance(59_900);
  assert.equal(open(), true);
  await advance(5_100);
  assert.equal(open(), false);
});

test('only a held link is watched, by one timer that reads nothing but the buffer, until the last release or its end', async t => {
  const { dc, checks, hold, advance } = await slowLink(t, { fill: 1 });
  dc.buffered = 0;
  const reads = async () => { dc.reads = 0; await advance(20_000); return dc.reads; };
  assert.equal(await reads(), 0);
  const first = hold(), second = hold();
  checks.roster = checks.trust = 0;
  assert.equal(await reads(), 4);
  assert.deepEqual(checks, { roster: 0, trust: 0 });
  first(); first();
  assert.equal(await reads(), 4);
  second();
  assert.equal(await reads(), 0);
  const third = hold();
  assert.equal(await reads(), 4);
  dc.close();
  assert.equal(await reads(), 0);
  third();
  assert.equal(await reads(), 0);
});

test('the watch of a held link does not keep the process alive', async t => {
  const [self, other] = await members();
  const b = pinnedBridge(t, self, [other]);
  openLan(b, other);
  const started = t.mock.method(globalThis, 'setInterval').mock;
  b.links.holdLink(inbound('lan'));
  assert.deepEqual(started.calls.map(call => call.result?.hasRef()), [false]);
});

test('a held link through a real third bridge empties its buffer after any traffic, so it closes only when bytes really stay', { timeout: 120_000 }, async t => {
  const { a, b, c } = await trio(t);
  const signal = new AbortController().signal;
  assert.equal(await a.forwarder.dial(b.endpoint, [c.endpoint], signal), true);
  await b.until(() => b.links.network(a.id) === 'forwarded');
  let skew = 0;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const pass = (ms: number) => { for (let left = ms; left > 0; left -= 5_000) { skew += 5_000; t.mock.timers.tick(5_000); } };
  const ends = [[a, b], [b, a]].map(([end, other]) => {
    Object.assign(end.links, { now: () => performance.now() + skew });
    const { endpointId, channel, network } = end.links.preferredLink(other.id)!;
    assert.equal(network, 'forwarded');
    const { links } = end.links as unknown as { links: Set<{ inboundChannel: string; dc: LinkDataChannel }> };
    const { dc } = [...links].find(link => link.inboundChannel === channel)!;
    end.links.holdLink(channel);
    return { open: () => end.links.isLinkOpen(endpointId, channel), buffered: () => dc.bufferedAmount!(), stick: () => { dc.bufferedAmount = () => STUCK; },
      send: (bytes: number) => end.links.sendOnLink(endpointId, channel, Buffer.alloc(bytes), signal) };
  });
  // Below, at and above the sizes and counts at which the far end returns credit.
  for (const [bytes, frames] of [[1, 1], [4_099, 1], [61_441, 4], [61_441, 5], [2, 255], [2, 257], [977, 700]]) {
    await Promise.all(ends.flatMap(end => Array.from({ length: frames }, () => end.send(bytes))));
    assert.ok(ends.some(end => end.buffered() > 0), 'the buffer counts what the far end has not credited');
    while (ends.some(end => end.buffered() > 0)) { t.signal.throwIfAborted(); await new Promise(resolve => setImmediate(resolve)); }
    pass(180_000);
    assert.deepEqual(ends.map(end => end.open()), [true, true], `${frames} frames of ${bytes} bytes`);
  }

  // The same link closes once its bytes stay.
  ends[0].stick();
  pass(55_000);
  assert.equal(ends[0].open(), true);
  pass(10_000);
  assert.equal(ends[0].open(), false);
});

for (const [name, fill, begin, checkMs] of [
  ['a held link', 1_024, link => { link.hold(); }, 5_000],
  ['a link with a waiting frame', FULL + 100, link => { void link.track('waits'); }, 0],
  ['a link with an unanswered request', 1_024, link => { link.request(3_600_000); }, 0],
] as [string, number, (link: Awaited<ReturnType<typeof slowLink>>) => void, number][]) {
  const start = async (t: TestContext) => { const link = await slowLink(t, { fill }); begin(link); return link; };

  test(`${name} with bytes to send survives a sleep of the computer when they leave after it wakes`, async t => {
    const { dc, advance, sleep, open } = await start(t);
    await advance(3_000);
    await sleep(600_000);
    assert.equal(open(), true);
    await advance(1_000);
    dc.buffered = 0;
    await advance(19_000);
    dc.receive(Buffer.of(0));
    await advance(120_000);
    assert.equal(open(), true);
  });

  test(`${name} whose bytes stay closes one period after the computer last woke`, async t => {
    const { advance, sleep, open } = await start(t);
    await advance(3_000);
    await sleep(600_000);
    await advance(30_000);
    await sleep(600_000);
    await advance(59_900);
    assert.equal(open(), true);
    await advance(checkMs + 200);
    assert.equal(open(), false);
  });

  test(`${name} counts a delay of its check as sleep only above 10 s`, async t => {
    for (const [delay, survives] of [[9_000, false], [10_200, true]] as const) {
      t.mock.timers.reset();
      const { advance, sleep, open } = await start(t);
      await advance(59_900);
      await sleep(delay);
      assert.equal(open(), survives, `${delay} ms`);
    }
  });
}

test('an unanswered request with an empty buffer has a full period for its answer after the computer woke', async t => {
  const { dc, advance, sleep, request, open, reason } = await slowLink(t, { fill: 1 });
  dc.buffered = 0;
  request(3_600_000);
  dc.buffered = 0;
  await advance(3_000);
  await sleep(600_000);
  await advance(14_900);
  assert.equal(open(), true);
  await advance(200);
  assert.deepEqual([open(), reason()], [false, 'no answer']);
});

test('having no signaling path does not erase a refusal for 10 minutes, but the outcome of a later dial does', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const [self, other] = await members();
  const b = pinnedBridge(t, self, [other]);
  const outcome = () => b.links.lastDial('other')?.outcome;
  const dial = (error: Error) => b.links.ensure(other.entry, async () => { throw error; }, { discovery: 'user' });
  b.links.noteNoSignal('other');
  assert.equal(outcome(), 'no-signal');
  const failures = (b.links as unknown as { failures: Map<string, PeerDialResult> }).failures;
  failures.set('other', { outcome: 'no-path', at: Date.now() });
  b.links.noteNoSignal('other');
  assert.equal(outcome(), 'no-signal', 'only a refusal is kept');

  failures.set('other', { outcome: 'refused', at: Date.now() });
  t.mock.timers.tick(599_999);
  b.links.noteNoSignal('other');
  assert.deepEqual(b.links.lastDial('other'), { outcome: 'refused', at: 1_000_000 });
  t.mock.timers.tick(1);
  b.links.noteNoSignal('other');
  assert.equal(outcome(), 'no-signal');

  failures.set('other', { outcome: 'refused', at: Date.now() });
  assert.equal(await dial(new Error('offline')), false);
  assert.equal(outcome(), 'no-signal');
});

test('every listener hears of an opened link', async t => {
  const [self, other] = await members();
  const b = pinnedBridge(t, self, [other]);
  const heard: string[] = [];
  b.links.onOpen(id => heard.push(id));
  openLan(b, other);
  assert.deepEqual(heard, ['other']);
  assert.deepEqual(b.calls.filter(([name]) => name === 'open'), [['open', 'other']]);
});

test('the network fingerprint follows the addresses of this computer', async t => {
  const [self, other] = await members();
  let address = '192.0.2.1';
  const b = pinnedBridge(t, self, [other], { interfaces: () => ({ en0: [{ address, internal: false } as never] }) });
  const home = b.links.networkFingerprint();
  assert.equal(b.links.networkFingerprint(), home);
  address = '198.51.100.1';
  assert.notEqual(b.links.networkFingerprint(), home);
});

test('a refusal outlasts the first of two dials and ends with the attempt', async t => {
  const f = failingDialFixture(description); t.after(() => f.links.closeAll());
  const failures = (f.links as unknown as { failures: Map<string, PeerDialResult> }).failures;
  for (const answer of [async () => ({ sdp: description }), async () => { throw new Error('offline'); }]) {
    failures.set(peer.bridgeId, { outcome: 'refused', at: Date.now() });
    let during: string | undefined;
    assert.equal(await f.links.ensure(peer, answer, { discovery: 'on-demand', remoteFallback: async () => {
      during = f.links.lastDial(peer.bridgeId)?.outcome;
      throw new Error('offline');
    } }), false);
    assert.equal(during, 'refused');
    assert.notEqual(f.links.lastDial(peer.bridgeId)?.outcome, 'refused');
    (f.links as unknown as { backoff: Map<string, unknown> }).backoff.clear();
  }
});
