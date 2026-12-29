import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateEndpoint, open, seal } from '@security/crypto';
import type { SecureApplication, SecureEnvelope } from '@security/protocol';
import { InputWriter } from './input-writer';
import { SecureEndpointRuntime } from '../secure-endpoint-runtime';
import { LoopbackPeer, type WebSocketLike } from './loopback-peer';
import { LOOPBACK_TIMEOUT_MS, PING_INTERVAL_MS } from './contract';
import { frameMessage } from '../../../../bridge/src/direct-transport/framing';

const ownerId = '00000000-0000-4000-8000-000000000001';
class Socket implements WebSocketLike {
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null; onmessage: WebSocketLike['onmessage'] = null;
  onerror: WebSocketLike['onerror'] = null; onclose: WebSocketLike['onclose'] = null;
  sent: unknown[] = []; wire: ((packet: SecureEnvelope) => Promise<void>) | null = null;
  constructor(readonly url: string) {}
  /** Like the bridge, opens one packet after the other: opening two at once may finish in either order. */
  private delivered = Promise.resolve();
  send(raw: string) {
    const packet = JSON.parse(raw) as SecureEnvelope; this.sent.push(packet);
    this.delivered = this.delivered.then(() => this.wire?.(packet));
  }
  close() { this.readyState = 3; this.onclose?.(undefined); }
  open() { this.readyState = 1; this.onopen?.(undefined); }
  receive(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
}
afterEach(() => vi.useRealTimers());
async function fixture(gatewayOrigin?: string) {
  const browser = await generateEndpoint(ownerId, 'browser'); const bridge = await generateEndpoint(ownerId, 'bridge');
  const runtime = new SecureEndpointRuntime(browser, [{ bridgeId: 'bridge-one', endpoint: bridge.endpoint, permissions: ['read', 'control', 'admin'] }]);
  let socket!: Socket;
  const peer = new LoopbackPeer({ bridgeId: 'bridge-one', clientId: 'tab', port: 43127, gatewayOrigin, nonce: 'legacy-capability', securityRuntime: runtime,
    wsFactory: url => socket = new Socket(url) });
  const connecting = peer.connect();
  const pairId = new URL(socket.url).searchParams.get('pairId')!;
  const channel = `direct:loopback-ws:bridge-one:${pairId}`;
  const received: SecureApplication[] = [];
  async function respond(data: unknown, purpose: 'welcome' | 'application', messageId = crypto.randomUUID()) {
    const now = Date.now();
    const packet = await seal(bridge, browser.endpoint, { type: 'ftown_encrypted', version: 1, senderId: bridge.endpoint.id, recipientId: browser.endpoint.id,
      ownerId, bridgeId: 'bridge-one', channel, purpose, messageId, createdAt: now, expiresAt: now + 120000, receiverEpoch: null }, new TextEncoder().encode(JSON.stringify(data)));
    socket.receive(packet); return packet;
  }
  socket.wire = async packet => {
    const plain = JSON.parse(new TextDecoder().decode(await open(bridge, browser.endpoint, packet,
      { ownerId, bridgeId: 'bridge-one', channel, recipientId: bridge.endpoint.id, purpose: packet.purpose })));
    if (packet.purpose === 'hello') await respond({ type: 'welcome', challenge: plain.challenge, receiverEpoch: 'boot-one' }, 'welcome', packet.messageId);
    else received.push(plain as SecureApplication);
  };
  return { peer, socket, runtime, connecting, pairId, received, respond };
}

describe('encrypted loopback peer', () => {
  it('uses a discovery pair ID without bearer nonce and gates connection on authenticated welcome', async () => {
    const f = await fixture(); let connected = false; void f.connecting.then(() => { connected = true; });
    expect(f.socket.url).not.toContain('legacy-capability'); expect(f.socket.url).not.toContain('nonce=');
    expect(connected).toBe(false); f.socket.open(); await f.connecting; expect(connected).toBe(true);
    expect(f.socket.sent[0]).toMatchObject({ type: 'ftown_encrypted', purpose: 'hello' }); f.peer.close(); f.runtime.dispose();
  });
  it.each([undefined, 'https://bridge.vpn.example'])('encrypts ordered terminal frames and authenticates output on %s', async gateway => {
    const f = await fixture(gateway);
    expect(new URL(f.socket.url).origin).toBe(gateway ? 'wss://bridge.vpn.example' : 'ws://127.0.0.1:43127'); f.socket.open(); await f.connecting;
    const output = vi.fn(); f.peer.attach('session-one', { onOutput: output, onScreen: vi.fn() });
    f.peer.sendInput('session-one', 'PRIVATE-INPUT'); f.peer.sendResize('session-one', 90, 30);
    await vi.waitFor(() => expect(f.received).toHaveLength(4));
    expect(f.received.map(value => value.route.kind === 'terminal' && value.route.frameType)).toEqual(['attach', 'input', 'ping', 'resize']);
    expect(JSON.stringify(f.socket.sent)).not.toContain('PRIVATE-INPUT');
    const encrypted = await f.respond({ type: 'application', route: { kind: 'terminal', sessionId: 'session-one', frameType: 'output', pairId: f.pairId }, data: { kind: 'output', sessionId: 'session-one', data: 'PRIVATE-OUTPUT' }, mcp: null }, 'application');
    await vi.waitFor(() => expect(output).toHaveBeenCalledExactlyOnceWith('PRIVATE-OUTPUT'));
    f.socket.receive(encrypted); await Promise.resolve(); expect(output).toHaveBeenCalledOnce(); f.peer.close(); f.runtime.dispose();
  });
  it('fails closed on a plaintext hello acknowledgement', async () => {
    const f = await fixture(); f.socket.wire = null; const rejected = expect(f.connecting).rejects.toThrow();
    f.socket.open(); f.socket.receive({ kind: 'hello_ack', protocolVersion: 1 });
    await rejected; expect(f.socket.readyState).toBe(3); f.runtime.dispose();
  });
  it('closes only its own socket if closed before handshake completion', async () => {
    const f = await fixture(); const rejected = expect(f.connecting).rejects.toThrow();
    f.peer.close(); await rejected; expect(f.socket.readyState).toBe(3); f.runtime.dispose();
  });
  it('rejects an unopened socket after the loopback budget and reports factory failures asynchronously', async () => {
    vi.useFakeTimers();
    let socket!: Socket;
    const peer = new LoopbackPeer({ bridgeId: 'bridge-one', clientId: 'tab', port: 43127, wsFactory: url => socket = new Socket(url) });
    const rejected = expect(peer.connect()).rejects.toThrow('loopback timeout');
    await vi.advanceTimersByTimeAsync(LOOPBACK_TIMEOUT_MS); await rejected; expect(socket.readyState).toBe(3);
    const broken = new LoopbackPeer({ bridgeId: 'bridge-one', clientId: 'tab', port: 43127, wsFactory: () => { throw new Error('mixed content'); } });
    await expect(broken.connect()).rejects.toThrow('mixed content');
  });
  it('preserves screen/output ordering and isolates detached sessions', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting;
    const frames: string[] = []; const other = vi.fn();
    f.peer.attach('session-one', { onScreen: data => frames.push(`screen:${data}`), onOutput: data => frames.push(`output:${data}`) });
    f.peer.attach('session-two', { onScreen: other, onOutput: other });
    for (const [kind, sessionId, data] of [['screen', 'session-one', 'snapshot'], ['output', 'session-one', 'delta'], ['output', 'unknown', 'foreign']] as const) {
      await f.respond({ type: 'application', route: { kind: 'terminal', sessionId, frameType: kind, pairId: f.pairId }, data: { kind, sessionId, data, seq: 1 }, mcp: null }, 'application');
    }
    await vi.waitFor(() => expect(frames).toEqual(['screen:snapshot', 'output:delta'])); expect(other).not.toHaveBeenCalled();
    f.peer.detach('session-one');
    await f.respond({ type: 'application', route: { kind: 'terminal', sessionId: 'session-one', frameType: 'output', pairId: f.pairId }, data: { kind: 'output', sessionId: 'session-one', data: 'detached', seq: 2 }, mcp: null }, 'application');
    await f.respond({ type: 'application', route: { kind: 'terminal', sessionId: 'session-two', frameType: 'output', pairId: f.pairId }, data: { kind: 'output', sessionId: 'session-two', data: 'sibling', seq: 1 }, mcp: null }, 'application');
    await vi.waitFor(() => expect(other).toHaveBeenCalledExactlyOnceWith('sibling')); expect(frames).toHaveLength(2);
    await vi.waitFor(() => expect(f.received.some(app => app.route.kind === 'terminal' && app.route.frameType === 'detach')).toBe(true));
    f.peer.close(); f.runtime.dispose();
  });
  it('a fault of one terminal stays with it: the connection and the other terminals go on', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await fixture(); f.socket.open(); await f.connecting;
    const other = vi.fn(), ended = vi.fn(), broken = () => { throw new Error('broken'); }; f.peer.onClose(ended);
    f.peer.attach('session-one', { onScreen: broken, onOutput: broken }); f.peer.attach('session-two', { onScreen: other, onOutput: other });
    for (const [kind, sessionId] of [['screen', 'session-one'], ['output', 'session-one'], ['output', 'session-two']] as const) {
      await f.respond({ type: 'application', route: { kind: 'terminal', sessionId, frameType: kind, pairId: f.pairId }, data: { kind, sessionId, data: 'text', seq: 1 }, mcp: null }, 'application');
    }
    await vi.waitFor(() => expect(other).toHaveBeenCalledExactlyOnceWith('text')); expect(ended).not.toHaveBeenCalled(); expect(said).toHaveBeenCalledTimes(2);
    said.mockRestore(); f.peer.close(); f.runtime.dispose();
  });

