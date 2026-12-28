import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, test, type TestContext } from 'node:test';
import { cleanup, initLogger, PeerConnection, type DataChannel } from 'node-datachannel';
import { BROWSER_SESSION_CHANNEL, createBrowserRtcAnswerer, carryLocal, validBrowserSdp } from './browser-rtc.js';
import type { SessionContext } from './browser-session.js';
import type { ByteCarrier } from './pq/carrier.js';
import { waitUntil } from '../wait-until.test.js';

// node-datachannel's cleanup() dereferences every DataChannel wrapper whose native close callback has not run; one that
// was garbage-collected first crashes the process (see browser-rtc.ts). Hold this file's own channels until then.
const channelsUntilCleanup: DataChannel[][] = [];
after(() => { cleanup(); channelsUntilCleanup.length = 0; });

// libdatachannel 0.24.6 (node-datachannel 0.33.7) breaks about one connection in 10,000 on a busy machine: the first message of the DTLS
// handshake can arrive before the offering side has set its MTU (paullouisageneau/libdatachannel#1657, fixed in 0.24.7). For a browser
// session the browser makes the offer, in these tests the library does. To be removed with a node-datachannel that contains the fix.
let handshakeFaults = 0;
initLogger('Error', (_level, message) => { if (message.includes('Handshake failed: fatal I/O error')) handshakeFaults++; });

const session = (memberId: string): SessionContext => ({ memberId, accountId: 'account', carrier: 'relay', sessionId: 'session' });

// By default libjuice binds a dual-stack [::] socket. macOS lets that share a port with another process's IPv4 UDP
// socket, which then receives this connection's IPv4 packets, so ICE never completes. An IPv4 loopback bind cannot collide.
const LOOPBACK = '127.0.0.1';

/** A loopback "device" with no ICE servers. */
async function device(t: TestContext, channels: { label: string; config?: object }[] = [{ label: BROWSER_SESSION_CHANNEL }]) {
  const pc = new PeerConnection('test-device', { iceServers: [], bindAddress: LOOPBACK });
  t.after(() => { try { pc.close(); } catch { /* closed */ } });
  const dcs: DataChannel[] = [];
  channelsUntilCleanup.push(dcs);
  const gathered = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('gather timeout')), 5_000);
    pc.onGatheringStateChange(state => {
      if (state !== 'complete') return;
      clearTimeout(timer);
      resolve(pc.localDescription()!.sdp);
    });
  });
  for (const channel of channels) dcs.push(pc.createDataChannel(channel.label, channel.config ?? {}));
  return { pc, dcs, offer: await gathered };
}

function answerer(t: TestContext, limits = {}, makeRoom?: (memberId: string) => boolean) {
  const carriers: { carrier: ByteCarrier; memberId: string }[] = [];
  const rtc = createBrowserRtcAnswerer({ localOnly: true, bindAddress: LOOPBACK, limits, makeRoom, onCarrier: (carrier, info) => carriers.push({ carrier, memberId: info.memberId }) });
  t.after(() => rtc.close());
  return { rtc, carriers };
}

/** Connects a device and waits for its carrier. Only the known fault of the library is answered with a new attempt; every other failure is one of the test. */
async function connect(t: TestContext, { rtc, carriers }: ReturnType<typeof answerer>, member = 'member-a', applied: (peer: Awaited<ReturnType<typeof device>>, attempt: number) => void = () => {}) {
  for (let attempt = 1; ; attempt++) {
    const faults = handshakeFaults, before = carriers.length, peer = await device(t);
    const answer = await rtc.acceptOffer(session(member), `offer-${attempt}`, peer.offer);
    assert.ok(answer);
    peer.pc.setRemoteDescription(answer.sdp, 'answer');
    applied(peer, attempt);
    await waitUntil(() => carriers.length > before || ['failed', 'closed'].includes(peer.pc.state()));
    if (carriers.length > before) return { ...peer, dc: peer.dcs[0], answer, ...carriers[before] };
    // The library's message and its state take different ways to this thread.
    await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
    assert.ok(handshakeFaults > faults, 'the connection failed, and not by the known fault of the library');
    assert.ok(attempt < 3, 'the known fault of the library three times in a row');
    rtc.closeMember(member);
  }
}

test('a connection that the library broke is opened again, any other failure is not hidden', async t => {
  const own = answerer(t);
  const { carrier } = await connect(t, own, 'member-a', (peer, attempt) => { if (attempt === 1) { peer.pc.close(); handshakeFaults++; } });
  assert.equal(own.carriers.length, 1); assert.equal(own.carriers[0].carrier, carrier); assert.equal(own.rtc.size(), 1);
  await assert.rejects(connect(t, own, 'member-b', peer => peer.pc.close()), /not by the known fault/);
  await assert.rejects(connect(t, own, 'member-c', peer => { peer.pc.close(); handshakeFaults++; }), /three times in a row/);
});

