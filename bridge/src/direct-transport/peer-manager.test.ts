/**
 * Contract-level tests for DirectPeerManager (docs/plans/direct-transport-contract.md,
 * R1/R6/R7 and the DataChannel protocol). Written against the frozen wire contract
 * (contract.ts) and the real DirectPeerManager module surface — `DirectPeerConnection`,
 * `DirectDataChannel`, `PeerConnectionFactory`, `DirectPeerManagerOptions` — exported
 * from peer-manager.ts itself, which lands the `node-datachannel` injection point as a
 * single options object: `{ bridgeId, sendSignal, onInput, onResize, onAttach,
 * peerConnectionFactory?, now? }`. Fakes below implement those structural interfaces
 * directly rather than the real `node-datachannel` classes.
 */
import { describe, it, after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { secureFixture } from '../security/bridge/fixtures.test.js';
import { loadLocalIdentity } from '../security/bridge/identity.js';
import { seal, open } from '../security/crypto.js';
import assert from 'node:assert/strict';

import { DirectPeerManager } from './peer-manager.js';
import { JoinedOutput } from './joined-output.js';
import { InputWriters } from './input-writers.js';
import type { DirectDataChannel, DirectPeerConnection, PeerConnectionFactory } from './peer-manager.js';
import { DIRECT_PROTOCOL_VERSION, PING_INTERVAL_MS } from './contract.js';
import type { SignalMessage } from './contract.js';

const OUR_BRIDGE_ID = 'bridge';
const directory = await mkdtemp(join(tmpdir(), 'ftown-peer-unit-'));
const secure = await secureFixture(directory, async () => new Response('{}'));
const remote = await loadLocalIdentity(directory, secure.pointer.ownerId!);
after(async () => { await secure.security.close(); await rm(directory, { recursive: true, force: true }); });

interface DirectFrame {
  kind: string;
  [key: string]: unknown;
}

/** Private chunking constant in peer-manager.ts (MAX_FRAME_DATA_CHARS). */
const CHUNK_SIZE = 32_000;

class FakeDataChannel implements DirectDataChannel {
  public sent: DirectFrame[] = [];
  public closed = false;
  /** When true, sendMessage throws (simulates a native send failure). */
  public failSend = false;
  pairId = 'pair-1';
  private decodeQueue: Promise<void> = Promise.resolve();
  /** Waits for the peer's queued outbound seals; inbound receive no longer does. */
  flushOutbound: () => Promise<void> = async () => {};
  open = true;
  private messageCb?: (msg: string | Buffer | ArrayBuffer) => void;
  private closedCb?: () => void;

  onMessage(cb: (msg: string | Buffer | ArrayBuffer) => void): void {
    this.messageCb = cb;
  }

  onOpen(_cb: () => void): void {}

  onClosed(cb: () => void): void {
    this.closedCb = cb;
  }

  onError(_cb: (err: string) => void): void {}

  isOpen(): boolean {
    return this.open;
  }

  sendMessage(payload: string): boolean {
    if (this.failSend) throw new Error('native send failure');
    this.decodeQueue = this.decodeQueue.then(async () => {
      const packet = JSON.parse(payload);
      const decoded = JSON.parse(new TextDecoder().decode(await open(remote, secure.security.endpoint, packet, {
        ownerId: remote.endpoint.ownerId, bridgeId: OUR_BRIDGE_ID, channel: `direct:webrtc:${OUR_BRIDGE_ID}:${this.pairId}`,
        recipientId: remote.endpoint.id, purpose: packet.purpose })));
      this.sent.push(packet.purpose === 'welcome' ? { kind: 'hello_ack', bridgeId: OUR_BRIDGE_ID, protocolVersion: DIRECT_PROTOCOL_VERSION } : decoded.data);
    });
    return true;
  }

  close(): void {
    this.closed = true;
    this.open = false;
    this.closedCb?.();
  }

  /** Test helper: simulate an inbound JSON text frame from the remote peer. */
  async receive(frame: DirectFrame): Promise<void> {
    const hello = frame.kind === 'hello';
    const channel = `direct:webrtc:${OUR_BRIDGE_ID}:${this.pairId}`;
    const body = hello ? { type: 'hello', challenge: randomUUID() } : { type: 'application', route: { kind: 'terminal',
      sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : '', frameType: frame.kind, pairId: this.pairId }, data: frame, mcp: null };
    const packet = await seal(remote, secure.security.endpoint, { type: 'ftown_encrypted', version: 1,
      senderId: remote.endpoint.id, recipientId: secure.security.endpoint.id, ownerId: remote.endpoint.ownerId,
      bridgeId: OUR_BRIDGE_ID, channel, purpose: hello ? 'hello' : 'application', messageId: randomUUID(), createdAt: Date.now(),
      expiresAt: Date.now() + 60000, receiverEpoch: hello ? null : secure.security.receiverEpoch }, new TextEncoder().encode(JSON.stringify(body)));
    await this.messageCb?.(JSON.stringify(hello && frame.protocolVersion !== DIRECT_PROTOCOL_VERSION ? { ...packet, version: 2 } : packet));
    await this.flushOutbound();
    await this.decodeQueue;
  }
  async flush(): Promise<void> { await this.decodeQueue; }
}

class FakePeerConnection implements DirectPeerConnection {
  public setRemoteDescriptionCalls: Array<[string, string]> = [];
  public addRemoteCandidateCalls: Array<[string, string]> = [];
  public closed = false;
  /** When true, setRemoteDescription throws (simulates native SDP rejection). */
  public failSetRemoteDescription = false;
  /** When true, addRemoteCandidate throws (simulates a malformed candidate). */
  public failAddRemoteCandidate = false;
  public dataChannel = new FakeDataChannel();
  private localDescriptionCb?: (sdp: string, type: string) => void;
  private localCandidateCb?: (candidate: string, mid: string) => void;
  private dataChannelCb?: (dc: DirectDataChannel) => void;

  onLocalDescription(cb: (sdp: string, type: string) => void): void {
    this.localDescriptionCb = cb;
  }

  onLocalCandidate(cb: (candidate: string, mid: string) => void): void {
    this.localCandidateCb = cb;
  }

  onStateChange(_cb: (state: string) => void): void {}

  setRemoteDescription(sdp: string, type: string): void {
    if (this.failSetRemoteDescription) throw new Error('invalid SDP');
    this.setRemoteDescriptionCalls.push([sdp, type]);
  }

  addRemoteCandidate(candidate: string, mid: string): void {
    if (this.failAddRemoteCandidate) throw new Error('invalid candidate');
    this.addRemoteCandidateCalls.push([candidate, mid]);
  }

  onDataChannel(cb: (dc: DirectDataChannel) => void): void {
    this.dataChannelCb = cb;
  }

  close(): void {
    this.closed = true;
  }

  /** Test helper: simulate the library emitting the locally-generated SDP (the answer). */
  triggerLocalDescription(sdp: string, type: string): void {
    this.localDescriptionCb?.(sdp, type);
  }

  /** Test helper: simulate the library emitting a local ICE candidate. */
  triggerLocalCandidate(candidate: string, mid: string): void {
    this.localCandidateCb?.(candidate, mid);
  }

  /** Test helper: simulate the remote (client) side opening the DataChannel. */
  triggerDataChannel(): FakeDataChannel {
    this.dataChannelCb?.(this.dataChannel);
    return this.dataChannel;
  }
}

function makeManager(
  onAttach: (sessionId: string, deliver: (screen: string) => void) => string | void = () => 'DEFAULT-SCREEN',
  configurePc?: (pc: FakePeerConnection, index: number) => void,
  writers?: InputWriters,
) {
  const peers: FakePeerConnection[] = [];
  const sendSignalCalls: SignalMessage[] = [];
  const inputCalls: Array<[string, string]> = [];
  const resizeCalls: Array<[string, number, number]> = [];

  const peerConnectionFactory: PeerConnectionFactory = (_peerName, _config) => {
    const pc = new FakePeerConnection();
    pc.dataChannel.pairId = _peerName.slice('ftown-'.length);
    pc.dataChannel.flushOutbound = () => manager.drain();
    configurePc?.(pc, peers.length);
    peers.push(pc);
    return pc;
  };

  const manager = new DirectPeerManager({
    bridgeId: OUR_BRIDGE_ID,
    security: secure.security,
    sendSignal: (msg) => sendSignalCalls.push(msg),
    onInput: (sessionId, data) => inputCalls.push([sessionId, data]),
    onResize: (sessionId, cols, rows) => resizeCalls.push([sessionId, cols, rows]),
    onAttach,
    writers,
    stops: () => 0, // a standstill of the test machine: the question that follows would come into any test
    peerConnectionFactory,
  });

  return { manager, peers, sendSignalCalls, inputCalls, resizeCalls };
}

function offerMsg(overrides: Partial<SignalMessage> = {}): SignalMessage {
  return {
    type: 'webrtc_offer',
    pairId: 'pair-1',
    bridgeId: OUR_BRIDGE_ID,
    clientId: 'client-1',
    payload: 'OFFER_SDP',
    ...overrides,
  };
}

/** Drives a peer all the way to an attached, open DataChannel. Returns the fakes. */
async function attachPeer(
  manager: DirectPeerManager,
  peers: FakePeerConnection[],
  sessionId: string,
  ids: { pairId?: string; clientId?: string } = {},
) {
  const pairId = ids.pairId ?? 'pair-1';
  const clientId = ids.clientId ?? 'client-1';
  manager.handleSignal(offerMsg({ pairId, clientId }));
  const pc = peers[peers.length - 1];
  pc.triggerLocalDescription('ANSWER_SDP', 'answer');
  const dc = pc.triggerDataChannel();

  await dc.receive({ kind: 'hello', clientId, protocolVersion: DIRECT_PROTOCOL_VERSION });
  await dc.receive({ kind: 'attach', sessionId });

  return { pc, dc };
}

describe('DirectPeerManager.handleSignal', async () => {
  it('webrtc_offer creates a peer connection, sets the remote description, and answers via sendSignal with matching pairId/clientId', async () => {
    const { manager, peers, sendSignalCalls } = makeManager();
    manager.handleSignal(offerMsg());

    const pc = peers[0];
    assert.deepStrictEqual(pc.setRemoteDescriptionCalls, [['OFFER_SDP', 'offer']]);

    pc.triggerLocalDescription('ANSWER_SDP', 'answer');

    assert.strictEqual(sendSignalCalls.length, 1);
    assert.strictEqual(sendSignalCalls[0].type, 'webrtc_answer');
    assert.strictEqual(sendSignalCalls[0].pairId, 'pair-1');
    assert.strictEqual(sendSignalCalls[0].clientId, 'client-1');
    assert.strictEqual(sendSignalCalls[0].payload, 'ANSWER_SDP');
    assert.strictEqual(sendSignalCalls[0].bridgeId, OUR_BRIDGE_ID);
  });

  it('ignores signaling messages addressed to a different bridgeId', async () => {
    const { manager, peers, sendSignalCalls } = makeManager();
    manager.handleSignal(offerMsg({ bridgeId: 'some-other-bridge' }));

    assert.strictEqual(peers.length, 0);
    assert.deepStrictEqual(sendSignalCalls, []);
  });

  it('leaves a channel alone that is closing already, so that its end arrives, and closes the connection', async () => {
    const { manager, peers } = makeManager();
    manager.handleSignal(offerMsg());
    const pc = peers[0], channel = pc.dataChannel;
    pc.triggerDataChannel();
    Object.assign(channel, { getId: () => 1, open: false });
    manager.handleSignal({ type: 'webrtc_close', pairId: 'pair-1', bridgeId: OUR_BRIDGE_ID, clientId: 'client-1', payload: '' });
    assert.deepStrictEqual([channel.closed, pc.closed], [false, true]);
  });

  it('webrtc_close tears down the corresponding peer connection', async () => {
    const { manager, peers } = makeManager();
    manager.handleSignal(offerMsg());
    const pc = peers[0];
    assert.strictEqual(pc.closed, false);

    manager.handleSignal({
      type: 'webrtc_close',
      pairId: 'pair-1',
      bridgeId: OUR_BRIDGE_ID,
      clientId: 'client-1',
      payload: '',
    });

    assert.strictEqual(pc.closed, true);
    assert.strictEqual(manager.hasAttachedPeers('sess-1'), false);
  });
});

describe('DirectPeerManager numbered input', async () => {
  it('tells only the pages of that session that another program was started, once and before its first output', async () => {
    let start = 1; const writers = new InputWriters({ write: () => true, startOf: () => start }), writer = 'writer-0123456789', sessionId = 'sess-1';
    const { manager, peers } = makeManager(undefined, undefined, writers), { dc: one } = await attachPeer(manager, peers, 'other-1', { pairId: 'pair-1' });
    const { dc: two } = await attachPeer(manager, peers, 'other-2', { pairId: 'pair-2', clientId: 'client-2' });
    await one.receive({ kind: 'attach', sessionId, writer, a: 1, sent: 0 }); await two.receive({ kind: 'attach', sessionId: 'sess-2', writer, a: 1, sent: 0 });
    const before = [one.sent.length, two.sent.length]; start = 2;
    manager.sendOutput(sessionId, 'new'); manager.sendOutput(sessionId, '$ '); await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));
    assert.deepStrictEqual(one.sent.slice(before[0], before[0] + 1), [{ kind: 'written', sessionId, writer, a: 1, n: 0 }]);
    const [question, ...output] = one.sent.slice(before[0] + 1); assert.strictEqual(question.kind, 'ping');
    assert.ok(output.length && output.every(frame => frame.kind === 'output')); assert.strictEqual(two.sent.length, before[1]);
  });

  it('goes on with the new program only when the page has answered behind the news', async () => {
    let start = 1; const typed: string[] = [], writers = new InputWriters({ write: (_id, data) => { typed.push(data); return true; }, startOf: () => start }), writer = 'writer-0123456789', sessionId = 'sess-1';
    for (const read of [false, true]) {
      start = 1; const { manager, peers } = makeManager(undefined, undefined, writers), own = `${writer}-${read}`;
      const { dc } = await attachPeer(manager, peers, `other-${read}`, { pairId: `pair-${read}`, clientId: `client-${read}` });
      await dc.receive({ kind: 'attach', sessionId, writer: own, a: 1, sent: 0 }); await dc.receive({ kind: 'input', sessionId, writer: own, n: 1, data: 'old' });
      start = 2; manager.sendOutput(sessionId, 'new'); await manager.drain(); await dc.flush();
      if (read) await dc.receive({ kind: 'pong' });
      await dc.receive({ kind: 'attach', sessionId, writer: own, a: 2, sent: 1 }); await dc.receive({ kind: 'input', sessionId, writer: own, n: 2, data: `behind-${read}` });
      assert.deepStrictEqual(dc.sent.filter(frame => frame.kind === 'written').at(-1), { kind: 'written', sessionId, writer: own, a: 2, ...(read ? { n: 1 } : { n: 0, unknown: true }) });
    }
    assert.deepStrictEqual(typed, ['old', 'old', 'behind-true']);
  });

  it('answers the attach before the screen, fences the older connection off, and tells of refused input', async () => {
    const typed: string[] = []; let accepts = true;
    const writers = new InputWriters({ write: (_id, data) => { if (accepts) typed.push(data); return accepts; }, startOf: () => 1 });
    const { manager, peers } = makeManager(undefined, undefined, writers), writer = 'writer-0123456789', sessionId = 'sess-1';
    const { dc: one } = await attachPeer(manager, peers, 'other-1', { pairId: 'pair-1' });
    assert.deepStrictEqual(one.sent.find(f => f.kind === 'capabilities'), { kind: 'capabilities', commands: false, numberedInput: true, outputConfirms: true });
    await one.receive({ kind: 'attach', sessionId, writer, a: 1, sent: 0 });
    assert.deepStrictEqual(one.sent.filter(f => f.sessionId === sessionId).map(f => f.kind), ['written', 'screen']);
    await one.receive({ kind: 'input', sessionId, writer, n: 1, data: 'a' });
    const { dc: two } = await attachPeer(manager, peers, 'other-2', { pairId: 'pair-2', clientId: 'client-2' });
    await two.receive({ kind: 'attach', sessionId, writer, a: 2, sent: 2 });
    await one.receive({ kind: 'input', sessionId, writer, n: 2, data: 'late' });
    await two.receive({ kind: 'input', sessionId, writer, n: 2, data: 'b' });
    // Its output says what is written, to the connection that writes.
    const tail = (dc: typeof one) => { const { seq: _seq, ...frame } = dc.sent.at(-1)!; return frame; };
    manager.sendOutput(sessionId, 'ab'); await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));
    assert.deepStrictEqual([tail(one), tail(two)], [{ kind: 'output', sessionId, data: 'ab' }, { kind: 'output', sessionId, data: 'ab', n: 2 }]);
    accepts = false; await two.receive({ kind: 'input', sessionId, writer, n: 3, data: 'c' });
    assert.deepStrictEqual(typed, ['a', 'b']);
    assert.deepStrictEqual(two.sent.filter(f => f.kind === 'written').map(f => [f.a, f.n]), [[2, 1], [2, 2]]);
    // A page that only asks for the writer of the page before it gets the answer and no screen.
    const before = two.sent.length; await two.receive({ kind: 'attach', sessionId, writer: 'writer-of-an-old-page', a: 1, sent: 7, question: true });
    assert.deepStrictEqual(two.sent.slice(before).map(f => f.kind), ['written']);
    manager.closeAll();
  });

  it('lets go of the writer when the page leaves the terminal and when the connection ends', async () => {
    const calls: unknown[] = [];
    class Watched extends InputWriters {
      override detach(line: object, sessionId: string) { calls.push(sessionId); super.detach(line, sessionId); }
      override end(line: object) { calls.push('end'); super.end(line); }
    }
    const { manager, peers } = makeManager(undefined, undefined, new Watched({ write: () => true, startOf: () => 1 }));
    const { dc } = await attachPeer(manager, peers, 'sess-1');
    await dc.receive({ kind: 'detach', sessionId: 'sess-1' }); manager.closeAll();
    assert.deepStrictEqual(calls, ['sess-1', 'end']);
  });
});