  it('asks how much of the input arrived when it attaches, and takes in the answer', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting;
    const notWritten = vi.fn(), events = vi.fn(), writer = new InputWriter({ screen: () => 'screen', place: () => 1, notWritten, lost: vi.fn(), changed: vi.fn() });
    const say = (data: { kind: string; [key: string]: unknown }) => f.respond({ type: 'application', route: { kind: 'terminal', sessionId: data.sessionId ?? '', frameType: data.kind, pairId: f.pairId }, data, mcp: null }, 'application');
    await say({ kind: 'capabilities', commands: true, numberedInput: true });
    f.peer.attach('session-one', { onOutput: vi.fn(), onScreen: vi.fn(), onInputEvent: events, writer }); f.peer.sendInput('session-one', 'a'); f.peer.sendInput('session-one', 'b');
    await vi.waitFor(() => expect(f.received.filter(app => app.route.kind === 'terminal' && app.route.frameType === 'input')).toHaveLength(2));
    const sent = f.received.map(app => app.data as { kind: string; writer?: string; a?: number; n?: number; sent?: number }), id = sent[0].writer;
    expect(sent.filter(frame => frame.kind !== 'ping')).toMatchObject([{ kind: 'attach', writer: id, a: 1, sent: 0 }, { kind: 'input', writer: id, n: 1 }, { kind: 'input', writer: id, n: 2 }]);
    await say({ kind: 'written', sessionId: 'session-one', writer: id, a: 1, n: 0 }); await say({ kind: 'written', sessionId: 'session-one', writer: id, a: 1, n: 1 });
    await vi.waitFor(() => expect(notWritten).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ parts: ['b'], refused: true })));
    f.peer.close(); expect(events).not.toHaveBeenCalledWith('lost'); writer.dispose(); f.runtime.dispose();
  });
  it('takes output that says what is written as the confirmation, and tells when the terminal is left', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting;
    const events = vi.fn(), writer = new InputWriter({ screen: () => 'screen', place: () => 1, notWritten: vi.fn(), lost: vi.fn(), changed: vi.fn() });
    const inner = f.peer as unknown as { heartbeat: { alive(): void }; inputs: { detach(id: string): void } }, alive = vi.spyOn(inner.heartbeat, 'alive'), left = vi.spyOn(inner.inputs, 'detach');
    const say = (data: { kind: string; [key: string]: unknown }) => f.respond({ type: 'application', route: { kind: 'terminal', sessionId: data.sessionId ?? '', frameType: data.kind, pairId: f.pairId }, data, mcp: null }, 'application');
    const kinds = () => f.received.map(app => (app.data as { kind: string }).kind);
    await say({ kind: 'capabilities', commands: true, numberedInput: true, outputConfirms: true });
    f.peer.attach('session-one', { onOutput: vi.fn(), onScreen: vi.fn(), onInputEvent: events, writer }); await vi.waitFor(() => expect(kinds()).toEqual(['attach']));
    await say({ kind: 'written', sessionId: 'session-one', writer: (f.received[0].data as { writer: string }).writer, a: 1, n: 0 });
    f.peer.sendInput('session-one', 'a'); await say({ kind: 'output', sessionId: 'session-one', data: 'a', seq: 1, n: 1 });
    await vi.waitFor(() => expect(events.mock.calls).toEqual([['confirmed']])); expect(alive).toHaveBeenCalledOnce();
    await say({ kind: 'pong' }); f.peer.sendInput('session-one', 'b'); f.peer.detach('session-one');
    await vi.waitFor(() => expect(kinds()).toContain('detach')); expect(left).toHaveBeenCalledExactlyOnceWith('session-one');
    f.peer.close(); writer.dispose(); f.runtime.dispose();
  });
  it('confirms typed input with a ping behind it, and reports input the bridge never confirmed when the connection ends', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting;
    const events = vi.fn(), sibling = vi.fn();
    f.peer.attach('session-one', { onOutput: vi.fn(), onScreen: vi.fn(), onInputEvent: events });
    f.peer.attach('session-two', { onOutput: vi.fn(), onScreen: vi.fn(), onInputEvent: sibling });
    f.peer.sendInput('session-one', 'first');
    await vi.waitFor(() => expect(f.received.map(app => app.route.kind === 'terminal' && app.route.frameType)).toEqual(['attach', 'attach', 'input', 'ping']));
    expect(events).not.toHaveBeenCalled();
    await f.respond({ type: 'application', route: { kind: 'terminal', sessionId: '', frameType: 'pong', pairId: f.pairId }, data: { kind: 'pong' }, mcp: null }, 'application');
    await vi.waitFor(() => expect(events.mock.calls).toEqual([['confirmed']]));
    f.peer.sendInput('session-one', 'second');
    f.peer.sendInput('session-two', '\x1b[A', false); // made out of scrolling
    f.peer.detach('session-one'); // the person looks at another session meanwhile
    f.socket.close();
    expect(events.mock.calls).toEqual([['confirmed'], ['lost']]);
    expect(sibling).not.toHaveBeenCalled(); f.runtime.dispose();
  });
  it('checks the resumed encrypted connection with one fresh ping even with a buffered heartbeat reply', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    f.socket.open();
    await f.connecting;
    try {
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      const check = f.peer.probe();
      expect(f.peer.probe()).toBe(check);
      await vi.waitFor(() => expect(f.received.map(app => app.data)).toEqual([{ kind: 'ping' }, { kind: 'ping' }]));
      const result = vi.fn();
      void check.then(result);
      const respond = (kind: 'pong' | 'ping') => f.respond({ type: 'application',
        route: { kind: 'terminal', sessionId: '', frameType: kind, pairId: f.pairId }, data: { kind }, mcp: null }, 'application');
      await respond('pong');
      await respond('ping');
      await vi.waitFor(() => expect(f.received.at(-1)?.data).toEqual({ kind: 'pong' }));
      expect(result).not.toHaveBeenCalled();
      await respond('pong');
      await expect(check).resolves.toBe(true);
    } finally { f.peer.close(); f.runtime.dispose(); }
  });
  it('resets missed pongs and closes only the unresponsive encrypted peer', async () => {
    vi.useFakeTimers(); const f = await fixture(); const sibling = await fixture();
    f.socket.open(); sibling.socket.open(); await Promise.all([f.connecting, sibling.connecting]);
    const closed = vi.fn(); f.peer.onClose(closed);
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS * 2);
    await sibling.respond({ type: 'application', route: { kind: 'terminal', sessionId: '', frameType: 'pong', pairId: sibling.pairId }, data: { kind: 'pong' }, mcp: null }, 'application');
    // A following ping/pong exchange proves the earlier pong was processed in order.
    await sibling.respond({ type: 'application', route: { kind: 'terminal', sessionId: '', frameType: 'ping', pairId: sibling.pairId }, data: { kind: 'ping' }, mcp: null }, 'application');
    await vi.waitFor(() => expect(sibling.received.some(app => app.route.kind === 'terminal' && app.route.frameType === 'pong')).toBe(true));
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
    expect(f.socket.readyState).toBe(3); expect(closed).toHaveBeenCalledOnce(); expect(sibling.socket.readyState).toBe(1);
    sibling.peer.close(); f.runtime.dispose(); sibling.runtime.dispose();
  });
});

