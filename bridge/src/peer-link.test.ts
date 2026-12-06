import assert from 'node:assert/strict';
import { ICE_DISCONNECT_GRACE_MS } from './direct-transport/contract.js';
import { test } from 'node:test';
import { FrameAssembler, frameMessage, PeerLinks, type LinkDataChannel, type LinkPeerConnection, type PeerLinksOptions } from './peer-link.js';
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