describe('DirectPeerManager DataChannel protocol', async () => {
  it('hello with a mismatched protocol version closes the peer', async () => {
    const { manager, peers } = makeManager();
    manager.handleSignal(offerMsg());
    const pc = peers[0];
    pc.triggerLocalDescription('ANSWER_SDP', 'answer');
    const dc = pc.triggerDataChannel();

    await dc.receive({ kind: 'hello', clientId: 'client-1', protocolVersion: DIRECT_PROTOCOL_VERSION + 1 });

    assert.ok(pc.closed || dc.closed, 'expected the peer or channel to be closed on version mismatch');
  });

  it('attach triggers onAttach and sends a screen frame before any output frames, with seq starting at 0 and increasing monotonically', async () => {
    const attachedSessions: string[] = [];
    const { manager, peers } = makeManager((sessionId) => {
      attachedSessions.push(sessionId);
      return 'CURRENT-SCREEN';
    });

    const { dc } = await attachPeer(manager, peers, 'sess-1');
    assert.deepStrictEqual(attachedSessions, ['sess-1']);

    manager.sendOutput('sess-1', 'chunk-1');
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));
    manager.sendOutput('sess-1', 'chunk-2');
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));

    const framesForSession = dc.sent.filter((f) => f.sessionId === 'sess-1');
    assert.strictEqual(framesForSession[0].kind, 'screen');
    assert.strictEqual(framesForSession[0].data, 'CURRENT-SCREEN');
    assert.strictEqual(framesForSession[0].seq, 0);
    assert.strictEqual(framesForSession[1].kind, 'output');
    assert.strictEqual(framesForSession[1].seq, 1);
    assert.strictEqual(framesForSession[2].kind, 'output');
    assert.strictEqual(framesForSession[2].seq, 2);
  });

  it('a deferred attach screen joins the output stream only when it is delivered', async () => {
    const delivers: Array<(screen: string) => void> = [];
    const { manager, peers } = makeManager((_sessionId, deliver) => { delivers.push(deliver); });
    const { dc } = await attachPeer(manager, peers, 'sess-1');
    assert.strictEqual(delivers.length, 1);
    assert.strictEqual(manager.hasAttachedPeers('sess-1'), false);

    manager.sendOutput('sess-1', 'BEFORE-THE-SNAPSHOT');
    delivers[0]('SNAPSHOT');
    manager.sendOutput('sess-1', 'after');
    // A second delivery of the same request is ignored.
    delivers[0]('SNAPSHOT-AGAIN');
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));

    const frames = dc.sent.filter((f) => f.sessionId === 'sess-1').map((f) => [f.kind, f.data, f.seq]);
    assert.deepStrictEqual(frames, [['screen', 'SNAPSHOT', 0], ['output', 'after', 1]]);
  });

  it('a detach before the deferred screen is ready cancels the attach', async () => {
    const delivers: Array<(screen: string) => void> = [];
    const { manager, peers } = makeManager((_sessionId, deliver) => { delivers.push(deliver); });
    const { dc } = await attachPeer(manager, peers, 'sess-1');
    await dc.receive({ kind: 'detach', sessionId: 'sess-1' });
    delivers[0]('STALE');
    manager.sendOutput('sess-1', 'after');
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));

    assert.strictEqual(manager.hasAttachedPeers('sess-1'), false);
    assert.deepStrictEqual(dc.sent.filter((f) => f.sessionId === 'sess-1'), []);
  });

  it('a deferred screen delivered after the peer was torn down attaches and sends nothing', async () => {
    const delivers: Array<(screen: string) => void> = [];
    const { manager, peers } = makeManager((_sessionId, deliver) => { delivers.push(deliver); });
    const { dc } = await attachPeer(manager, peers, 'sess-1');
    manager.closeAll();
    const sentBefore = dc.sent.length;

    assert.doesNotThrow(() => delivers[0]('LATE'));
    manager.sendOutput('sess-1', 'after');
    assert.strictEqual(manager.hasAttachedPeers('sess-1'), false);
    assert.strictEqual(dc.sent.length, sentBefore);
  });

  it('re-attaching a session resets seq (screen resync per R1/R7)', async () => {
    const { manager, peers } = makeManager(() => 'SCREEN');
    const { dc } = await attachPeer(manager, peers, 'sess-1');
    manager.sendOutput('sess-1', 'chunk-1'); // seq 1
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));

    await dc.receive({ kind: 'attach', sessionId: 'sess-1' }); // re-attach

    const framesAfterReattach = dc.sent.filter((f) => f.sessionId === 'sess-1').slice(-1);
    assert.strictEqual(framesAfterReattach[0].kind, 'screen');
    assert.strictEqual(framesAfterReattach[0].seq, 0);
  });

  it('input and resize frames invoke the callbacks supplied at construction, with the sessionId', async () => {
    const { manager, peers, inputCalls, resizeCalls } = makeManager();
    const { dc } = await attachPeer(manager, peers, 'sess-1');

    await dc.receive({ kind: 'input', sessionId: 'sess-1', data: 'ls\n' });
    await dc.receive({ kind: 'resize', sessionId: 'sess-1', cols: 80, rows: 24 });

    assert.deepStrictEqual(inputCalls, [['sess-1', 'ls\n']]);
    assert.deepStrictEqual(resizeCalls, [['sess-1', 80, 24]]);
  });

  it('a fault of one terminal stays with it: the connection and the other terminals go on', async t => {
    t.mock.method(console, 'error', () => {});
    const { manager, peers, inputCalls, resizeCalls } = makeManager(id => { if (id === 'bad') throw new Error('gone'); return 'screen'; });
    const { dc } = await attachPeer(manager, peers, 'bad');
    resizeCalls.push = () => { throw new Error('gone'); };
    await dc.receive({ kind: 'resize', sessionId: 'bad', cols: 80, rows: 24 });
    await dc.receive({ kind: 'attach', sessionId: 'good' }); await dc.receive({ kind: 'input', sessionId: 'good', data: 'y' });
    assert.deepStrictEqual(inputCalls, [['good', 'y']]); assert.equal(manager.hasAttachedPeers('good'), true);
  });

  it('unknown frame kinds are ignored without throwing and without invoking any callback', async () => {
    const { manager, peers, inputCalls } = makeManager();
    const { dc } = await attachPeer(manager, peers, 'sess-1');

    await dc.receive({ kind: 'bogus_kind', sessionId: 'sess-1' });
    assert.deepStrictEqual(inputCalls, []);
  });

  it('hasAttachedPeers reflects whether a session has an attached peer', async () => {
    const { manager, peers } = makeManager();
    assert.strictEqual(manager.hasAttachedPeers('sess-1'), false);
    await attachPeer(manager, peers, 'sess-1');
    assert.strictEqual(manager.hasAttachedPeers('sess-1'), true);
  });
});