describe('whether everything printed before has come', () => {
  async function connected(settles?: true) {
    const f = await fixture(); f.socket.open(); await f.connecting;
    const say = (data: { kind: string } & Record<string, unknown>) => f.respond({ type: 'application', route: { kind: 'terminal', sessionId: '', frameType: data.kind, pairId: f.pairId }, data, mcp: null }, 'application');
    if (settles) { await say({ kind: 'capabilities', commands: true, settles }); await vi.waitFor(() => expect(f.received).toHaveLength(1)); expect(f.received[0]!.data).toEqual({ kind: 'settle', id: 0 }); }
    f.received.length = 0;
    const kinds = () => f.received.map(app => app.data);
    return { ...f, say, kinds };
  }
  const state = (promise: Promise<boolean>) => { const seen: { is?: boolean } = {}; void promise.then(is => { seen.is = is; }); return seen; };

  it('asks a computer that knows the question by its number, and a ping proves only that it answers', async () => {
    const f = await connected(true), one = state(f.peer.outputSettled()), two = state(f.peer.outputSettled()), alive = state(f.peer.answers());
    await vi.waitFor(() => expect(f.kinds()).toEqual([{ kind: 'settle', id: 1 }, { kind: 'settle', id: 2 }, { kind: 'ping' }]));
    await f.say({ kind: 'settled', id: 0 }); await f.say({ kind: 'pong' });
    await vi.waitFor(() => expect(alive.is).toBe(true)); expect([one.is, two.is]).toEqual([undefined, undefined]);
    await f.say({ kind: 'settled', id: 2 }); await vi.waitFor(() => expect(two.is).toBe(true)); expect(one.is).toBeUndefined();
    f.peer.close(); await vi.waitFor(() => expect(one.is).toBe(false));
    await expect(f.peer.outputSettled()).resolves.toBe(false); f.runtime.dispose();
  });

  it('answers a question inside output once, also for a terminal that was left, and nothing without a question', async () => {
    const f = await connected(true);
    const output = (kind: string, more: object) => f.respond({ type: 'application', route: { kind: 'terminal', sessionId: 'left', frameType: kind, pairId: f.pairId }, data: { kind, sessionId: 'left', data: 'x', seq: 1, ...more }, mcp: null }, 'application');
    await output('output', {}); await output('output', { ask: true }); await output('screen', { ask: true }); await f.say({ kind: 'ping' });
    await vi.waitFor(() => expect(f.kinds()).toEqual([{ kind: 'pong' }, { kind: 'pong' }, { kind: 'pong' }]));
    f.peer.close(); f.runtime.dispose();
  });

  it('gives up when the screen does not come, and the connection stays', async () => {
    const f = await connected(true); vi.useFakeTimers(); const asked = state(f.peer.outputSettled());
    await vi.advanceTimersByTimeAsync(14_999); expect(asked.is).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1); expect(asked.is).toBe(false); expect(f.socket.readyState).toBe(1);
    f.peer.close(); f.runtime.dispose();
  });

  it('asks an older computer with a ping, and sends it nothing it does not know', async () => {
    const f = await connected(), asked = state(f.peer.outputSettled());
    await f.say({ kind: 'capabilities', commands: true });
    await vi.waitFor(() => expect(f.kinds()).toEqual([{ kind: 'ping' }])); expect(asked.is).toBeUndefined();
    await f.say({ kind: 'pong' }); await vi.waitFor(() => expect(asked.is).toBe(true));
    expect(f.kinds()).toHaveLength(1); f.peer.close(); f.runtime.dispose();
  });
});

