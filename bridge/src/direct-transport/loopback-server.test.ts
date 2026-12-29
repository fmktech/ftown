/**
 * Contract-level tests for LoopbackPeerServer (docs/plans/loopback-transport-addendum.md,
 * rules L1/L3, and the DirectMessage wire contract in contract.ts shared with the WebRTC
 * transport). Written against the FROZEN addendum module surface — the implementation
 * (loopback-server.ts) may not exist yet; this file documents the expected contract and
 * is the gate the implementer's module must satisfy.
 *
 * Module surface assumed (frozen addendum, Bridge section):
 *   new LoopbackPeerServer({ nonce, allowedOrigins, onInput, onResize, onAttach, bridgeId })
 *   server.attach(httpServer)   — binds the /ws upgrade handler onto an existing http.Server
 *                                  (the addendum's constructor fields don't include the
 *                                  http.Server itself, mirroring DirectPeerManager's
 *                                  lazy-connection pattern; `attach` is this test's
 *                                  interpretation of how L1's "EXISTING loopback-only local
 *                                  API server" gets wired — see ambiguity note in the report).
 *   sendOutput(sessionId, data) / sendScreen(sessionId, data) / hasAttachedPeers(sessionId)
 *   closeAll()
 *
 * Real sockets on loopback (127.0.0.1:0, ephemeral port), real `ws` client — same
 * convention as other bridge integration tests (e.g. local-api-server.test.ts uses a real
 * http server + fetch).
 */
import { describe, it, before, after, beforeEach, afterEach, mock } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { secureFixture } from '../security/bridge/fixtures.test.js';
import { loadLocalIdentity } from '../security/bridge/identity.js';
import { MAX_ENVELOPE_BYTES, seal, open } from '../security/crypto.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import headless from '@xterm/headless';
import serialize from '@xterm/addon-serialize';
import { betweenSequences, catchUpScreen } from '../stored-screen.js';

import { LoopbackPeerServer } from './loopback-server.js';
import { InputWriters } from './input-writers.js';
import { WAITING_BYTES } from './line-pace.js';
import { ASK_EVERY_MS, CARRIED_MS } from './paced-output.js';
import { DIRECT_PROTOCOL_VERSION, PING_INTERVAL_MS } from './contract.js';
import { JoinedOutput } from './joined-output.js';
import type { DirectMessage } from './contract.js';
import { HUNG_MS, waitUntil } from '../wait-until.test.js';

const NONCE = 'unit-public-pair-id';
const ALLOWED_ORIGIN = 'http://localhost:5173';
const BRIDGE_ID = 'bridge';
const secureHarnesses = new Map<number, { security: Awaited<ReturnType<typeof secureFixture>>['security']; remote: Awaited<ReturnType<typeof loadLocalIdentity>>; directory: string }>();

/** Private chunking constant mirrored from peer-manager.ts (MAX_FRAME_DATA_CHARS). */
const CHUNK_SIZE = 32_000;

interface Harness {
  httpServer: Server;
  loopback: LoopbackPeerServer;
  port: number;
  onInputCalls: Array<[string, string]>;
  onResizeCalls: Array<[string, number, number]>;
  attachScreens: Map<string, string>;
}

async function startHarness(overrides?: {
  attachScreens?: Map<string, string>;
  onAttach?: (sessionId: string, deliver: (screen: string) => void) => string | void;
  writers?: InputWriters;
  onCatchUp?: (sessionId: string, deliver: (screen: string) => void) => void;
  now?: () => number;
  later?: (ms: number, run: () => void) => () => void;
  stops?: () => number;
}): Promise<Harness> {
  const httpServer = createServer();
  const directory = await mkdtemp(join(tmpdir(), 'ftown-loopback-unit-'));
  const secure = await secureFixture(directory, async () => new Response('{}'));
  const remote = await loadLocalIdentity(directory, secure.pointer.ownerId!);
  const onInputCalls: Array<[string, string]> = [];
  const onResizeCalls: Array<[string, number, number]> = [];
  const attachScreens = overrides?.attachScreens ?? new Map<string, string>();

  const loopback = new LoopbackPeerServer({
    security: secure.security,
    nonce: NONCE,
    allowedOrigins: [ALLOWED_ORIGIN],
    bridgeId: BRIDGE_ID,
    onInput: (sessionId: string, data: string) => onInputCalls.push([sessionId, data]),
    onResize: (sessionId: string, cols: number, rows: number) => onResizeCalls.push([sessionId, cols, rows]),
    writers: overrides?.writers,
    onAttach: overrides?.onAttach ?? ((sessionId: string) => attachScreens.get(sessionId) ?? ''),
    onCatchUp: overrides?.onCatchUp, now: overrides?.now, later: overrides?.later,
    // On a busy machine this process can stand still itself. The question that follows would come into any test.
    stops: overrides?.stops ?? (() => 0),
  });
  loopback.attach(httpServer);

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as AddressInfo).port;
  secureHarnesses.set(port, { security: secure.security, remote, directory });

  return { httpServer, loopback, port, onInputCalls, onResizeCalls, attachScreens };
}

async function stopHarness(h: Harness): Promise<void> {
  h.loopback.closeAll();
  const secure = secureHarnesses.get(h.port); secureHarnesses.delete(h.port);
  if (secure) { await secure.security.close(); await rm(secure.directory, { recursive: true, force: true }); }
  await new Promise<void>((resolve) => h.httpServer.close(() => resolve()));
}

function wsUrl(port: number, nonce?: string): string {
  const qs = nonce === undefined ? '' : `?pairId=${encodeURIComponent(nonce)}`;
  return `ws://127.0.0.1:${port}/ws${qs}`;
}

/**
 * Ordered inbound-message queue for one socket. Attached the instant the socket
 * is created (before 'open' even fires) so that a burst of frames arriving in
 * the same read (e.g. a chunked screen: screen + N output continuations, which
 * the server writes back-to-back) can never race a consumer that calls `next()`
 * sequentially with `await` in between — a bare `socket.once('message', ...)`
 * re-armed only after each `await` can miss a message emitted synchronously
 * right after the previous one, before the microtask queue drains.
 */
class MessageQueue {
  pings = 0;
  private readonly pending: DirectMessage[] = [];
  private readonly waiters: Array<(msg: DirectMessage) => void> = [];

  constructor(socket: WebSocket) {
    let pending = Promise.resolve();
    socket.on('message', raw => {
      pending = pending.then(async () => {
        const location = new URL(socket.url); const state = secureHarnesses.get(Number(location.port));
        if (!state) return; // the test is over
        const packet = JSON.parse(String(raw));
        const decoded = JSON.parse(new TextDecoder().decode(await open(state.remote, state.security.endpoint, packet, {
          ownerId: state.remote.endpoint.ownerId, bridgeId: BRIDGE_ID, channel: `direct:loopback-ws:${BRIDGE_ID}:${location.searchParams.get('pairId')}`,
          recipientId: state.remote.endpoint.id, purpose: packet.purpose })));
        const msg = packet.purpose === 'welcome' ? { kind: 'hello_ack', bridgeId: BRIDGE_ID, protocolVersion: DIRECT_PROTOCOL_VERSION } as DirectMessage : decoded.data as DirectMessage;
        if (msg.kind === 'ping') { this.pings++; return; } // comes at any time
        if ('ask' in msg) { this.pings++; delete msg.ask; }
        const waiter = this.waiters.shift(); if (waiter) waiter(msg); else this.pending.push(msg);
      });
    });;
  }

  next(): Promise<DirectMessage> {
    const queued = this.pending.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('message timeout')), HUNG_MS);
      this.waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }
}

const queues = new WeakMap<WebSocket, MessageQueue>();

function queueFor(socket: WebSocket): MessageQueue {
  let queue = queues.get(socket);
  if (!queue) {
    queue = new MessageQueue(socket);
    queues.set(socket, queue);
  }
  return queue;
}

/** Frames a test socket has been asked to send but has not finished sealing yet. */
const outgoingBySocket = new WeakMap<WebSocket, () => Promise<void>>();

/** Resolves once every frame passed to `socket.send` so far is on the wire. */
function sent(socket: WebSocket): Promise<void> {
  return outgoingBySocket.get(socket)?.() ?? Promise.resolve();
}

/** Connects and resolves either with the open socket, or rejects with the rejection response. */
function connect(
  port: number,
  opts: { nonce?: string; origin?: string; host?: string } = {},
): Promise<{ socket?: WebSocket; rejected?: { statusCode: number } }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl(port, opts.nonce), {
      headers: {
        ...(opts.origin === undefined ? {} : { Origin: opts.origin }),
        ...(opts.host === undefined ? {} : { Host: opts.host }),
      },
    });
    const nativeSend = socket.send.bind(socket);
    let outgoing = Promise.resolve();
    outgoingBySocket.set(socket, () => outgoing);
    socket.send = ((data: unknown) => {
      let frame: { kind?: string; sessionId?: string; protocolVersion?: number };
      try { frame = JSON.parse(String(data)); } catch { nativeSend(data as WebSocket.Data); return; }
      outgoing = outgoing.then(async () => {
        const state = secureHarnesses.get(port)!;
        const pairId = new URL(socket.url).searchParams.get('pairId')!;
        const channel = `direct:loopback-ws:${BRIDGE_ID}:${pairId}`;
        const hello = frame.kind === 'hello';
        const body = hello ? { type: 'hello', challenge: randomUUID() } : { type: 'application', route: { kind: 'terminal',
          sessionId: frame.sessionId ?? '', frameType: frame.kind, pairId }, data: frame, mcp: null };
        const packet = await seal(state.remote, state.security.endpoint, { type: 'ftown_encrypted', version: 1, senderId: state.remote.endpoint.id,
          recipientId: state.security.endpoint.id, ownerId: state.remote.endpoint.ownerId, bridgeId: BRIDGE_ID, channel,
          purpose: hello ? 'hello' : 'application', messageId: randomUUID(), createdAt: Date.now(), expiresAt: Date.now() + 60000,
          receiverEpoch: hello ? null : state.security.receiverEpoch }, new TextEncoder().encode(JSON.stringify(body)));
        nativeSend(JSON.stringify(hello && frame.protocolVersion !== DIRECT_PROTOCOL_VERSION ? { ...packet, version: 2 } : packet));
      });
    }) as typeof socket.send;
    // Arm the message queue immediately — before 'open' — so nothing sent by
    // the server the instant the connection opens can be missed.
    queueFor(socket);
    const timer = setTimeout(() => reject(new Error('connect timeout')), 2_000);
    socket.once('open', () => {
      clearTimeout(timer);
      resolve({ socket });
    });
    socket.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      socket.terminate();
      resolve({ rejected: { statusCode: res.statusCode ?? 0 } });
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForMessage(socket: WebSocket): Promise<DirectMessage> {
  return queueFor(socket).next();
}

