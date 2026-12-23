import assert from 'node:assert/strict';
import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import { selfSignedCertificate } from './direct-transport/dtls-identity.js';
import { ICE_DISCONNECT_GRACE_MS } from './direct-transport/contract.js';
import { test } from 'node:test';
import { FrameAssembler, frameMessage, PeerLinks, PeerLinkRefusedError, type LinkDataChannel, type LinkPeerConnection, type PeerLinksOptions } from './peer-link.js';
import type { LedgerBridge } from './security/ledger/protocol.js';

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
  now = 60_000; await dial(); assert.equal(calls, 3); // new network starts at the initial delay
});

function failingDialFixture(answer: string | Error, publicIce = true) {
  const configs: string[][] = [], logs: string[] = [];
  let fallback = 0;
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], iceServers: ['stun:a', 'stun:b'],
    execute: async () => { throw new Error('unexpected'); }, log: message => logs.push(message),
    factory: (_name, config) => {
      configs.push(config.iceServers);
      let state: (state: string) => void = () => {};
      const dc: LinkDataChannel = { isOpen: () => false, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true };
      return { createDataChannel: () => dc, gatheringState: () => 'complete', onLocalCandidate() {}, onStateChange(cb) { state = cb; }, onDataChannel() {},
        onGatheringStateChange(cb) { queueMicrotask(() => cb('complete')); }, localDescription: () => ({ type: 'offer', sdp: description }),
        setRemoteDescription() { queueMicrotask(() => state('failed')); }, close() {} };
    } });
  const run = () => links.ensure(peer, async () => { if (answer instanceof Error) throw answer; return { sdp: answer }; },
    { publicIce, remoteFallback: async () => { fallback++; throw new Error('private fallback detail'); } });
  return { links, run, configs, logs, fallback: () => fallback };
}

test('fallback eligibility, diagnostic categories, redaction and local-only ICE', async t => {
  for (const [answer, expected, retries] of [
    [new Error('secret candidate 192.0.2.1'), 'no-signal', 1],
    [description, 'no-path', 1], // a silent fallback does not erase the answered ICE failure
    [description + 'a=candidate:1 1 UDP 1 192.0.2.1 42 typ srflx\r\n', 'no-path', 0],
    ['invalid\rdescription', 'refused', 0],
  ] as const) {
    const f = failingDialFixture(answer, false); t.after(() => f.links.closeAll());
    assert.equal(await f.run(), false); assert.equal(f.fallback(), retries);
    assert.equal(f.links.lastDial(peer.bridgeId)?.outcome, expected);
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
});

test('one candidate and an unreachable STUN server finish gathering at the quiet bound', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let candidate: (candidate: string, mid: string) => void = () => {}; let configs: string[] = [];
  const offered = Promise.withResolvers<void>();
  const links = new PeerLinks({ bridgeId: 'self', endpointId: 'me', peers: () => [peer], iceServers: ['stun:a', 'stun:b'],
    timings: { gatherMs: 3000, gatherQuietMs: 300 }, execute: async () => { throw new Error('unexpected'); }, log() {},
    factory: (_name, config) => { configs = config.iceServers; return {
      createDataChannel: () => ({ isOpen: () => false, onOpen() {}, onClosed() {}, onError() {}, onMessage() {}, close() {}, sendMessage: () => true }),
      gatheringState: () => 'in-progress', onLocalCandidate(cb) { candidate = cb; }, onStateChange() {}, onDataChannel() {}, onGatheringStateChange() {},
      localDescription: () => ({ type: 'offer', sdp: description }), setRemoteDescription() {}, close() {} }; } });
  t.after(() => links.closeAll());
  const run = links.ensure(peer, async () => { offered.resolve(); throw new Error('offline'); });
  candidate('candidate', '0'); t.mock.timers.tick(299);
  let sent = false; void offered.promise.then(() => { sent = true; }); await Promise.resolve(); assert.equal(sent, false);
  t.mock.timers.tick(1); await offered.promise; assert.deepEqual(configs, ['stun:a', 'stun:b']); assert.equal(await run, false);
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
  assert.equal(fallback, 0); assert.equal(links.lastDial(peer.bridgeId)?.outcome, 'no-signal');
});


test('an explicit signalling refusal is reported without broker fallback', async t => {
  const f = failingDialFixture(new PeerLinkRefusedError()); t.after(() => f.links.closeAll());
  assert.equal(await f.run(), false);
  assert.equal(f.fallback(), 0);
  assert.equal(f.links.lastDial(peer.bridgeId)?.outcome, 'refused');
});