test('offer, answer and a ByteCarrier that round-trips bytes both ways', async t => {
  const own = answerer(t), { rtc } = own;
  const { dc, answer, carrier, memberId } = await connect(t, own);
  assert.ok(validBrowserSdp(answer.sdp));
  assert.doesNotMatch(answer.sdp, /typ relay/);
  const fromBridge: Buffer[] = [];
  dc.onMessage(message => { fromBridge.push(Buffer.from(message as Buffer)); });
  await waitUntil(() => dc.isOpen());
  assert.equal(memberId, 'member-a');
  assert.equal(carrier.kind, 'direct');

  const received: Uint8Array[] = [];
  carrier.onData(bytes => received.push(bytes));
  const upstream = randomBytes(40_000);
  for (let offset = 0; offset < upstream.length; offset += 16_000) dc.sendMessageBinary(upstream.subarray(offset, offset + 16_000));
  await waitUntil(() => received.reduce((sum, bytes) => sum + bytes.length, 0) === upstream.length);
  assert.deepEqual(Buffer.concat(received), upstream);

  const big = randomBytes(200 * 1024);
  await carrier.write(big);
  await waitUntil(() => fromBridge.reduce((sum, bytes) => sum + bytes.length, 0) === big.length);
  assert.ok(fromBridge.every(chunk => chunk.length <= 16 * 1024));
  assert.deepEqual(Buffer.concat(fromBridge), big);

  // A text message ends the carrier.
  const closed = new Promise<void>(resolve => carrier.onClose(() => resolve()));
  dc.sendMessage('text');
  await closed;
  await assert.rejects(carrier.write(new Uint8Array(1)));
  assert.equal(rtc.size(), 0);
});

test('an oversized inbound message closes the carrier', async t => {
  const own = answerer(t), { rtc } = own;
  const { dc, carrier } = await connect(t, own);
  await waitUntil(() => dc.isOpen());
  const closed = new Promise<void>(resolve => carrier.onClose(() => resolve()));
  dc.sendMessageBinary(randomBytes(64 * 1024 + 1));
  await closed;
  assert.equal(rtc.size(), 0);
});

test('data that cannot be handled closes only its own connection', async t => {
  const own = answerer(t), { rtc } = own;
  const logged = t.mock.method(console, 'error', () => {});
  const broken = await connect(t, own, 'member-a'), healthy = await connect(t, own, 'member-b');
  await waitUntil(() => broken.dc.isOpen() && healthy.dc.isOpen());
  const fault = new Error('a fault of the handler');
  broken.carrier.onData(() => { throw fault; });
  let closed = false;
  broken.carrier.onClose(() => { closed = true; });
  const got: Uint8Array[] = [];
  healthy.carrier.onData(bytes => got.push(bytes));
  broken.dc.sendMessageBinary(Buffer.from('a'));
  await waitUntil(() => closed);
  healthy.dc.sendMessageBinary(Buffer.from('b'));
  await waitUntil(() => got.length === 1);
  assert.deepEqual(Buffer.from(got[0]), Buffer.from('b'));
  assert.equal(rtc.size(), 1);
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(logged.mock.calls[0].arguments.at(-1), fault);
});

test('invalid offers are refused', async t => {
  const { rtc } = answerer(t);
  const peer = await device(t);
  const relay = peer.offer.replace(/\r\n$/, '') + '\r\na=candidate:1 1 UDP 1 192.0.2.1 3478 typ relay raddr 0.0.0.0 rport 0\r\n';
  assert.equal(await rtc.acceptOffer(session('member-a'), 'relay', relay), null);
  assert.equal(await rtc.acceptOffer(session('member-a'), 'big', peer.offer + 'a=x:' + 'y'.repeat(20_000) + '\r\n'), null);
  assert.equal(await rtc.acceptOffer(session('member-a'), 'bare-cr', peer.offer.replace('\r\n', '\r')), null);
  assert.equal(await rtc.acceptOffer(session('member-a'), 'prefix', 'x' + peer.offer), null);
  assert.equal(await rtc.acceptOffer(session('member-a'), 'garbage', 'v=0\r\nnot sdp\r\n'), null);
  assert.equal(rtc.size(), 0);
});

for (const [name, channels] of [
  ['a wrong label', [{ label: 'other' }]],
  ['a second data channel', [{ label: BROWSER_SESSION_CHANNEL }, { label: BROWSER_SESSION_CHANNEL }]],
  ['a subprotocol', [{ label: BROWSER_SESSION_CHANNEL, config: { protocol: 'x' } }]],
] as const) {
  test(`${name} closes the connection`, async t => {
    const { rtc, carriers } = answerer(t);
    const peer = await device(t, channels.map(channel => ({ ...channel })));
    const answer = await rtc.acceptOffer(session('member-a'), 'offer', peer.offer);
    assert.ok(answer);
    const states: string[] = [];
    peer.pc.onStateChange(state => states.push(state));
    peer.pc.setRemoteDescription(answer.sdp, 'answer');
    await waitUntil(() => rtc.size() === 0);
    // A carrier, if it was handed out before the second channel arrived, is closed with the connection.
    for (const { carrier } of carriers) await assert.rejects(carrier.write(new Uint8Array(1)));
  });
}