function waitForClose(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    socket.once('close', (code) => resolve(code));
  });
}

async function handshake(port: number): Promise<WebSocket> {
  const { socket } = await connect(port, { nonce: NONCE, origin: ALLOWED_ORIGIN });
  assert.ok(socket, 'expected the valid-pair-id/allowed-origin connection to open');
  const hello: DirectMessage = { kind: 'hello', clientId: 'client-1', protocolVersion: DIRECT_PROTOCOL_VERSION };
  socket!.send(JSON.stringify(hello));
  const ack = await waitForMessage(socket!);
  assert.strictEqual(ack.kind, 'hello_ack');
  return socket!;
}

describe('LoopbackPeerServer upgrade auth (L1)', () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await stopHarness(h);
  });

  it('rejects a malformed public pair identifier before upgrade', async () => {
    const result = await connect(h.port, { nonce: 'invalid/pair/id', origin: ALLOWED_ORIGIN });
    assert.ok(result.rejected, 'expected the upgrade to be rejected');
    assert.strictEqual(result.rejected!.statusCode, 403);
  });

  it('rejects an upgrade with a missing public pair identifier', async () => {
    const result = await connect(h.port, { origin: ALLOWED_ORIGIN });
    assert.ok(result.rejected, 'expected the upgrade to be rejected');
    assert.strictEqual(result.rejected!.statusCode, 403);
  });

  it('rejects an upgrade from a disallowed Origin', async () => {
    const result = await connect(h.port, { nonce: NONCE, origin: 'http://evil.example.com' });
    assert.ok(result.rejected, 'expected the upgrade to be rejected');
    assert.strictEqual(result.rejected!.statusCode, 403);
  });

  it('accepts an upgrade with the well-formed public pair identifier and an allowed localhost Origin', async () => {
    const result = await connect(h.port, { nonce: NONCE, origin: ALLOWED_ORIGIN });
    assert.ok(result.socket, 'expected the connection to open');
    result.socket!.close();
  });
});

describe('LoopbackPeerServer payload limit', () => {
  it('accepts a message at the envelope limit and closes an oversized fragmented message', { timeout: 5000 }, async t => {
    const h = await startHarness();
    const ws = new WebSocket(wsUrl(h.port, NONCE), { origin: ALLOWED_ORIGIN });
    try {
      await once(ws, 'open', { signal: t.signal });
      const pong = once(ws, 'pong', { signal: t.signal });
      ws.send(Buffer.alloc(MAX_ENVELOPE_BYTES));
      ws.ping();
      await pong;
      const closed = once(ws, 'close', { signal: t.signal });
      ws.send(Buffer.alloc(MAX_ENVELOPE_BYTES), { fin: false });
      ws.send(Buffer.alloc(1), { fin: true });
      await closed;
    } finally { ws.terminate(); await stopHarness(h); }
  });
});

describe('LoopbackPeerServer hello gating (L3)', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await stopHarness(h);
  });

  it('closes the socket on a protocol version mismatch', async () => {
    const { socket } = await connect(h.port, { nonce: NONCE, origin: ALLOWED_ORIGIN });
    const hello: DirectMessage = { kind: 'hello', clientId: 'client-1', protocolVersion: DIRECT_PROTOCOL_VERSION + 1 };
    const closed = waitForClose(socket!);
    socket!.send(JSON.stringify(hello));
    await closed;
  });

  it('ignores attach/input/resize sent before hello', async () => {
    const { socket } = await connect(h.port, { nonce: NONCE, origin: ALLOWED_ORIGIN });
    h.attachScreens.set('sess-1', 'SCREEN');

    const attach: DirectMessage = { kind: 'attach', sessionId: 'sess-1' };
    const input: DirectMessage = { kind: 'input', sessionId: 'sess-1', data: 'ls\n' };
    const resize: DirectMessage = { kind: 'resize', sessionId: 'sess-1', cols: 80, rows: 24 };
    socket!.send(JSON.stringify(attach));
    socket!.send(JSON.stringify(input));
    socket!.send(JSON.stringify(resize));

    // Once the frames are really on the wire, give the server a beat to (not)
    // process them; assert nothing arrived/fired.
    await sent(socket!);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepStrictEqual(h.onInputCalls, []);
    assert.deepStrictEqual(h.onResizeCalls, []);
    assert.strictEqual(h.loopback.hasAttachedPeers('sess-1'), false);
    socket!.close();
  });

  it('processes attach/input/resize normally after hello_ack', async () => {
    h.attachScreens.set('sess-1', 'SCREEN');
    const socket = await handshake(h.port);

    const attach: DirectMessage = { kind: 'attach', sessionId: 'sess-1' };
    socket.send(JSON.stringify(attach));
    const screenMsg = await waitForMessage(socket);
    assert.strictEqual(screenMsg.kind, 'screen');

    const input: DirectMessage = { kind: 'input', sessionId: 'sess-1', data: 'ls\n' };
    const resize: DirectMessage = { kind: 'resize', sessionId: 'sess-1', cols: 80, rows: 24 };
    socket.send(JSON.stringify(input));
    socket.send(JSON.stringify(resize));
    await sent(socket);
    await waitUntil(() => h.onInputCalls.length > 0 && h.onResizeCalls.length > 0);

    assert.deepStrictEqual(h.onInputCalls, [['sess-1', 'ls\n']]);
    assert.deepStrictEqual(h.onResizeCalls, [['sess-1', 80, 24]]);
    socket.close();
  });
});