describe('DirectPeerManager.closeAll', async () => {
  it('closes every tracked peer connection', async () => {
    const { manager, peers } = makeManager();
    manager.handleSignal(offerMsg({ pairId: 'pair-1', clientId: 'client-1' }));
    manager.handleSignal(offerMsg({ pairId: 'pair-2', clientId: 'client-2' }));

    assert.strictEqual(peers.length, 2);
    manager.closeAll();

    assert.ok(peers.every((pc) => pc.closed));
  });
});

describe('DirectPeerManager malformed signal hardening', async () => {
  const badPayloadCases: Array<{ name: string; payload: unknown }> = [
    { name: 'empty string', payload: '' },
    { name: 'undefined', payload: undefined },
    { name: 'non-string (object)', payload: { sdp: 'x' } },
  ];

  for (const { name, payload } of badPayloadCases) {
    it(`webrtc_offer with ${name} payload is ignored without creating a peer`, async () => {
      const { manager, peers, sendSignalCalls } = makeManager();
      assert.doesNotThrow(() =>
        manager.handleSignal(offerMsg({ payload: payload as never })),
      );
      assert.strictEqual(peers.length, 0);
      assert.deepStrictEqual(sendSignalCalls, []);
    });
  }

  it('webrtc_offer whose SDP is rejected natively does not throw, tears down only that pairing, and emits webrtc_close', async () => {
    const { manager, peers, sendSignalCalls } = makeManager(
      () => 'SCREEN',
      (pc, index) => {
        // Second peer connection (the garbage offer) rejects the SDP.
        if (index === 1) pc.failSetRemoteDescription = true;
      },
    );

    // A healthy attached peer that must survive the bad offer.
    const healthy = await attachPeer(manager, peers, 'sess-1', { pairId: 'pair-good', clientId: 'client-good' });

    assert.doesNotThrow(() =>
      manager.handleSignal(offerMsg({ pairId: 'pair-bad', clientId: 'client-bad', payload: 'GARBAGE_SDP' })),
    );

    const badPc = peers[1];
    assert.strictEqual(badPc.closed, true, 'bad pairing must be torn down');
    assert.strictEqual(healthy.pc.closed, false, 'healthy peer must be unaffected');
    assert.strictEqual(manager.hasAttachedPeers('sess-1'), true);

    const closes = sendSignalCalls.filter((m) => m.type === 'webrtc_close');
    assert.strictEqual(closes.length, 1);
    assert.strictEqual(closes[0].pairId, 'pair-bad');
    assert.strictEqual(closes[0].clientId, 'client-bad');
    assert.strictEqual(closes[0].bridgeId, OUR_BRIDGE_ID);
  });

  const badIceCases: Array<{ name: string; payload: string }> = [
    { name: 'unparseable JSON', payload: 'not-json{{{' },
    { name: 'JSON without a candidate string', payload: JSON.stringify({ mid: '0' }) },
  ];

  for (const { name, payload } of badIceCases) {
    it(`webrtc_ice with ${name} is dropped without tearing down the peer`, async () => {
      const { manager, peers } = makeManager();
      manager.handleSignal(offerMsg());
      const pc = peers[0];

      assert.doesNotThrow(() =>
        manager.handleSignal({ type: 'webrtc_ice', pairId: 'pair-1', bridgeId: OUR_BRIDGE_ID, clientId: 'client-1', payload }),
      );

      assert.strictEqual(pc.closed, false);
      assert.deepStrictEqual(pc.addRemoteCandidateCalls, []);
    });
  }

  it('webrtc_ice whose candidate is rejected natively is dropped without teardown', async () => {
    const { manager, peers } = makeManager(() => 'SCREEN', (pc) => {
      pc.failAddRemoteCandidate = true;
    });
    manager.handleSignal(offerMsg());
    const pc = peers[0];

    assert.doesNotThrow(() =>
      manager.handleSignal({
        type: 'webrtc_ice',
        pairId: 'pair-1',
        bridgeId: OUR_BRIDGE_ID,
        clientId: 'client-1',
        payload: JSON.stringify({ candidate: 'candidate:bad', mid: '0' }),
      }),
    );

    assert.strictEqual(pc.closed, false);
  });

  it('a new webrtc_offer for a clientId with an existing live peer tears down the old peer first', async () => {
    const { manager, peers } = makeManager(() => 'SCREEN');
    const old = await attachPeer(manager, peers, 'sess-1', { pairId: 'pair-old', clientId: 'client-1' });
    assert.strictEqual(manager.hasAttachedPeers('sess-1'), true);

    manager.handleSignal(offerMsg({ pairId: 'pair-new', clientId: 'client-1' }));

    assert.strictEqual(old.pc.closed, true, 'stale peer of the same client must be closed');
    assert.strictEqual(peers.length, 2);
    assert.strictEqual(peers[1].closed, false, 'replacement peer must be live');
    // Old attachment is gone; the new peer has not attached yet.
    assert.strictEqual(manager.hasAttachedPeers('sess-1'), false);
  });
});