test('per-member and total limits, closeMember and close', async t => {
  const { rtc } = answerer(t, { perMember: 2, total: 3 });
  const offers = await Promise.all([1, 2, 3, 4].map(() => device(t)));
  assert.ok(await rtc.acceptOffer(session('member-a'), '1', offers[0].offer));
  assert.ok(await rtc.acceptOffer(session('member-a'), '2', offers[1].offer));
  assert.equal(await rtc.acceptOffer(session('member-a'), '3', offers[2].offer), null);
  assert.ok(await rtc.acceptOffer(session('member-b'), '3', offers[2].offer));
  assert.equal(await rtc.acceptOffer(session('member-c'), '4', offers[3].offer), null);
  assert.equal(rtc.size(), 3);
  rtc.closeMember('member-a');
  assert.equal(rtc.size('member-a'), 0);
  assert.equal(rtc.size('member-b'), 1);
  rtc.close();
  assert.equal(rtc.size(), 0);
  assert.equal(await rtc.acceptOffer(session('member-c'), '5', offers[3].offer), null);
});

test('at the limit of a device an offer is taken once a connection that nobody uses any more has made room', async t => {
  const asked: string[] = []; let dead: ByteCarrier | undefined;
  const own = answerer(t, { perMember: 1 }, memberId => { asked.push(memberId); dead?.close(); return !!dead; }), { rtc } = own;
  const { carrier } = await connect(t, own), next = await device(t);
  assert.equal(await rtc.acceptOffer(session('member-a'), '2', next.offer), null, 'an offer does not wait');
  assert.equal(rtc.size('member-a'), 1);
  dead = { ...carrier, close() {} } as ByteCarrier;
  assert.equal(await rtc.acceptOffer(session('member-a'), '2b', next.offer), null, 'it counts what is there, not what it was told');
  dead = carrier;
  assert.ok(await rtc.acceptOffer(session('member-a'), '3', next.offer));
  assert.equal(rtc.size('member-a'), 1); assert.deepEqual(asked, ['member-a', 'member-a', 'member-a']);
});

// Apart from the limits: the window must not end while other offers are still being accepted.
test('a connection that never opens is closed when its open window ends, and frees its place', async t => {
  const { rtc } = answerer(t, { total: 1, openMs: 300 });
  const offers = await Promise.all([1, 2].map(() => device(t)));
  assert.ok(await rtc.acceptOffer(session('member-a'), '1', offers[0].offer));
  // Nobody applied the answer.
  await waitUntil(() => rtc.size() === 0);
  assert.ok(await rtc.acceptOffer(session('member-b'), '2', offers[1].offer));
});

test('close() tears down an open carrier', async t => {
  const own = answerer(t), { rtc } = own;
  const { dc, carrier } = await connect(t, own);
  const closed = new Promise<void>(resolve => carrier.onClose(() => resolve()));
  const remoteClosed = new Promise<void>(resolve => dc.onClosed(resolve));
  rtc.close();
  await closed;
  await remoteClosed;
  assert.equal(rtc.size(), 0);
});

/** A channel of which the test decides the order of events. */
function channelByHand() {
  let message = (_: Buffer) => {}, opened = () => {}, open = false;
  const dc = { setBufferedAmountLowThreshold() {}, onBufferedAmountLow() {}, onMessage(fn: typeof message) { message = fn; }, onOpen(fn: typeof opened) { opened = fn; },
    onClosed() {}, onError() {}, isOpen: () => open, close() {}, bufferedAmount: () => 0, sendMessageBinary: () => true } as unknown as DataChannel;
  return { dc, say: (bytes: Buffer) => message(bytes), open() { open = true; opened(); } };
}

test('what the page says before the channel is reported open reaches the session, in order', () => {
  const by = channelByHand(), got: string[] = [];
  carryLocal({ onStateChange() {}, close() {} }, by.dc, { openMs: 1000, onEnd() {}, onCarrier: carrier => carrier.onData(bytes => { got.push(Buffer.from(bytes).toString()); }) });
  by.say(Buffer.from('one')); by.say(Buffer.from('two'));
  by.open(); by.say(Buffer.from('three'));
  assert.deepEqual(got, ['one', 'two', 'three']);
});

test('only a little is kept for a session that is not there yet', () => {
  const by = channelByHand(); let ended = 0, taken = 0;
  carryLocal({ onStateChange() {}, close() {} }, by.dc, { openMs: 1000, onEnd() { ended++; }, onCarrier() { taken++; } });
  by.say(Buffer.alloc(60_000)); assert.equal(ended, 0);
  by.say(Buffer.alloc(60_000)); assert.equal(ended, 1);
  by.open(); assert.equal(taken, 0);
});