describe('LoopbackPeerServer numbered input', () => {
  const WRITER = 'writer-0123456789';
  async function numbered(onAttach?: (sessionId: string, deliver: (screen: string) => void) => string | void) {
    const typed: string[] = []; const state = { accepts: true, start: 1 };
    const writers = new InputWriters({ write: (_id, data) => { if (state.accepts) typed.push(data); return state.accepts; }, startOf: () => state.start });
    const h = await startHarness({ writers, ...(onAttach && { onAttach }) }); h.attachScreens.set('sess-1', 'SCREEN');
    const open = async () => {
      const socket = await handshake(h.port);
      assert.deepStrictEqual(await waitForMessage(socket), { kind: 'capabilities', commands: false, numberedInput: true, outputConfirms: true });
      const send = (frame: DirectMessage) => { socket.send(JSON.stringify(frame)); };
      return { socket, send, next: () => waitForMessage(socket),
        attach: (a: number, sent: number) => send({ kind: 'attach', sessionId: 'sess-1', writer: WRITER, a, sent }),
        input: (n: number, data: string) => send({ kind: 'input', sessionId: 'sess-1', writer: WRITER, n, data }) };
    };
    return { h, typed, state, open };
  }
  const written = (a: number, n: number) => ({ kind: 'written', sessionId: 'sess-1', writer: WRITER, a, n });

  it('answers the attach before the screen, and a second connection learns what the first one brought', async () => {
    const t = await numbered();
    try {
      const one = await t.open(); one.attach(1, 0);
      assert.deepStrictEqual(await one.next(), written(1, 0)); assert.strictEqual((await one.next()).kind, 'screen');
      one.input(1, 'a'); one.input(2, 'b'); one.send({ kind: 'ping' }); assert.strictEqual((await one.next()).kind, 'pong');
      const two = await t.open(); two.attach(2, 4);
      assert.deepStrictEqual(await two.next(), written(2, 2)); assert.strictEqual((await two.next()).kind, 'screen');
      one.input(3, 'late'); one.send({ kind: 'ping' }); assert.strictEqual((await one.next()).kind, 'pong');
      two.input(3, 'c'); two.send({ kind: 'ping' }); assert.strictEqual((await two.next()).kind, 'pong');
      assert.deepStrictEqual(t.typed, ['a', 'b', 'c']);
    } finally { await stopHarness(t.h); }
  });

  it('a page that asks for the writer of the page before it gets both answers, one screen, and its own numbers', async () => {
    let screens = 0;
    const t = await numbered(() => { screens++; return 'SCREEN'; }); // ready at once: the case in which two went out
    try {
      const old = await t.open(); old.attach(1, 0); assert.deepStrictEqual(await old.next(), written(1, 0)); assert.strictEqual((await old.next()).kind, 'screen');
      for (let n = 1; n <= 5; n++) old.input(n, 'x');
      old.send({ kind: 'ping' }); assert.strictEqual((await old.next()).kind, 'pong');
      const page = await t.open(), OWN = 'writer-of-the-new-page';
      page.send({ kind: 'attach', sessionId: 'sess-1', writer: WRITER, a: 2 ** 41, sent: 8, question: true }); page.send({ kind: 'attach', sessionId: 'sess-1', writer: OWN, a: 1, sent: 0 });
      assert.deepStrictEqual(await page.next(), written(2 ** 41, 5));
      assert.deepStrictEqual(await page.next(), { ...written(1, 0), writer: OWN });
      assert.strictEqual((await page.next()).kind, 'screen'); assert.strictEqual(screens, 2);
      page.send({ kind: 'input', sessionId: 'sess-1', writer: OWN, n: 1, data: 'y' }); page.send({ kind: 'ping' }); assert.strictEqual((await page.next()).kind, 'pong');
      old.input(6, 'late'); old.send({ kind: 'ping' }); assert.strictEqual((await old.next()).kind, 'pong');
      t.h.loopback.sendOutput('sess-1', 'y'); const output = await page.next();
      assert.deepStrictEqual([output.kind, (output as { n?: number }).n], ['output', 1]);
      assert.deepStrictEqual(t.typed, ['x', 'x', 'x', 'x', 'x', 'y']);
    } finally { await stopHarness(t.h); }
  });

  it('says that another program was started before the first output of it', async () => {
    const t = await numbered();
    try {
      const one = await t.open(); one.attach(1, 0); await one.next(); await one.next(); one.input(1, 'a'); one.send({ kind: 'ping' }); await one.next();
      t.state.start = 2; t.h.loopback.sendOutput('sess-1', 'new prompt'); t.h.loopback.sendOutput('sess-1', '$ ');
      assert.deepStrictEqual(await one.next(), written(1, 1)); assert.strictEqual((await one.next() as { data: string }).data.slice(0, 10), 'new prompt');
      one.input(2, 'for the one before'); one.send({ kind: 'ping' }); let last = await one.next(); while (last.kind === 'output') last = await one.next();
      assert.strictEqual(last.kind, 'pong'); assert.deepStrictEqual(t.typed, ['a']);
      // Not answered behind the news yet, so this attach may have crossed it.
      one.attach(2, 1); let answer = await one.next(); while (answer.kind !== 'written') answer = await one.next();
      assert.deepStrictEqual(answer, { ...written(2, 0), unknown: true });
    } finally { await stopHarness(t.h); }
  });

  it('lets go of the writer when the page leaves the terminal and when the connection ends', async () => {
    const calls: unknown[] = [];
    class Watched extends InputWriters {
      override detach(line: object, sessionId: string) { calls.push(sessionId); super.detach(line, sessionId); }
      override end(line: object) { calls.push('end'); super.end(line); }
    }
    const h = await startHarness({ writers: new Watched({ write: () => true, startOf: () => 1 }) });
    try {
      const socket = await handshake(h.port);
      socket.send(JSON.stringify({ kind: 'detach', sessionId: 'sess-1' } satisfies DirectMessage)); await waitUntil(() => calls.length === 1);
      socket.close(); await waitUntil(() => calls.length === 2); assert.deepStrictEqual(calls, ['sess-1', 'end']);
    } finally { await stopHarness(h); }
  });

  it('says in its output what is written, to each page its own number', async () => {
    const t = await numbered();
    try {
      const one = await t.open(), two = await t.open(); one.attach(1, 0); await one.next(); await one.next();
      two.send({ kind: 'attach', sessionId: 'sess-1' }); assert.strictEqual((await two.next()).kind, 'screen');
      t.h.loopback.sendOutput('sess-1', 'before'); assert.deepStrictEqual(await one.next(), { kind: 'output', sessionId: 'sess-1', data: 'before', seq: 1 }); await two.next();
      one.input(1, 'a'); one.input(2, 'b'); one.send({ kind: 'ping' }); await one.next();
      t.h.loopback.sendOutput('sess-1', 'ab');
      assert.deepStrictEqual(await one.next(), { kind: 'output', sessionId: 'sess-1', data: 'ab', seq: 2, n: 2 });
      assert.deepStrictEqual(await two.next(), { kind: 'output', sessionId: 'sess-1', data: 'ab', seq: 2 });
    } finally { await stopHarness(t.h); }
  });

  it('answers also when no screen comes', async () => {
    const t = await numbered(() => undefined);
    try { const one = await t.open(); one.attach(1, 0); assert.deepStrictEqual(await one.next(), written(1, 0)); } finally { await stopHarness(t.h); }
  });

  it('tells of refused input before the pong that would confirm it', async () => {
    const t = await numbered();
    try {
      const one = await t.open(); one.attach(1, 0); await one.next(); await one.next();
      t.state.accepts = false; one.input(1, 'a'); one.input(2, 'b'); one.send({ kind: 'ping' });
      assert.deepStrictEqual(await one.next(), written(1, 0)); assert.strictEqual((await one.next()).kind, 'pong');
    } finally { await stopHarness(t.h); }
  });
});

describe('LoopbackPeerServer deferred attach screen', () => {
  it('joins the output stream only when its screen is delivered', async () => {
    const delivers: Array<(screen: string) => void> = [];
    const h = await startHarness({ onAttach: (_sessionId, deliver) => { delivers.push(deliver); } });
    try {
      const socket = await handshake(h.port);
      socket.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
      while (delivers.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));

      assert.strictEqual(h.loopback.hasAttachedPeers('sess-1'), false);
      h.loopback.sendOutput('sess-1', 'BEFORE-THE-SNAPSHOT');
      delivers[0]('SNAPSHOT');
      h.loopback.sendOutput('sess-1', 'after');

      const first = await waitForMessage(socket);
      assert.deepStrictEqual(first, { kind: 'screen', sessionId: 'sess-1', data: 'SNAPSHOT', seq: 0 });
      const second = await waitForMessage(socket);
      assert.deepStrictEqual(second, { kind: 'output', sessionId: 'sess-1', data: 'after', seq: 1 });
      socket.close();
    } finally {
      await stopHarness(h);
    }
  });

  it('a detach before the screen is ready cancels the attach', async () => {
    const delivers: Array<(screen: string) => void> = [];
    const h = await startHarness({ onAttach: (_sessionId, deliver) => { delivers.push(deliver); } });
    try {
      const socket = await handshake(h.port);
      socket.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
      while (delivers.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      socket.send(JSON.stringify({ kind: 'detach', sessionId: 'sess-1' } satisfies DirectMessage));
      socket.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-2' } satisfies DirectMessage));
      while (delivers.length === 1) await new Promise((resolve) => setTimeout(resolve, 5));

      delivers[0]('STALE');
      assert.strictEqual(h.loopback.hasAttachedPeers('sess-1'), false);
      delivers[1]('SECOND');
      const only = await waitForMessage(socket);
      assert.deepStrictEqual(only, { kind: 'screen', sessionId: 'sess-2', data: 'SECOND', seq: 0 });
      socket.close();
    } finally {
      await stopHarness(h);
    }
  });
});

describe('LoopbackPeerServer peer closed while its attach screen is pending', () => {
  it('a screen delivered after the socket closed attaches nothing', async () => {
    const delivers: Array<(screen: string) => void> = [];
    const h = await startHarness({ onAttach: (_sessionId, deliver) => { delivers.push(deliver); } });
    try {
      const socket = await handshake(h.port);
      socket.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
      await waitUntil(() => delivers.length === 1);
      const closed = waitForClose(socket);
      socket.close();
      await closed;
      await waitUntil(() => false === h.loopback.hasAttachedPeers('sess-1'));
      await new Promise((resolve) => setTimeout(resolve, 50));

      assert.doesNotThrow(() => delivers[0]('LATE'));
      assert.strictEqual(h.loopback.hasAttachedPeers('sess-1'), false);
    } finally {
      await stopHarness(h);
    }
  });
});

describe('LoopbackPeerServer attach ⇒ screen, seq (L3, R7)', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await stopHarness(h);
  });

  it('attach yields a screen frame (seq 0) before any output frame', async () => {
    h.attachScreens.set('sess-1', 'INITIAL-SCREEN');
    const socket = await handshake(h.port);

    socket.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    const screenMsg = await waitForMessage(socket);
    assert.strictEqual(screenMsg.kind, 'screen');
    if (screenMsg.kind === 'screen') {
      assert.strictEqual(screenMsg.data, 'INITIAL-SCREEN');
      assert.strictEqual(screenMsg.seq, 0);
    }

    h.loopback.sendOutput('sess-1', 'out-1');
    const out1 = await waitForMessage(socket);
    assert.strictEqual(out1.kind, 'output');
    if (out1.kind === 'output') assert.strictEqual(out1.seq, 1);

    h.loopback.sendOutput('sess-1', 'out-2');
    const out2 = await waitForMessage(socket);
    if (out2.kind === 'output') assert.strictEqual(out2.seq, 2);

    socket.close();
  });

  it('re-attach resets the seq stream back to 0 on the new screen', async () => {
    h.attachScreens.set('sess-1', 'SCREEN-A');
    const socket = await handshake(h.port);

    socket.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    await waitForMessage(socket); // screen seq 0
    h.loopback.sendOutput('sess-1', 'x');
    await waitForMessage(socket); // output seq 1

    h.attachScreens.set('sess-1', 'SCREEN-B');
    socket.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    const rescreen = await waitForMessage(socket);
    assert.strictEqual(rescreen.kind, 'screen');
    if (rescreen.kind === 'screen') {
      assert.strictEqual(rescreen.data, 'SCREEN-B');
      assert.strictEqual(rescreen.seq, 0);
    }
    socket.close();
  });
});

describe('LoopbackPeerServer chunking (R7 chunk limits)', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await stopHarness(h);
  });

  it('a screen over the chunk limit arrives as screen + output continuations reconstructing the data', async () => {
    const bigScreen = 'A'.repeat(CHUNK_SIZE) + 'B'.repeat(CHUNK_SIZE) + 'C'.repeat(100);
    h.attachScreens.set('sess-1', bigScreen);
    const socket = await handshake(h.port);

    socket.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));

    const frames: DirectMessage[] = [];
    for (let i = 0; i < 3; i++) frames.push(await waitForMessage(socket));

    assert.strictEqual(frames[0].kind, 'screen');
    assert.strictEqual(frames[1].kind, 'output');
    assert.strictEqual(frames[2].kind, 'output');

    const reconstructed = frames
      .map((f) => (f.kind === 'screen' || f.kind === 'output' ? f.data : ''))
      .join('');
    assert.strictEqual(reconstructed, bigScreen);
    assert.strictEqual(reconstructed.length, CHUNK_SIZE * 2 + 100);

    socket.close();
  });

  it('a >32,000-char output is split into multiple continuation output frames with monotonic seq', async () => {
    h.attachScreens.set('sess-1', 'SCREEN');
    const socket = await handshake(h.port);
    socket.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    await waitForMessage(socket); // screen seq 0

    const bigOutput = 'Z'.repeat(CHUNK_SIZE + 500);
    h.loopback.sendOutput('sess-1', bigOutput);

    const chunk1 = await waitForMessage(socket);
    const chunk2 = await waitForMessage(socket);
    assert.strictEqual(chunk1.kind, 'output');
    assert.strictEqual(chunk2.kind, 'output');
    if (chunk1.kind === 'output' && chunk2.kind === 'output') {
      assert.strictEqual(chunk1.seq, 1);
      assert.strictEqual(chunk2.seq, 2);
      assert.strictEqual(chunk1.data + chunk2.data, bigOutput);
    }
    socket.close();
  });
});