describe('DirectPeerManager chunking', async () => {
  it('sendScreen larger than the chunk size emits one screen frame (seq 0) plus output continuations (seq 1..n) that reconstruct the input', async () => {
    const { manager, peers } = makeManager(() => '');
    const { dc } = await attachPeer(manager, peers, 'sess-1');
    dc.sent.length = 0; // discard the attach-time screen frame

    const big = 'x'.repeat(CHUNK_SIZE) + 'y'.repeat(CHUNK_SIZE) + 'z'.repeat(123);
    manager.sendScreen('sess-1', big);
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));

    const frames = dc.sent.filter((f) => f.sessionId === 'sess-1');
    assert.strictEqual(frames.length, 3);
    assert.deepStrictEqual(frames.map((f) => [f.kind, f.seq]), [
      ['screen', 0],
      ['output', 1],
      ['output', 2],
    ]);
    assert.strictEqual(frames.map((f) => f.data).join(''), big);
    assert.ok(frames.every((f) => (f.data as string).length <= CHUNK_SIZE));
  });

  it('sendOutput larger than the chunk size emits multiple output frames with monotonic seq that reconstruct the input', async () => {
    const { manager, peers } = makeManager(() => '');
    const { dc } = await attachPeer(manager, peers, 'sess-1');
    dc.sent.length = 0;

    const big = 'a'.repeat(CHUNK_SIZE + 1); // exactly two chunks
    manager.sendOutput('sess-1', big);
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));
    manager.sendOutput('sess-1', 'tail'); // seq keeps climbing after the chunked burst
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));

    const frames = dc.sent.filter((f) => f.sessionId === 'sess-1');
    assert.deepStrictEqual(frames.map((f) => f.kind), ['output', 'output', 'output']);
    assert.deepStrictEqual(frames.map((f) => f.seq), [1, 2, 3]);
    assert.strictEqual(frames.slice(0, 2).map((f) => f.data).join(''), big);
    assert.strictEqual(frames[2].data, 'tail');
  });

  it('a send failure on one peer drops the frame without tearing down that peer or affecting other peers', async () => {
    const { manager, peers } = makeManager(() => 'SCREEN');
    const good = await attachPeer(manager, peers, 'sess-1', { pairId: 'pair-good', clientId: 'client-good' });
    const bad = await attachPeer(manager, peers, 'sess-1', { pairId: 'pair-bad', clientId: 'client-bad' });
    good.dc.sent.length = 0;
    bad.dc.failSend = true;

    assert.doesNotThrow(() => manager.sendOutput('sess-1', 'payload'));
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));

    assert.deepStrictEqual(
      good.dc.sent.map((f) => [f.kind, f.data]),
      [['output', 'payload']],
    );
    assert.strictEqual(bad.pc.closed, false, 'failing peer must not be torn down by a send error');
    assert.strictEqual(good.pc.closed, false);

    // The failing peer keeps working once sends succeed again.
    bad.dc.failSend = false;
    manager.sendOutput('sess-1', 'after-recovery');
    await manager.drain(); await Promise.all(peers.map(peer => peer.dataChannel.flush()));
    assert.ok(bad.dc.sent.some((f) => f.kind === 'output' && f.data === 'after-recovery'));
  });
});