describe('dashboard commands on the encrypted loopback peer', () => {
  const capabilities = (f: Awaited<ReturnType<typeof fixture>>) => f.respond({ type: 'application', mcp: null,
    route: { kind: 'terminal', sessionId: '', frameType: 'capabilities', pairId: f.pairId }, data: { kind: 'capabilities', commands: true } }, 'application');
  const route = (requestId: string) => ({ kind: 'command' as const, requestId, command: 'list_sessions', sessionId: null });

  it('offers commands once the bridge announces them', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting;
    expect(f.peer.canCommand()).toBe(false);
    await capabilities(f);
    await expect(f.peer.whenCommandsKnown()).resolves.toBe(true);
    expect(f.peer.canCommand()).toBe(true);
    f.peer.close(); expect(f.peer.canCommand()).toBe(false); f.runtime.dispose();
  });

  it('stops waiting for an announcement shortly after connecting to a bridge that never makes one, and on close', async () => {
    vi.useFakeTimers();
    const silent = await fixture(); silent.socket.open(); await silent.connecting;
    let known: boolean | undefined; void silent.peer.whenCommandsKnown().then(value => { known = value; });
    await vi.advanceTimersByTimeAsync(1_499); expect(known).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1); expect(known).toBe(false);
    silent.peer.close(); silent.runtime.dispose();
    const closing = await fixture(); closing.socket.open(); await closing.connecting; closing.peer.close();
    await expect(closing.peer.whenCommandsKnown()).resolves.toBe(false); closing.runtime.dispose();
  });

  it('seals and delivers a command on an attached channel after relay disconnect', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting; await capabilities(f);
    f.runtime.disconnected();
    expect(f.runtime.state('bridge-one').status).toBe('offline');
    const handle = f.peer.command(route('read-one'), { type: 'list_sessions', requestId: 'read-one', payload: { bridgeId: 'bridge-one' } });
    await handle.sent;
    await vi.waitFor(() => expect(f.received).toHaveLength(1));
    expect(f.received[0]).toMatchObject({ route: route('read-one'), data: { type: 'list_sessions', requestId: 'read-one' } });
    expect(JSON.stringify(f.socket.sent)).not.toContain('list_sessions');
    const reply = { type: 'command_response', response: { requestId: 'read-one', success: true, data: { sessions: [] } } };
    await f.respond({ type: 'application', route: { kind: 'response', requestId: 'read-one' }, data: reply, mcp: null }, 'application', 'read-one');
    await expect(handle.answer).resolves.toEqual(reply);
    f.peer.close(); f.runtime.dispose();
  });

  it('sends commands in call order, interleaved with terminal frames', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting; await capabilities(f);
    f.peer.attach('session-one', { onOutput: vi.fn(), onScreen: vi.fn() });
    const first = f.peer.command(route('order-one'), { type: 'list_sessions', requestId: 'order-one', payload: {} });
    f.peer.sendInput('session-one', 'x');
    const second = f.peer.command({ ...route('order-two'), command: 'stop_session', sessionId: 'session-one' }, { type: 'stop_session', requestId: 'order-two', payload: { sessionId: 'session-one' } });
    await Promise.all([first.sent, second.sent]);
    await vi.waitFor(() => expect(f.received).toHaveLength(5));
    expect(f.received.map(app => app.route.kind === 'terminal' ? app.route.frameType : app.route.kind === 'command' ? app.route.requestId : '?'))
      .toEqual(['attach', 'order-one', 'input', 'ping', 'order-two']);
    first.answer.catch(() => {}); second.answer.catch(() => {});
    f.peer.close(); f.runtime.dispose();
  });

  it('a command goes behind letters that waited for more', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting;
    const writer = new InputWriter({ screen: () => null, place: () => 0, notWritten() {}, lost() {}, changed() {} }), text = 'abcdefghijklmnopqrstuv';
    f.peer.attach('session-one', { onOutput: vi.fn(), onScreen: vi.fn(), writer });
    await f.respond({ type: 'application', route: { kind: 'terminal', frameType: 'capabilities', sessionId: '', pairId: f.pairId }, data: { kind: 'capabilities', commands: true, numberedInput: true }, mcp: null }, 'application');
    await vi.waitFor(() => expect(f.received).toHaveLength(1)); const { writer: id, a } = f.received[0].data as { writer: string; a: number };
    await f.respond({ type: 'application', route: { kind: 'terminal', frameType: 'written', sessionId: 'session-one', pairId: f.pairId }, data: { kind: 'written', sessionId: 'session-one', writer: id, a, n: 0 }, mcp: null }, 'application');
    await vi.waitFor(() => { expect(writer.numbers).toBe(true); });
    for (const letter of text) f.peer.sendInput('session-one', letter);
    const { sent, answer } = f.peer.command(route('behind'), { type: 'list_sessions', requestId: 'behind', payload: {} }); answer.catch(() => {}); await sent;
    const order = () => f.received.map(app => app.route.kind === 'command' ? 'command' : (app.data as { kind: string; data?: string }).kind === 'input' ? (app.data as { data: string }).data : '').filter(Boolean);
    await vi.waitFor(() => { expect(order()).toContain('command'); });
    expect(order()).toEqual([...text.slice(0, 16), text.slice(16), 'command']);
    f.peer.close(); f.runtime.dispose();
  });

  it('reassembles an answer that arrives in frames', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting; await capabilities(f);
    const handle = f.peer.command(route('read-two'), { type: 'list_sessions', requestId: 'read-two', payload: { bridgeId: 'bridge-one' } });
    await handle.sent;
    const reply = { type: 'command_response', response: { requestId: 'read-two', success: true, data: { sessions: Array.from({ length: 400 }, (_, i) => ({ id: `s${i}`, title: 'x'.repeat(200) })) } } };
    // Seal without delivering, then deliver the envelope as frames.
    const original = f.socket.onmessage; let captured = '';
    f.socket.onmessage = event => { captured = (event as { data: string }).data; };
    await f.respond({ type: 'application', route: { kind: 'response', requestId: 'read-two' }, data: reply, mcp: null }, 'application', 'read-two');
    f.socket.onmessage = original;
    const frames = frameMessage(captured);
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) f.socket.onmessage?.({ data: frame });
    await expect(handle.answer).resolves.toEqual(reply);
    f.peer.close(); f.runtime.dispose();
  });

  it('an action cancelled while waiting for encryption never reaches the owner', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting; await capabilities(f);
    const before = f.socket.sent.length;
    const cancellation = new AbortController();
    const handle = f.peer.command({ ...route('cancelled-write'), command: 'stop_session', sessionId: 's' },
      { type: 'stop_session', requestId: 'cancelled-write', payload: { sessionId: 's', bridgeId: 'bridge-one' } },
      () => cancellation.signal.throwIfAborted());
    cancellation.abort();
    try {
      await handle.sent;
      expect(f.socket.sent).toHaveLength(before);
      await expect(handle.answer).rejects.toMatchObject({ name: 'DirectUnsentError' });
    } finally { f.peer.close(); f.runtime.dispose(); }
  });

  it('reports a command on a closed peer as never sent', async () => {
    const f = await fixture(); f.socket.open(); await f.connecting; f.peer.close();
    const handle = f.peer.command(route('read-three'), {});
    await handle.sent;
    await expect(handle.answer).rejects.toMatchObject({ name: 'DirectUnsentError' });
    f.runtime.dispose();
  });
});