describe('LoopbackPeerServer frame handling edge cases', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await stopHarness(h);
  });

  it('ignores frames with an unauthorized unknown kind', async () => {
    const socket = await handshake(h.port);
    socket.send(JSON.stringify({ kind: 'bogus', sessionId: 'sess-1' }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepStrictEqual(h.onInputCalls, []);
    assert.deepStrictEqual(h.onResizeCalls, []);
    socket.close();
  });

  it('malformed JSON does not crash the server and does not affect a second concurrent socket', async () => {
    h.attachScreens.set('sess-1', 'SCREEN');
    const socketA = await handshake(h.port);
    const socketB = await handshake(h.port);

    socketA.send('{not valid json');
    // Give the server a beat; it must still be alive and serving socketB.
    await new Promise((resolve) => setTimeout(resolve, 200));

    socketB.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    const screenMsg = await waitForMessage(socketB);
    assert.strictEqual(screenMsg.kind, 'screen');

    socketA.close();
    socketB.close();
  });
});

describe('LoopbackPeerServer concurrent peers', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await stopHarness(h);
  });

  it('both attached sockets receive fanned-out output', async () => {
    h.attachScreens.set('sess-1', 'SCREEN');
    const socketA = await handshake(h.port);
    const socketB = await handshake(h.port);

    socketA.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    socketB.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    await waitForMessage(socketA); // screen
    await waitForMessage(socketB); // screen

    h.loopback.sendOutput('sess-1', 'fanned-out');
    const outA = await waitForMessage(socketA);
    const outB = await waitForMessage(socketB);
    assert.strictEqual(outA.kind, 'output');
    assert.strictEqual(outB.kind, 'output');
    if (outA.kind === 'output') assert.strictEqual(outA.data, 'fanned-out');
    if (outB.kind === 'output') assert.strictEqual(outB.data, 'fanned-out');

    socketA.close();
    socketB.close();
  });

  it('closing one socket does not affect the other, and hasAttachedPeers reflects remaining attach state', async () => {
    h.attachScreens.set('sess-1', 'SCREEN');
    const socketA = await handshake(h.port);
    const socketB = await handshake(h.port);

    socketA.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    socketB.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    await waitForMessage(socketA);
    await waitForMessage(socketB);
    assert.strictEqual(h.loopback.hasAttachedPeers('sess-1'), true);

    const closedA = waitForClose(socketA);
    socketA.close();
    await closedA;
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.strictEqual(h.loopback.hasAttachedPeers('sess-1'), true, 'socketB is still attached');

    h.loopback.sendOutput('sess-1', 'still-alive');
    const outB = await waitForMessage(socketB);
    assert.strictEqual(outB.kind, 'output');

    socketB.close();
  });

  it('hasAttachedPeers is false before any attach and closeAll tears down every socket', async () => {
    h.attachScreens.set('sess-1', 'SCREEN');
    assert.strictEqual(h.loopback.hasAttachedPeers('sess-1'), false);

    const socketA = await handshake(h.port);
    const socketB = await handshake(h.port);
    socketA.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    socketB.send(JSON.stringify({ kind: 'attach', sessionId: 'sess-1' } satisfies DirectMessage));
    await waitForMessage(socketA);
    await waitForMessage(socketB);

    const closedA = waitForClose(socketA);
    const closedB = waitForClose(socketB);
    h.loopback.closeAll();
  const secure = secureHarnesses.get(h.port); secureHarnesses.delete(h.port);
  if (secure) { await secure.security.close(); await rm(secure.directory, { recursive: true, force: true }); }
    await Promise.all([closedA, closedB]);

    assert.strictEqual(h.loopback.hasAttachedPeers('sess-1'), false);
  });
});

describe('LoopbackPeerServer host-header guard (L1 defense in depth)', () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await stopHarness(h);
  });

  it('rejects an upgrade with a non-loopback Host header with 421, even with well-formed public pair identifier + allowed Origin', async () => {
    // DNS-rebinding style request: TCP lands on 127.0.0.1 but the Host header
    // names a foreign authority. Must be refused (421 Misdirected Request)
    // before the Origin/nonce checks even run — correct credentials must not save it.
    const result = await connect(h.port, {
      nonce: NONCE,
      origin: ALLOWED_ORIGIN,
      host: 'evil.com:1234',
    });
    assert.ok(result.rejected, 'expected the upgrade to be rejected');
    assert.strictEqual(result.rejected!.statusCode, 421);
  });

  it('a loopback Host with a port (127.0.0.1:{port}) passes the host guard', async () => {
    // Sanity companion: the guard must strip the port, not string-compare it.
    const result = await connect(h.port, {
      nonce: NONCE,
      origin: ALLOWED_ORIGIN,
      host: `127.0.0.1:${h.port}`,
    });
    assert.ok(result.socket, 'expected the loopback-host connection to open');
    result.socket!.close();
  });
});

describe('LoopbackPeerServer missing Origin header (L1)', () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await stopHarness(h);
  });

  it('rejects an upgrade with no Origin header at all, even with the well-formed public pair identifier (403)', async () => {
    // Pinned contract behavior per addendum L1: the upgrade requires the nonce
    // AND "an Origin header that is either the configured api-url origin or a
    // localhost origin" — an ABSENT Origin satisfies neither clause, so it is
    // rejected (the implementation's origin check requires a non-empty string).
    // Consequence: non-browser clients (e.g. Node's `ws`, which sends no Origin
    // by default) must set an explicit localhost Origin to connect.
    const result = await connect(h.port, { nonce: NONCE });
    assert.ok(result.rejected, 'expected the upgrade without an Origin header to be rejected');
    assert.strictEqual(result.rejected!.statusCode, 403);
  });
});

describe('LoopbackPeerServer and a page that does not answer pings', () => {
  for (const says of ['input', 'ping'] as const) it(`stays connected while its ${says} arrives, and is let go once nothing comes`, async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const h = await startHarness({ onAttach: () => 'screen' });
    try {
      const socket = await handshake(h.port), closed = waitForClose(socket);
      socket.send(JSON.stringify({ kind: 'attach', sessionId: 's' }));
      assert.equal((await waitForMessage(socket)).kind, 'screen');
      for (let i = 1; i <= 6; i++) {
        t.mock.timers.tick(PING_INTERVAL_MS);
        assert.ok(h.loopback.hasAttachedPeers('s'), `gone after ${i} pings`);
        socket.send(JSON.stringify(says === 'input' ? { kind: says, sessionId: 's', data: 'x' } : { kind: says }));
        if (says === 'input') await waitUntil(() => h.onInputCalls.length === i);
        else assert.deepEqual(await waitForMessage(socket), { kind: 'pong' });
      }
      t.mock.timers.tick(2 * PING_INTERVAL_MS);
      assert.ok(h.loopback.hasAttachedPeers('s'));
      t.mock.timers.tick(PING_INTERVAL_MS);
      assert.ok(!h.loopback.hasAttachedPeers('s'));
      await closed;
    } finally { await stopHarness(h); }
  });
});

describe('LoopbackPeerServer joins small pieces of output', () => {
  const pieces = Array.from({ length: 200 }, (_, i) => `${i};`);
  /** Everything that has gone to the page: the answer to its own ping comes behind it. */
  async function soFar(socket: WebSocket) {
    const got: DirectMessage[] = []; socket.send(JSON.stringify({ kind: 'ping' }));
    for (;;) { const msg = await waitForMessage(socket); if (msg.kind === 'pong') return got; got.push(msg); }
  }
  async function printed(after: (h: Harness, socket: WebSocket) => void = () => {}) {
    const h = await startHarness({ onAttach: () => 'screen' });
    try {
      const socket = await handshake(h.port); socket.send(JSON.stringify({ kind: 'attach', sessionId: 's' })); await waitForMessage(socket);
      for (const piece of pieces) h.loopback.sendOutput('s', piece);
      after(h, socket);
      return await soFar(socket) as { kind: string; data: string; seq: number }[];
    } finally { await stopHarness(h); }
  }
  it('in order and complete before the answer to a ping of the page', async () => {
    const got = await printed();
    assert.equal(got.map(m => m.data).join(''), pieces.join('')); assert.ok(got.length < 100, String(got.length));
    assert.deepEqual(got.map(m => m.seq), got.map((_, i) => i + 1));
  });
  it('and none of what waited comes behind a new screen', async () => {
    const got = await printed(h => h.loopback.sendScreen('s', 'new'));
    assert.deepEqual([got.at(-1)!.kind, got.at(-1)!.data], ['screen', 'new']);
  });
  it('and none of it comes after the page has left the terminal', async () => {
    const got = await printed((_h, socket) => socket.send(JSON.stringify({ kind: 'detach', sessionId: 's' })));
    const text = got.map(m => m.data).join(''); assert.ok(pieces.join('').startsWith(text) && got.length < 100);
  });
  it('a letter goes before what waits in other terminals, and nothing goes after the page has left or the connection has ended', async t => {
    // Its clock stands still: a letter is taken for typed just now for a moment only.
    const h = await startHarness({ onAttach: () => 'screen', now: () => 0 });
    try {
      const socket = await handshake(h.port);
      for (const sessionId of ['s', 'other']) { socket.send(JSON.stringify({ kind: 'attach', sessionId })); await waitForMessage(socket); }
      socket.send(JSON.stringify({ kind: 'input', sessionId: 's', data: 'x' })); await waitUntil(() => h.onInputCalls.length === 1);
      // Nothing goes by itself: only what is pushed, or the ping of the page, sends something.
      const wait = t.mock.method(JoinedOutput.prototype as never as { later(): () => void }, 'later', () => () => {});
      const print = () => { for (const piece of pieces) h.loopback.sendOutput('other', piece); };
      print(); h.loopback.sendOutput('s', 'x'); const got = await soFar(socket) as { sessionId: string; data: string }[];
      assert.ok(got.findIndex(m => m.data === 'x') < got.findLastIndex(m => m.sessionId === 'other'));
      print(); socket.send(JSON.stringify({ kind: 'detach', sessionId: 'other' }));
      const text = (await soFar(socket) as { data: string }[]).map(m => m.data).join('');
      assert.ok(text.length < pieces.join('').length && pieces.join('').startsWith(text));
      assert.ok(wait.mock.callCount() > 0);
      const stop = t.mock.method(JoinedOutput.prototype, 'stop'); h.loopback.closeAll();
      assert.equal(stop.mock.callCount(), 1);
    } finally { await stopHarness(h); }
  });
});