describe('DirectPeerManager joins small pieces of output', async () => {
  it('in order and complete before the answer to a ping of the page, and not behind a new screen', async () => {
    const { manager, peers } = makeManager(() => 'SCREEN'), { dc } = await attachPeer(manager, peers, 'sess-1');
    const pieces = Array.from({ length: 200 }, (_, i) => `${i};`), print = () => { for (const piece of pieces) manager.sendOutput('sess-1', piece); };
    dc.sent.length = 0; print(); await dc.receive({ kind: 'ping' });
    assert.strictEqual(dc.sent.at(-1)!.kind, 'pong'); const output = dc.sent.slice(0, -1);
    assert.strictEqual(output.map(f => f.data).join(''), pieces.join('')); assert.ok(output.length < 100, String(output.length));
    assert.deepStrictEqual(output.map(f => f.seq), output.map((_, i) => i + 1));
    print(); manager.sendScreen('sess-1', 'new'); await dc.receive({ kind: 'ping' });
    assert.deepStrictEqual(dc.sent.slice(-2).map(f => f.kind), ['screen', 'pong']);
    manager.closeAll();
  });

  it('a letter goes before what waits in other terminals, and nothing goes after the page has left or the connection has ended', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] }); // nothing goes by itself
    const { manager, peers } = makeManager(() => 'SCREEN'), { dc } = await attachPeer(manager, peers, 'other');
    await dc.receive({ kind: 'attach', sessionId: 'sess-1' }); await dc.receive({ kind: 'input', sessionId: 'sess-1', data: 'x' });
    const print = () => { for (let i = 0; i < 200; i++) manager.sendOutput('other', `${i};`); };
    dc.sent.length = 0; print(); manager.sendOutput('sess-1', 'x'); await dc.receive({ kind: 'ping' });
    assert.ok(dc.sent.findIndex(f => f.data === 'x') < dc.sent.findLastIndex(f => f.sessionId === 'other'));
    print(); await dc.receive({ kind: 'detach', sessionId: 'other' }); const before = dc.sent.length; await dc.receive({ kind: 'ping' });
    assert.deepStrictEqual(dc.sent.slice(before).map(f => f.kind), ['pong']);
    const stop = t.mock.method(JoinedOutput.prototype, 'stop'); manager.closeAll();
    assert.strictEqual(stop.mock.callCount(), 1);
  });
});