describe('LoopbackPeerServer after a standstill of the computer', () => {
  it('holds input until the page has answered a question', async () => {
    let stops = 0; const h = await startHarness({ stops: () => stops });
    try {
      const socket = await handshake(h.port), queue = queueFor(socket), before = queue.pings, input = (data: string) => socket.send(JSON.stringify({ kind: 'input', sessionId: 's', data }));
      input('a'); await waitUntil(() => h.onInputCalls.length === 1); assert.equal(queue.pings, before);
      stops++; input('b'); await waitUntil(() => queue.pings === before + 1); assert.equal(h.onInputCalls.length, 1);
      for (let i = 0; i < queue.pings; i++) socket.send(JSON.stringify({ kind: 'pong' }));
      await waitUntil(() => h.onInputCalls.length === 2); assert.deepEqual(h.onInputCalls.map(([, data]) => data), ['a', 'b']);
      socket.terminate();
    } finally { await stopHarness(h); }
  });
});

describe('LoopbackPeerServer and a page that reads too slowly', () => {
  const PORTION = 'x'.repeat(32_000);
  /** Long enough for the next question. */
  const NEXT_MS = ASK_EVERY_MS + CARRIED_MS + 10;
  /** All time is the test's own here, so that the same always happens. */
  let h: Harness, now = 0, timers: { at: number; run: () => void }[] = [], catchUps: Array<[string, (screen: string) => void]>, socket: WebSocket;
  const clock = { now: () => now, later: (ms: number, run: () => void) => {
    const timer = { at: now + ms, run }; timers.push(timer);
    return () => { timers = timers.filter(other => other !== timer); };
  } };
  function pass(ms: number) {
    const end = now + ms;
    for (;;) { const next = timers.sort((a, b) => a.at - b.at)[0]; if (!next || next.at > end) break; timers.shift(); now = Math.max(now, next.at); next.run(); }
    now = end;
  }
  beforeEach(async () => {
    mock.timers.enable({ apis: ['setInterval'] }); // the regular ping: a slow machine would get more of them into a test
    now = 0; timers = []; catchUps = [];
    h = await startHarness({ ...clock, onAttach: () => 'screen', onCatchUp: (sessionId, deliver) => { catchUps.push([sessionId, deliver]); } });
    socket = await connect(); await today();
    await attach('s');
  });
  afterEach(async () => { socket.terminate(); await stopHarness(h); mock.timers.reset(); });
  async function connect() { const next = await handshake(h.port), said = await waitForMessage(next) as { kind: string; settles?: boolean }; assert.deepEqual([said.kind, said.settles], ['capabilities', true]); return next; }
  /** A page of today: from now on its pings are answered at once. */
  async function today(page = socket) { page.send(JSON.stringify({ kind: 'settle', id: 0 })); assert.deepEqual(await waitForMessage(page), { kind: 'settled', id: 0 }); }
  async function attach(sessionId: string) {
    socket.send(JSON.stringify({ kind: 'attach', sessionId }));
    assert.deepEqual(await waitForMessage(socket), { kind: 'screen', sessionId, data: 'screen', seq: 0 });
  }
  const pings = () => queueFor(socket).pings;
  let answered = 0;
  beforeEach(async () => { answered = 0; now = ASK_EVERY_MS; await answer(); });
  /** The page has read everything so far. */
  async function answer(count = pings() - answered) {
    // The last ping can still be on its way to the page: an input behind it is the only sure sign for the other direction.
    answered += count;
    for (let i = 0; i < count; i++) socket.send(JSON.stringify({ kind: 'pong' }));
    const before = h.onInputCalls.length;
    socket.send(JSON.stringify({ kind: 'input', sessionId: 'another', data: '.' }));
    await waitUntil(() => h.onInputCalls.length > before);
  }
  /** Prints `count` portions and takes them out of the queue. */
  async function print(count: number, sessionId = 's') {
    const seqs: number[] = [];
    for (let i = 0; i < count; i++) { pass(NEXT_MS); h.loopback.sendOutput(sessionId, PORTION); }
    for (let i = 0; i < count; i++) seqs.push((await waitForMessage(socket) as { seq: number }).seq);
    return seqs;
  }
  type Peer = { secure: { send(frame: DirectMessage): void }; joined: { flush(): void }; output: { empty: boolean; has(sessionId: string): boolean }; handleFrame(json: string, device: string): void };
  const open = () => (h.loopback as unknown as { peers: Set<Peer> }).peers;
  /** Small pieces do not wait for more now. */
  const flush = () => { for (const peer of open()) peer.joined.flush(); };
  /** All output that has been sent until now: the page's own ping comes back behind it. */
  async function soFar() {
    const got: string[] = []; flush();
    socket.send(JSON.stringify({ kind: 'ping' }));
    for (;;) { const msg = await waitForMessage(socket); if (msg.kind === 'pong') return got; got.push((msg as { data: string }).data); }
  }
  /** Everything that still comes when the page goes on answering. */
  async function rest() {
    const got: string[] = [];
    for (;;) { pass(NEXT_MS); got.push(...await soFar()); if (pings() === answered) return got; await answer(); }
  }
  /** The page answers so slowly that its line turns out to have about 20 KB/s. */
  async function slowLine(sessionId = 's') {
    await print(2, sessionId); await waitUntil(() => pings() - answered === 2);
    pass(2_200); await answer(1); pass(2_200); await answer(1);
  }
  /** Lets the page fall behind until the computer stops sending to it. Two questions are open then. */
  async function fallBehind(sessionId = 's') {
    await slowLine(sessionId);
    await print(1, sessionId); pass(1_100); // this portion alone fills such a line for two seconds
    for (let i = 0; i < 3; i++) h.loopback.sendOutput(sessionId, 'waits' + PORTION);
    pass(150); assert.equal(h.loopback.skippingPeers(), 1);
    await waitUntil(() => pings() - answered === 2);
  }

  it('never skips anything for a page that reads in time, however much is printed', async () => {
    for (let round = 0; round < 20; round++) { await print(1); pass(900); await answer(); }
    assert.equal(h.loopback.skippingPeers(), 0);
    assert.equal(catchUps.length, 0);
  });

  it('skips output, and catches up once when the page has read all that is on its way', async () => {
    await fallBehind();
    h.loopback.sendOutput('s', 'never seen'); h.loopback.sendOutput('s', 'nor this');
    await attach('u'); // arrives behind all pings so far
    assert.ok(pings() - answered >= 3); // behind the portion, when the skipping began, and before this screen
    await answer(1);
    assert.equal(catchUps.length, 0); // more is still on its way
    await waitUntil(() => pings() - answered >= 3); // the last one behind the screen of `u`
    await soFar(); await answer();
    assert.deepEqual(catchUps.map(([id]) => id), ['s']);
    h.loopback.sendOutput('s', 'part of the screen of now');
    catchUps[0]![1]('now');
    h.loopback.sendOutput('s', 'after it');
    const screen = await waitForMessage(socket) as { kind: string; data: string; seq: number };
    pass(NEXT_MS); await waitUntil(() => pings() > answered); await answer();
    const next = await waitForMessage(socket) as { data: string; seq: number };
    assert.deepEqual([screen.kind, screen.data, next.data], ['output', 'now', 'after it']);
    assert.equal(next.seq, screen.seq + 1);
    assert.equal(h.loopback.skippingPeers(), 0);
  });

  for (const page of ['older page: ping', 'page of today: settle']) for (const skipped of [false, true]) it(`the answer tells a page that it has everything only behind all that was printed before, also what ${skipped ? 'was skipped' : 'waits here'} (${page})`, async () => {
    const older = page.startsWith('older'), question = older ? { kind: 'ping' } : { kind: 'settle', id: 7 }, reply = older ? 'pong' : 'settled';
    if (older) { socket.terminate(); socket = await connect(); answered = 0; socket.send(JSON.stringify({ kind: 'attach', sessionId: 's' })); await waitForMessage(socket); await answer(); }
    /** Asks, and lets the page read and answer until the reply is there. */
    const ask = async () => {
      const got: string[] = []; let done = false, failed: unknown;
      socket.send(JSON.stringify(question));
      const reading = (async () => { while (!done) { const m = await waitForMessage(socket) as { kind: string; data?: string }; got.push(m.data?.split(';')[0] ?? m.kind); done = m.kind === reply; } })().catch(error => { failed = error; });
      while (!done && !failed) {
        await new Promise(resolve => { setImmediate(resolve); });
        // Time passes only for the next question, never while an answer is on its way.
        if (pings() > answered || timers.some(timer => timer.at <= now + NEXT_MS)) { pass(NEXT_MS); await answer(); }
        for (const [, deliver] of catchUps.splice(0)) deliver('newest screen');
      }
      await reading; assert.ifError(failed);
      return got;
    };
    if (skipped) { // the page gets a new screen instead, and the answer comes behind that one
      await fallBehind();
      assert.deepEqual((await ask()).slice(-2), ['newest screen', reply]);
    } else {
      for (let i = 0; i < 6; i++) h.loopback.sendOutput('s', `${i};${PORTION}`.slice(0, PORTION.length));
      assert.deepEqual(await ask(), ['0', '1', '2', '3', '4', '5', reply]);
    }
    assert.deepEqual(await ask(), [reply]);
  });

  /** The kinds that came, without output. */
  function kindsFrom(page: WebSocket) { const kinds: string[] = []; void (async () => { for (;;) { const { kind } = await waitForMessage(page); if (kind !== 'output') kinds.push(kind); } })().catch(() => {}); return kinds; }
  /** Everything the page has sent has arrived, and everything the computer has sent for it as well. */
  async function both() { await answer(0); await new Promise(resolve => { setImmediate(resolve); }); }

  it('an older page gets an answer after some time in any case, one for each ping and in their order, so that it does not take the computer for gone', async () => {
    socket.terminate(); await waitUntil(() => !open().size); socket = await connect(); answered = 0; await attach('s'); await answer();
    await fallBehind(); const kinds = kindsFrom(socket);
    socket.send(JSON.stringify({ kind: 'ping' })); await both(); pass(2_000);
    // From here on it is a page of today; what it asked before keeps its place.
    socket.send(JSON.stringify({ kind: 'settle', id: 1 })); socket.send(JSON.stringify({ kind: 'ping' })); await both();
    pass(1_900); await both(); assert.deepEqual(kinds, []);
    pass(200); await waitUntil(() => kinds.length === 1); await both(); assert.deepEqual(kinds, ['pong']);
    pass(2_000); await waitUntil(() => kinds.length === 2); assert.deepEqual(kinds, ['pong', 'pong']);
    socket.send(JSON.stringify({ kind: 'ping' })); await waitUntil(() => kinds.length === 3);
  });

  it('a question does not wait for a terminal that was left meanwhile, also when it was opened again', async () => {
    await attach('u'); await answer(); await fallBehind(); h.loopback.sendOutput('u', 'missed'); const kinds = kindsFrom(socket);
    socket.send(JSON.stringify({ kind: 'settle', id: 9 })); await both();
    socket.send(JSON.stringify({ kind: 'detach', sessionId: 's' })); socket.send(JSON.stringify({ kind: 'attach', sessionId: 's' })); await waitUntil(() => kinds.length === 1);
    assert.deepEqual(kinds, ['screen']); // `u` is still missing
    socket.send(JSON.stringify({ kind: 'detach', sessionId: 'u' })); await waitUntil(() => kinds.length === 2);
    assert.deepEqual(kinds, ['screen', 'settled']);
    assert.equal(([...open()][0] as unknown as { printed: Map<string, number> }).printed.size, 0);
  });

  it('small output that waits for more goes before the answer, and is not forgotten when its program ends', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `<${i}>`), print = () => { for (const line of lines) h.loopback.sendOutput('s', line); };
    print(); socket.send(JSON.stringify({ kind: 'settle', id: 3 })); let text = '';
    for (let m = await waitForMessage(socket) as { kind: string; data?: string }; m.kind !== 'settled'; m = await waitForMessage(socket) as { kind: string; data?: string }) text += m.data;
    assert.equal(text, lines.join(''));
    print(); assert.equal(typeof h.loopback.sessionEnding('s'), 'function');
  });

  it('leaves no timer behind when the connection ends', async () => {
    await fallBehind(); // first: two pages would share the questions
    const old = await connect(); old.send(JSON.stringify({ kind: 'attach', sessionId: 's' })); await waitForMessage(old); // an older page, whose ping waits
    for (let i = 0; i < 3; i++) h.loopback.sendOutput('s', PORTION); pass(4_000);
    old.send(JSON.stringify({ kind: 'ping' })); await waitUntil(() => [...open()].some(peer => (peer as unknown as { unanswered: unknown[] }).unanswered.length > 0));
    (([...open()][0]) as unknown as { waitForRoom(): void }).waitForRoom();
    assert.ok(timers.length > 0); h.loopback.closeAll(); assert.deepEqual(timers, []); old.terminate();
  });

  it('a page cannot leave any number of questions here: the oldest are dropped', async () => {
    await fallBehind(); for (let id = 1; id <= 60; id++) socket.send(JSON.stringify({ kind: 'settle', id })); await answer(0);
    socket.send(JSON.stringify({ kind: 'detach', sessionId: 's' }));
    for (let id = 11; id <= 60; id++) assert.deepEqual(await waitForMessage(socket), { kind: 'settled', id });
  });

  it('a page of today hears at once that the computer is there, while its question waits as long as the screen takes', async () => {
    await fallBehind();
    socket.send(JSON.stringify({ kind: 'settle', id: 5 }));
    assert.deepEqual(await soFar(), []); pass(60_000); assert.deepEqual(await soFar(), []);
    await answer(); await waitUntil(() => catchUps.length === 1); catchUps[0]![1]('newest screen');
    assert.equal((await waitForMessage(socket) as { data?: string }).data, 'newest screen');
    assert.deepEqual(await waitForMessage(socket), { kind: 'settled', id: 5 });
  });

  /** Prints for two minutes to a page that answers after 40 ms. Nothing is encrypted here, and the time is the test's own. */
  async function twoMinutes(page: 'today' | 'older', print: (ms: number, out: (sessionId: string, data: string) => void) => void, answers = 40) {
    if (page === 'older') { socket.terminate(); await waitUntil(() => !open().size); socket = await connect(); answered = 0; await attach('s'); }
    await attach('quiet'); await attach('t'); pass(1_000); await rest();
    type Got = { at: number; kind: string; sessionId?: string; data?: string; ask?: true };
    const got: Got[] = [], peer = [...open()][0]!;
    peer.secure.send = frame => {
      got.push({ at: now, ...frame } as Got);
      if (frame.kind === 'ping' || 'ask' in frame) clock.later(answers, () => peer.handleFrame('{"kind":"pong"}', 'device'));
    };
    const start = now, screens = () => { for (const [sessionId, deliver] of catchUps.splice(0)) deliver(`screen of ${sessionId}`); };
    for (let ms = 0; ms < 120_000; ms += 10) { print(ms, (id, data) => h.loopback.sendOutput(id, data)); pass(10); screens(); }
    const last = got.length; for (let i = 0; i < 300; i++) { pass(10); screens(); }
    return { got: got.slice(0, last), after: got.slice(last), start };
  }
  const MUCH = 'm'.repeat(20_000); // each 10 ms: 2 MB a second

  for (const page of ['today', 'older'] as const) it(`two programs that print 2 MB a second each do not send more than a page can take, and the terminal beside them goes on (page: ${page})`, async () => {
    const { got, after, start } = await twoMinutes(page, (ms, out) => { out('s', MUCH); out('t', MUCH); if (ms % 130 === 0) out('quiet', `<${ms}>`); });
    assert.ok(got.length < 4_700, String(got.length)); assert.ok(got.length > 3_000, String(got.length));
    const quiet = got.filter(m => m.sessionId === 'quiet').flatMap(m => [...m.data!.matchAll(/<(\d+)>/g)].map(([, ms]) => ({ late: m.at - start - +ms!, ms: +ms! })));
    assert.ok(got.every(m => m.data !== 'screen of quiet'));
    assert.deepEqual(quiet.map(({ ms }) => ms), Array.from({ length: quiet.length }, (_, i) => i * 130)); assert.ok(quiet.length > 915);
    assert.ok(Math.max(...quiet.map(({ late }) => late)) <= 400, String(Math.max(...quiet.map(({ late }) => late))));
    // Both show how it is now, again and again, and at the end.
    for (const id of ['s', 't']) {
      const seen = got.filter(m => m.sessionId === id && m.data === `screen of ${id}`).map(m => m.at);
      assert.ok(seen.length > 10); seen.forEach((at, i) => assert.ok(!i || (at - seen[i - 1]! < 5_000 && at - seen[i - 1]! >= 490), `${at - seen[i - 1]!}`));
      assert.ok(after.some(m => m.sessionId === id) || got.at(-1)!.at - got.findLast(m => m.sessionId === id)!.at < 100);
    }
  });

  for (const page of ['today', 'older'] as const) it(`a program with large, uneven pieces does not make the terminal beside it skip (page: ${page})`, async () => {
    const piece = (ms: number) => 'f'.repeat(8_000 + (ms * 7_919) % 23_900); // 8,000 to 31,900 characters, 2 MB a second
    const { got, start } = await twoMinutes(page, (ms, out) => { out('s', piece(ms)); out('t', piece(ms + 5)); if (ms % 120 === 0) out('quiet', `<${ms}>`); }, 200);
    const quiet = got.filter(m => m.sessionId === 'quiet').flatMap(m => [...m.data!.matchAll(/<(\d+)>/g)].map(([, ms]) => ({ late: m.at - start - +ms!, ms: +ms! })));
    assert.ok(got.every(m => m.data !== 'screen of quiet'));
    assert.deepEqual(quiet.map(({ ms }) => ms), Array.from({ length: quiet.length }, (_, i) => i * 120)); assert.ok(quiet.length > 990);
    assert.ok(Math.max(...quiet.map(({ late }) => late)) <= 600, String(Math.max(...quiet.map(({ late }) => late)))); assert.ok(got.length < 4_700, String(got.length));
  });

  it('on a good but long way the page is not skipped for one program that prints much, once the speed is known', async () => {
    const { got, start } = await twoMinutes('today', (ms, out) => { out('s', 'f'.repeat(8_000 + (ms * 7_919) % 23_900)); if (ms % 120 === 0) out('quiet', `<${ms}>`); }, 800);
    const later = got.filter(m => m.sessionId === 'quiet' && m.at - start > 6_000);
    assert.equal(later.filter(m => m.data === 'screen of quiet').length, 0);
    const quiet = later.flatMap(m => [...m.data!.matchAll(/<(\d+)>/g)].map(([, ms]) => ({ late: m.at - start - +ms!, ms: +ms! })));
    assert.deepEqual(quiet.map(({ ms }) => ms), Array.from({ length: quiet.length }, (_, i) => quiet[0]!.ms + i * 120)); assert.ok(quiet.length > 930, String(quiet.length));
    assert.ok(Math.max(...quiet.map(({ late }) => late)) <= 1_200, String(Math.max(...quiet.map(({ late }) => late))));
  });

  it('an older page is asked by messages of their own, so its output comes in fewer ones', async () => {
    const { got } = await twoMinutes('older', (_ms, out) => { out('s', 'l'.repeat(4_000)); });
    assert.ok(got.length < 4_600, String(got.length)); assert.ok(got.filter(m => m.kind === 'ping').length > 1_000); assert.ok(got.every(m => !m.ask));
  });

  it('a page that asks all the time while many terminals print a little gets no more messages for it', async () => {
    const peer = () => [...open()][0]!, ids = Array.from({ length: 14 }, (_, i) => `n${i}`); for (const id of ids) await attach(id);
    const { got } = await twoMinutes('today', (ms, out) => { for (const id of ids) out(id, '.'); if (ms % 200 === 0) peer().handleFrame('{"kind":"ping"}', 'device'); });
    assert.equal(got.filter(m => m.kind === 'pong').length, 600); assert.ok(got.filter(m => m.kind === 'output').length < 3_700 && got.filter(m => m.kind === 'output').length > 2_500, String(got.filter(m => m.kind === 'output').length));
  });

  it('a page of today is asked inside the output; nothing is skipped and nothing stays behind', async () => {
    const line = 'l'.repeat(8_000); let end = 0;
    const { got, after } = await twoMinutes('today', (ms, out) => { if (ms < 60_000) { out('s', line); end = ms; } });
    const pings = got.filter(m => m.kind === 'ping').length, asks = got.filter(m => m.ask).length;
    assert.ok(asks > 500, String(asks)); assert.ok(pings < 40, String(pings));
    assert.ok(end > 0 && h.loopback.skippingPeers() === 0 && !after.some(m => m.kind === 'output'));
    assert.equal(got.map(m => m.data ?? '').join('').length, 6_000 * line.length); // nothing skipped
    const peer = [...open()][0]!; assert.equal(peer.output.empty, true);
  });

  it('a burst does not fill the line: what is too much waits here, and follows in order when the page has read', async () => {
    for (let i = 0; i < 20; i++) h.loopback.sendOutput('s', `${i};${PORTION}`.slice(0, PORTION.length));
    const got = (await soFar()).map(data => data.split(';')[0]!);
    assert.equal(got.length, 2); // 64 KB on the line, while nothing is known about it
    while (got.length < 20) { pass(NEXT_MS); await soFar(); await answer(); const more = await soFar(); assert.ok(more.length > 0); got.push(...more.map(data => data.split(';')[0]!)); }
    assert.deepEqual(got, Array.from({ length: 20 }, (_, i) => String(i)));
    assert.equal(h.loopback.skippingPeers(), 0); assert.equal(catchUps.length, 0);
  });

  it('joined output is cut into messages again, counts one for each, and carries the number that is right when it is sent', async () => {
    socket.terminate(); await stopHarness(h);
    const written: string[] = [], writers = new InputWriters({ write: (_id, data) => { written.push(data); return true; }, startOf: () => 1, now: () => now });
    now = 0; timers = []; h = await startHarness({ ...clock, writers, onAttach: () => 'screen', onCatchUp: () => {} });
    socket = await connect(); answered = 0; await today();
    type Got = { kind: string; n?: number; seq: number; data: string };
    const all = async () => { const got: Got[] = []; flush(); socket.send(JSON.stringify({ kind: 'ping' })); for (;;) { const m = await waitForMessage(socket) as never as Got; if (m.kind === 'pong') return got; if (m.kind !== 'capabilities') got.push(m); } };
    const pong = async (count = pings() - answered) => { answered += count; for (let i = 0; i < count; i++) socket.send(JSON.stringify({ kind: 'pong' })); return all(); };
    const attachWith = async (writer: string) => { socket.send(JSON.stringify({ kind: 'attach', sessionId: 's', writer, a: 1, sent: 0 })); return all(); };
    const input = { kind: 'input', sessionId: 's', writer: 'writer-of-the-page-1' };
    assert.deepEqual((await attachWith(input.writer)).map(m => m.kind), ['written', 'screen']); now = ASK_EVERY_MS; await pong();
    // The line turns out to be slow.
    for (let i = 0; i < 2; i++) h.loopback.sendOutput('s', PORTION);
    await all(); pass(2_200); await pong(1); pass(2_200); await pong(1);
    for (const n of [1, 2]) socket.send(JSON.stringify({ ...input, data: 'l', n }));
    await waitUntil(() => written.length === 2); pass(1_000);
    for (const text of ['first', 'second', 'third']) h.loopback.sendOutput('s', text);
    assert.deepEqual((await all()).map(m => [m.data, m.n]), [['first', 2]]);
    // The next letter: what the program prints now is not held back, and confirms it.
    socket.send(JSON.stringify({ ...input, data: 'l', n: 3 })); await waitUntil(() => written.length === 3);
    h.loopback.sendOutput('s', 'echo');
    assert.deepEqual((await all()).map(m => [m.data, m.n]), [['secondthirdecho', 3]]);
    await pong();
    // Opened again with a new writer while output waits: the old number means nothing to it.
    h.loopback.sendOutput('s', 'waits'); await attachWith('writer-of-the-page-2'); await pong();
    const texts = Array.from({ length: 5 }, (_, i) => `${i}${'y'.repeat(9_000)}`), got: Got[] = [];
    for (const text of texts) h.loopback.sendOutput('s', text);
    h.loopback.sendOutput('s', 'z'.repeat(33_000));
    for (let round = 0; round < 12; round++) { got.push(...await all()); pass(500); got.push(...await pong()); }
    assert.equal(got.map(m => m.data).join(''), texts.join('') + 'z'.repeat(33_000));
    assert.ok(got.every(m => !m.n)); assert.ok(got.every(m => m.data.length <= 32_000)); assert.ok(got.length > 2);
    assert.deepEqual(got.map(m => m.seq), got.map((_, i) => i + 1));
  });

  it('all pages together are asked no more often than one', async () => {
    const pages = [socket];
    for (let i = 0; i < 2; i++) {
      const page = await connect(); await today(page); pages.push(page);
      page.send(JSON.stringify({ kind: 'attach', sessionId: 's' })); await waitForMessage(page);
    }
    const count = () => pages.reduce((sum, page) => sum + queueFor(page).pings, 0);
    const answers = async () => { flush(); for (const page of pages) { page.send(JSON.stringify({ kind: 'ping' })); while ((await waitForMessage(page)).kind !== 'pong'); } };
    const answeredBy = pages.map(() => 0);
    const before = count();
    for (let ms = 0; ms < 1200; ms += 20) {
      h.loopback.sendOutput('s', PORTION); pass(20); await answers();
      const done = h.onInputCalls.length;
      pages.forEach((page, i) => { for (const all = queueFor(page).pings; answeredBy[i]! < all; answeredBy[i]!++) page.send(JSON.stringify({ kind: 'pong' })); page.send(JSON.stringify({ kind: 'input', sessionId: 'another', data: '.' })); });
      await waitUntil(() => h.onInputCalls.length === done + pages.length);
    }
    assert.ok(count() - before > 10 && count() - before <= 1.2 * 25 + 2 * pages.length, String(count() - before));
    for (const page of pages.slice(1)) page.terminate();
  });

  it('what waits here is dropped for the screen of now when the page is late, also when the program prints nothing more', async () => {
    await slowLine();
    for (let i = 0; i < 20; i++) h.loopback.sendOutput('s', PORTION);
    await soFar(); assert.equal(h.loopback.skippingPeers(), 0);
    pass(2_200); // nothing happens but that the time goes by
    pass(150); assert.equal(h.loopback.skippingPeers(), 1);
    await soFar(); await answer();
    assert.deepEqual(catchUps.map(([id]) => id), ['s']);
    catchUps[0]![1]('now');
    assert.equal((await waitForMessage(socket) as { data: string }).data, 'now');
  });

  it('no more than a limit waits here: then the terminal shows its screen of now, and the others miss nothing', async () => {
    await attach('u');
    for (let bytes = 0; bytes <= WAITING_BYTES; bytes += PORTION.length) h.loopback.sendOutput('s', PORTION);
    h.loopback.sendOutput('u', 'beside it'); assert.equal(catchUps.length, 0);
    assert.equal([...open()][0]!.output.has('s'), false); // makes room for the others at once
    pass(NEXT_MS); await soFar(); pass(1_000);
    assert.deepEqual(catchUps.map(([id]) => id), ['s']); catchUps[0]![1]('now');
    const more = await rest(); assert.deepEqual(more.filter(data => data !== PORTION).sort(), ['beside it', 'now']);
    assert.ok(more.length <= 2, String(more.length)); // what waited for the terminal is gone: the screen has it
  });

  it('a page that missed the end of a program gets its last screen, although the computer has let go of it', async () => {
    await fallBehind();
    h.loopback.sendOutput('s', 'fatal: disk full');
    const deliver = h.loopback.sessionEnding('s');
    await waitUntil(() => pings() - answered === 2); await answer();
    catchUps[0]![1](''); // the computer has nothing any more
    h.loopback.sendOutput('s', 'held back while the catch-up was made');
    assert.deepEqual(await soFar(), []);
    deliver!('last screen');
    assert.deepEqual(await soFar(), ['last screen']);
    h.loopback.sendOutput('s', 'started again');
    assert.deepEqual(await rest(), ['started again']);
  });

  it('the last screen waits until the page has read what is on its way', async () => {
    await fallBehind();
    h.loopback.sendOutput('s', 'fatal: disk full');
    h.loopback.sessionEnding('s')!('last screen');
    await waitUntil(() => pings() - answered === 2); await answer();
    catchUps[0]![1]('');
    assert.deepEqual(await soFar(), ['last screen']);
  });

  it('a program that ends while its catch-up is made is seen to its end, and seen again when it starts again', async () => {
    await fallBehind();
    h.loopback.sendOutput('s', 'lost');
    await waitUntil(() => pings() - answered === 2); await answer();
    const deliver = h.loopback.sessionEnding('s')!;
    catchUps[0]![1]('');
    h.loopback.sendOutput('s', 'held back while the catch-up was made');
    deliver('last screen');
    h.loopback.sendOutput('s', 'started again');
    assert.deepEqual(await rest(), ['last screen', 'started again']);
  });

  it('a program that was started again is shown as it is now, not as it ended', async () => {
    await slowLine();
    for (let i = 0; i < 3; i++) h.loopback.sendOutput('s', PORTION);
    h.loopback.sessionEnding('s')!('old last screen');
    await soFar(); pass(1_100);
    h.loopback.sendOutput('s', 'started again' + PORTION);
    pass(150); assert.equal(h.loopback.skippingPeers(), 1);
    await soFar(); await answer();
    catchUps[0]![1]('now');
    assert.deepEqual(await soFar(), ['now']);
  });

  it('the last screen of a program is forgotten when the page has got everything', async () => {
    await slowLine();
    for (let i = 0; i < 3; i++) h.loopback.sendOutput('s', PORTION);
    h.loopback.sessionEnding('s')!('old last screen');
    await soFar(); await rest();
    pass(60_000); h.loopback.sendOutput('s', 'started again' + PORTION); pass(1_100);
    for (let i = 0; i < 15; i++) h.loopback.sendOutput('s', 'waits' + PORTION);
    pass(150); assert.equal(h.loopback.skippingPeers(), 1);
    await soFar(); await answer(); catchUps[0]![1]('');
    assert.deepEqual((await soFar()).filter(Boolean), []);
  });

  it('whatever is printed and however late the page answers, it shows the screen of the computer at the end', { timeout: 120_000 }, async () => {
    let skips = 0;
    for (let seed = 1; seed <= 8; seed++) {
      let state = seed * 7919;
      const chance = (n: number) => { state = (state * 1103515245 + 12345) & 0x7fffffff; return (state >> 8) % n; };
      const open = () => new headless.Terminal({ cols: 40, rows: 10, scrollback: 200, allowProposedApi: true });
      const write = (terminal: InstanceType<typeof headless.Terminal>, data: string) => new Promise<void>(resolve => terminal.write(data, resolve));
      const sessions = [`s${seed}`, `u${seed}`], waiting = new Map<string, (screen: string) => void>();
      const computer = new Map(sessions.map(id => { const terminal = open(), serializer = new serialize.SerializeAddon(); terminal.loadAddon(serializer); return [id, { terminal, serializer }]; }));
      const page = new Map(sessions.map(id => [id, open()]));
      const take = async () => {
        socket.send(JSON.stringify({ kind: 'ping' }));
        for (;;) { const msg = await waitForMessage(socket); if (msg.kind === 'pong') return; if (msg.kind === 'output') await write(page.get(msg.sessionId)!, msg.data); }
      };
      // As the terminals of a computer do it: at the next cut that is not inside a sequence.
      const catchUp = () => { for (const [id, deliver] of [...waiting]) { const { terminal, serializer } = computer.get(id)!; if (betweenSequences(terminal)) { waiting.delete(id); deliver(catchUpScreen(terminal, serializer)); } } };
      const next = async (count?: number) => { const before = catchUps.length; await answer(count); for (const [id, deliver] of catchUps.slice(before)) { waiting.set(id, deliver); skips++; } catchUp(); };
      for (const id of sessions) await attach(id);
      const piece = () => ['line\r\n'.repeat(1 + chance(30)), `\x1b[${1 + chance(10)};${1 + chance(40)}H`, `\x1b[${[0, 1, 7, 31, 44][chance(5)]}m`, '\x1b[K', '\x1b[2J\x1b[H', '\x1b[?1049h', '\x1b[?1049l', 'w'.repeat(1 + chance(50)),
        `\x1b[2;5r`, '\x1b[r', '\u4e2d\u6587', `\x1b7\x1b[${1 + chance(10)};1Hstatus\x1b8`, 'lots of it '.repeat(1500)][chance(13)]!;
      const rests = new Map<string, string>();
      for (let step = 0; step < 150; step++) {
        const id = sessions[chance(2)]!, all = (rests.get(id) ?? '') + piece(), cut = chance(4) ? all.length : chance(all.length); // a piece may end inside a sequence
        rests.set(id, all.slice(cut));
        await write(computer.get(id)!.terminal, all.slice(0, cut)); h.loopback.sendOutput(id, all.slice(0, cut)); catchUp();
        pass(chance(500));
        if (!chance(6)) { await take(); await next(Math.min(1 + chance(2), pings() - answered)); }
        if (h.loopback.skippingPeers() && !chance(3)) { await take(); await next(); }
      }
      for (const id of sessions) { const rest = rests.get(id)! + '\x1b[m'; await write(computer.get(id)!.terminal, rest); h.loopback.sendOutput(id, rest); catchUp(); }
      do { pass(NEXT_MS); await take(); await next(); pass(NEXT_MS); await take(); } while (pings() > answered || waiting.size);
      const seen = (terminal: InstanceType<typeof headless.Terminal>) => { const b = terminal.buffer.active; return { type: b.type, x: b.cursorX, y: b.cursorY, rows: Array.from({ length: 10 }, (_, y) => b.getLine(b.baseY + y)!.translateToString(true)) }; };
      for (const id of sessions) assert.deepEqual(seen(page.get(id)!), seen(computer.get(id)!.terminal), `seed ${seed}, ${id}`);
      for (const id of sessions) { socket.send(JSON.stringify({ kind: 'detach', sessionId: id })); page.get(id)!.dispose(); computer.get(id)!.terminal.dispose(); }
    }
    await sent(socket); assert.ok(skips > 5, String(skips));
  });

  it('nobody needs the last screen of a program when every page has everything', async () => {
    await print(1);
    assert.equal(h.loopback.sessionEnding('s'), undefined);
  });

  it('a catch-up on a page that skips again is followed by a question', async () => {
    await attach('t'); await waitUntil(() => pings() - answered === 1); await answer();
    await fallBehind(); await answer(); // the catch-up of `s` is being made
    await print(1, 't'); pass(1_100);
    for (let i = 0; i < 4; i++) h.loopback.sendOutput('t', 'waits' + PORTION); // the page has just answered faster than before
    pass(150); assert.equal(h.loopback.skippingPeers(), 1); await soFar();
    const before = pings();
    catchUps[0]![1]('now');
    assert.deepEqual(await soFar(), ['now']);
    assert.ok(pings() > before); // not only with the regular ping, up to 15 s later
  });

  it('a page that missed nothing gets no catch-up', async () => {
    await attach('t'); await waitUntil(() => pings() - answered === 1); await answer();
    await fallBehind('t'); await answer();
    assert.deepEqual(catchUps.map(([id]) => id), ['t']);
    h.loopback.sendOutput('s', 'goes on');
    assert.equal((await waitForMessage(socket) as { data: string }).data, 'goes on');
  });

  it('a busy computer that has not looked at the answers yet does not take the page for slow', async () => {
    await slowLine(); await print(1); await waitUntil(() => pings() - answered === 1);
    pass(5_000); // the computer did something else for that long
    for (let i = 0; i < 3; i++) h.loopback.sendOutput('s', 'waits' + PORTION);
    await answer();
    pass(150);
    assert.equal(h.loopback.skippingPeers(), 0);
  });

  it('a terminal closed or opened again meanwhile gets no old catch-up', async () => {
    await attach('t'); await waitUntil(() => pings() - answered === 1); await answer();
    await fallBehind();
    h.loopback.sendOutput('s', 'lost'); h.loopback.sendOutput('t', 'lost');
    socket.send(JSON.stringify({ kind: 'detach', sessionId: 't' }));
    await soFar(); await answer();
    assert.deepEqual(catchUps.map(([id]) => id), ['s']);
    await attach('s');
    catchUps[0]![1]('too late');
    h.loopback.sendOutput('s', 'fresh');
    assert.deepEqual(await rest(), ['fresh']);
  });
});

describe('LoopbackPeerServer and a fault of one terminal', () => {
  it('stays with that terminal: the connection and the other terminals go on', async t => {
    const said = t.mock.method(console, 'error', () => {});
    const gone = () => { throw new Error('gone secret'); };
    const h = await startHarness({ onAttach: id => id === 'bad' ? gone() : 'screen' });
    try {
      const server = h.loopback as unknown as { onInputCb: (id: string, data: string) => void; onResizeCb: (id: string, cols: number, rows: number) => void };
      const { onInputCb } = server;
      server.onInputCb = (id, data) => id === 'bad' ? gone() : onInputCb(id, data); server.onResizeCb = gone;
      const socket = await handshake(h.port), queue = queueFor(socket), say = (message: object) => socket.send(JSON.stringify(message));
      say({ kind: 'attach', sessionId: 'bad' }); say({ kind: 'resize', sessionId: 'bad', cols: 80, rows: 24 }); say({ kind: 'input', sessionId: 'bad', data: 'x' });
      say({ kind: 'attach', sessionId: 'good' }); say({ kind: 'input', sessionId: 'good', data: 'y' });
      await waitUntil(() => h.onInputCalls.length === 1);
      assert.deepEqual(h.onInputCalls, [['good', 'y']]); assert.equal(h.loopback.hasAttachedPeers('good'), true);
      assert.equal(socket.readyState, socket.OPEN); void queue;
      assert.equal(said.mock.callCount(), 1); assert.doesNotMatch(String(said.mock.calls[0]!.arguments), /secret/);
      socket.terminate();
    } finally { await stopHarness(h); }
  });
});