describe('DirectPeerManager pairing timeout', async () => {
  const PAIRING_TIMEOUT_MS = 30_000; // private const in peer-manager.ts

  it('a peer whose channel never opens is torn down after the 30s pairing timeout', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { manager, peers } = makeManager();
    manager.handleSignal(offerMsg());
    const pc = peers[0];
    assert.strictEqual(pc.closed, false);

    t.mock.timers.tick(PAIRING_TIMEOUT_MS);

    assert.strictEqual(pc.closed, true);
  });

  it('a peer whose channel opens in time is NOT torn down by the pairing timeout', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { manager, peers } = makeManager(() => 'SCREEN');
    const { pc } = await attachPeer(manager, peers, 'sess-1'); // channel open ⇒ keepalive started, pairing timer cleared

    t.mock.timers.tick(PAIRING_TIMEOUT_MS * 2);

    assert.strictEqual(pc.closed, false);
    assert.strictEqual(manager.hasAttachedPeers('sess-1'), true);
  });
});

describe('DirectPeerManager and a page that does not answer pings', async () => {
  for (const says of [{ kind: 'input', sessionId: 'sess-1', data: 'x' }, { kind: 'ping' }, { kind: 'pong' }]) it(`stays connected while its ${says.kind} arrives, and is let go once nothing comes`, async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { manager, peers } = makeManager(), { pc, dc } = await attachPeer(manager, peers, 'sess-1');
    for (let i = 0; i < 6; i++) { t.mock.timers.tick(PING_INTERVAL_MS); await dc.receive(says); }
    assert.strictEqual(pc.closed, false);
    t.mock.timers.tick(2 * PING_INTERVAL_MS);
    assert.strictEqual(pc.closed, false);
    t.mock.timers.tick(PING_INTERVAL_MS);
    assert.strictEqual(pc.closed, true);
    manager.closeAll();
  });
});

describe('DirectPeerManager handshake gating', async () => {
  it('pre-handshake input closes the unauthenticated peer; a separately authenticated peer delivers input and resize', async () => {
    const { manager, peers, inputCalls, resizeCalls } = makeManager();
    manager.handleSignal(offerMsg());
    const unauthenticated = peers[0].triggerDataChannel();
    await unauthenticated.receive({ kind: 'input', sessionId: 'sess-1', data: 'evil' });
    assert.equal(peers[0].closed, true); assert.deepEqual(inputCalls, []); assert.deepEqual(resizeCalls, []);
    const { dc } = await attachPeer(manager, peers, 'sess-1', { pairId: 'authorized', clientId: 'authorized' });
    await dc.receive({ kind: 'input', sessionId: 'sess-1', data: 'ls\n' });
    await dc.receive({ kind: 'resize', sessionId: 'sess-1', cols: 80, rows: 24 });
    assert.deepEqual(inputCalls, [['sess-1', 'ls\n']]); assert.deepEqual(resizeCalls, [['sess-1', 80, 24]]);
    manager.closeAll();
  });});
