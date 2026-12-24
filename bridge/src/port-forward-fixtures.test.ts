import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { connect, createServer, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { PortForwarder } from './port-forward.js';
import {
  PORT_FORWARD_CREDIT, PORT_FORWARD_DATA, PORT_FORWARD_MAX_FRAME, PORT_FORWARD_MAX_UNCREDITED_FRAMES, PORT_FORWARD_RESET, PORT_FORWARD_WINDOW,
  type PortForwardAdded, type PortForwardInfo, type PortForwardLimits, type PortForwardLink, type PortForwardLinks, type PortForwardOpen,
  type PortForwardReply, type PortForwardTimings,
} from './port-forward-protocol.js';

/** Two forwarders with real TCP sockets on both ends, joined by an in-memory link that tests can break, delay and inspect. */

export type End = 'a' | 'b';
const OTHER: Record<End, End> = { a: 'b', b: 'a' };
export const NAMES: Record<End, string> = { a: 'laptop', b: 'mac-studio.local' };
export const DAY = 86_400_000;
const RETRY_MS = 30_000;
/**
 * The rule for every wait: it gives up once nothing in the fixture has moved for QUIET_MS and also not during QUIET_TURNS event loop
 * turns after that. Time alone proves nothing: on a busy computer the whole process may stand still for longer than any limit.
 */
const QUIET_MS = 10_000, QUIET_TURNS = 2000;
/** More moves than any test needs: a loop that would never be quiet. */
const MAX_MOVES = 2_000_000;
let moves = 0, movedAt = 0;
/** Waits for another process in progress; the test is not stalled meanwhile. */
let outside = 0;
/** Named waits in progress: while there is one, it reports a stall and not the test around it. */
let named = 0;
/** What the running test's streams look like, for the message of a failed wait. */
let describe = () => '';
/** Something moved: a socket event, a frame, a request, an answer, a clock step, or the test itself began a wait. */
const moved = () => { moves++; movedAt = performance.now(); };

export class Stalled extends Error {}

export const turn = () => new Promise<void>(resolve => { setImmediate(resolve); });
export const turns = async (n: number) => { for (let i = 0; i < n; i++) await turn(); };

/** Settles like the promise, or fails with the name and state of the wait once the fixture stands still. */
async function within<T>(promise: Promise<T>, what: string | (() => string), whole = false): Promise<T> {
  let over = false, timer: NodeJS.Timeout | undefined;
  moved();
  if (!whole) named++;
  const watch = async (): Promise<never> => {
    const fail = (why: string): never => { throw new Stalled(`Never happened: ${typeof what === 'string' ? what : what()}; ${why}; ${describe()}`); };
    while (!over) {
      if (moves > MAX_MOVES) fail(`still busy after ${moves} moves`);
      const seen = moves, left = movedAt + QUIET_MS - performance.now();
      if (left > 0 || outside || (whole && named)) {
        await new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(left, 100)); });
        continue;
      }
      let taken = 0;
      while (!over && moves === seen && taken < QUIET_TURNS) { await turn(); taken++; }
      // One round through the thread pool, which may be starved on its own while a file is written.
      if (!over && moves === seen) { await stat(tmpdir()); await turns(2); }
      if (!over && moves === seen) fail(`nothing moved for ${Math.round(performance.now() - movedAt)} ms and ${taken} turns`);
    }
    return new Promise<never>(() => {});
  };
  try { return await Promise.race([promise, watch()]); } finally { over = true; clearTimeout(timer); if (!whole) named--; }
}
/** Re-checks on every loop turn. */
export async function waitFor(condition: () => boolean, what: string | (() => string)): Promise<void> {
  let over = false;
  const check = async () => { while (!over && !condition()) await turn(); };
  try { await within(check(), what); } finally { over = true; }
}

export const frame = (id: string, kind: number, payload: Buffer = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from(id.replaceAll('-', ''), 'hex'), Buffer.from([kind]), payload]);
export const credit = (n: number) => { const p = Buffer.alloc(4); p.writeUInt32BE(n); return p; };
export const newId = () => randomUUID();

export class Clock {
  now = 0;
  readonly tasks = new Map<number, { at: number; ms: number; cb: () => void }>();
  private next = 0;
  /** Runs inside the call that cancels a timer: the only sign that a port check has ended. */
  onCancel?: (ms: number) => void;
  setTimer = (cb: () => void, ms: number) => {
    const id = ++this.next;
    moved();
    this.tasks.set(id, { at: this.now + ms, ms, cb });
    // A zero delay means the next loop turn, as with a real timer; it never waits for advance().
    if (ms === 0) setImmediate(() => { if (this.tasks.delete(id)) { moved(); cb(); } });
    return () => { if (this.tasks.delete(id)) { moved(); this.onCancel?.(ms); } };
  };
  has(ms: number): boolean { return [...this.tasks.values()].some(task => task.ms === ms); }
  advance(ms: number): void {
    const target = this.now + ms;
    moved();
    for (;;) {
      const item = [...this.tasks].filter(([, v]) => v.at <= target).sort((x, y) => x[1].at - y[1].at)[0];
      if (!item) break;
      this.now = item[1].at; this.tasks.delete(item[0]); item[1].cb();
    }
    this.now = target;
  }
}

export class Gate<T = void> {
  open!: (value: T) => void;
  readonly passed = new Promise<T>(resolve => { this.open = resolve; });
}

export interface WireRequest { from: End; channel: string; body: PortForwardOpen; signal: AbortSignal; seq: number }
export interface WireSend { from: End; channel: string; id: string; kind: number; size: number; payload: Buffer; signal: AbortSignal; seq: number; settled: boolean }
interface Peer {
  handle(source: string, channel: string, body: unknown): Promise<{ status: number }>;
  receive(source: string, channel: string, frame: Buffer): boolean;
  linkClosed(endpoint: string, channel: string): void;
}
const uuidOf = (hex: string) => hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('aborted'));
    if (signal.aborted) { promise.catch(() => {}); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class Network {
  readonly nodes = new Map<End, Peer>();
  readonly names = new Map<string, string | null | undefined>([['bridge-a', NAMES.a], ['bridge-b', NAMES.b]]);
  /** Open links, the preferred one last. */
  readonly open: string[] = ['link-1'];
  readonly connects: { from: End; bridge: string; kind: string }[] = [];
  readonly requests: WireRequest[] = [];
  readonly sent: WireSend[] = [];
  /** Broken rules that hold for every stream in every test; checked at the end of each. */
  readonly violations: string[] = [];
  readonly holds: Record<End, number> = { a: 0, b: 0 };
  readonly holdChannels: string[] = [];
  /** isOpen() calls. */
  readonly asked: Record<End, number> = { a: 0, b: 0 };
  /** Loop sequence of the moment handle() resolved with 200, by stream. */
  readonly answered = new Map<string, number>();
  private readonly accepted = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly channelOf = new Map<string, string>();
  private readonly uncredited = new Map<string, { bytes: number; frames: number[] }>();
  private seq = 0;
  pending = 0;
  keepPayloads = true;
  /** What this end's own links adapter fails at. `null` is a connect() that resolves to nothing. */
  readonly broken: Record<End, Set<'connect' | 'null' | 'isOpen' | 'hold' | 'bridgeName'>> = { a: new Set(), b: new Set() };
  connectHook?: (from: End, bridge: string, kind: string) => Promise<PortForwardLink | { error: string } | undefined> | undefined;
  /** Holds a request back before it is sent; an abort then gives it up. */
  turnHook?: (from: End, open: PortForwardOpen) => Promise<void> | undefined;
  /** Answers in place of the other end. */
  requestHook?: (request: WireRequest) => Promise<{ status: number }> | undefined;
  /** Holds back or replaces the other end's answer. */
  answerHook?: (request: WireRequest, answer: { status: number }) => Promise<{ status: number }> | undefined;
  /** Delays or fails a send before it is delivered. */
  sendHook?: (send: WireSend) => Promise<void> | undefined;
  /** True: the link takes the frame, but it is never delivered. */
  dropHook?: (send: WireSend) => boolean;
  onDeliver?: (send: WireSend) => void;

  link(to: End, channel: string): PortForwardLink {
    return { bridgeId: `bridge-${to}`, endpointId: to, channel, network: 'lan' };
  }
  openLink(channel: string): void { this.open.push(channel); }
  /** Loses a link; with `notify` false both ends have to notice through isOpen(). */
  dropLink(channel: string, notify = true): void {
    this.open.splice(this.open.indexOf(channel), 1);
    if (notify) for (const end of ['a', 'b'] as const) this.nodes.get(end)?.linkClosed(OTHER[end], channel);
  }
  frames(from: End, id: string, kind?: number): WireSend[] {
    return this.sent.filter(s => s.from === from && s.id === id && (kind === undefined || s.kind === kind));
  }
  bytes(from: End, id: string): number { return this.frames(from, id, PORT_FORWARD_DATA).reduce((sum, s) => sum + s.size, 0); }
  /** DATA bytes and frames `from` has handed over and not been credited for. */
  outstanding(from: End, id: string): { bytes: number; frames: number } {
    const state = this.uncredited.get(`${from}:${id}`);
    return { bytes: state?.bytes ?? 0, frames: state?.frames.length ?? 0 };
  }
  /** The latest streams from both ends, for the message of a failed wait. */
  describe(): string {
    const ids = [...new Set(this.sent.map(s => s.id))].slice(-3);
    const end = (from: End, id: string) => {
      const frames = this.frames(from, id), last = frames.at(-1), { bytes, frames: open } = this.outstanding(from, id);
      return `${from} sent ${frames.length} frames, ${this.bytes(from, id)} bytes, ${bytes} bytes in ${open} frames uncredited`
        + (last ? `, last kind ${last.kind} ${last.settled ? 'settled' : 'in flight'}` : '');
    };
    return `link: ${this.requests.length} requests, ${this.pending} calls pending, holds a ${this.holds.a} b ${this.holds.b}`
      + ids.map(id => `; stream ${id.slice(0, 8)}: ${end('a', id)}, ${end('b', id)}`).join('');
  }
  private credited(sender: End, id: string, payload: Buffer): void {
    const state = this.uncredited.get(`${sender}:${id}`);
    if (!state || payload.length !== 4) return;
    let n = payload.readUInt32BE();
    state.bytes -= Math.min(n, state.bytes);
    while (n > 0 && state.frames.length > 0) {
      const taken = Math.min(n, state.frames[0]);
      n -= taken; state.frames[0] -= taken;
      if (state.frames[0] === 0) state.frames.shift();
    }
  }
  /** Hands a frame to one end as if the other had sent it. */
  inject(to: End, id: string, kind: number, payload?: Buffer, source: string = OTHER[to], channel = this.channelOf.get(id) ?? 'link-1'): boolean {
    if (kind === PORT_FORWARD_CREDIT && payload && source === OTHER[to]) this.credited(to, id, payload);
    return this.receive(to, source, channel, frame(id, kind, payload));
  }
  receive(to: End, source: string, channel: string, data: Buffer): boolean {
    const result = this.nodes.get(to)?.receive(source, channel, data) ?? false;
    // A real link reuses its buffers, so nothing may still point into this one.
    data.fill(0xee);
    return result;
  }
  links(self: End): PortForwardLinks {
    const other = OTHER[self], broken = this.broken[self];
    const check = (what: 'connect' | 'isOpen' | 'hold' | 'bridgeName') => { if (broken.has(what)) throw new Error(`${what} is broken`); };
    return {
      connect: async (bridge, kind) => {
        moved();
        this.connects.push({ from: self, bridge, kind });
        check('connect');
        if (broken.has('null')) return null as unknown as PortForwardLink;
        const hooked = await this.connectHook?.(self, bridge, kind);
        if (hooked) return hooked;
        if (bridge !== `bridge-${other}` && bridge !== NAMES[other]) return { error: `No bridge is called ${bridge}.` };
        const channel = this.open.at(-1);
        return channel ? this.link(other, channel) : { error: `${NAMES[other]} cannot be reached.` };
      },
      request: async (endpoint, channel, body, signal) => {
        const request: WireRequest = { from: self, channel, body: body as PortForwardOpen, signal, seq: ++this.seq };
        assert.equal(endpoint, other);
        moved();
        const work = async () => {
          this.requests.push(request);
          this.channelOf.set(request.body.streamId, channel);
          if (!this.open.includes(channel)) throw new Error('link gone');
          let answer = await this.requestHook?.(request);
          if (!answer) {
            await turn();
            if (!this.open.includes(channel)) throw new Error('link gone');
            answer = await (this.nodes.get(other)?.handle(self, channel, body) ?? { status: 404 });
            if (answer.status === 200) this.answered.set(request.body.streamId, ++this.seq);
            moved();
          }
          answer = await this.answerHook?.(request, answer) ?? answer;
          if (!this.open.includes(channel)) throw new Error('link gone');
          moved();
          if (answer.status === 200) this.accepted.add(request.body.streamId);
          return answer;
        };
        this.pending++;
        try {
          const turn = this.turnHook?.(self, request.body);
          if (turn) await abortable(turn, signal);
          signal.throwIfAborted();
          return await work();
        } finally { this.pending--; moved(); }
      },
      send: async (endpoint, channel, data, signal) => {
        const id = uuidOf(data.subarray(0, 16).toString('hex')), kind = data[16], payload = Buffer.from(data.subarray(17));
        const send: WireSend = { from: self, channel, id, kind, size: payload.length, payload: this.keepPayloads ? payload : Buffer.alloc(0), signal, seq: ++this.seq, settled: false };
        this.check(send, endpoint, data.length);
        moved();
        if (!this.open.includes(channel)) throw new Error('link gone');
        this.sent.push(send);
        const key = `${self}:${id}`;
        if (kind === PORT_FORWARD_DATA) {
          const state = this.uncredited.get(key) ?? { bytes: 0, frames: [] };
          this.uncredited.set(key, state);
          state.bytes += payload.length; state.frames.push(payload.length);
          if (state.bytes > PORT_FORWARD_WINDOW) this.violations.push(`${self} has ${state.bytes} uncredited bytes`);
          if (state.frames.length > PORT_FORWARD_MAX_UNCREDITED_FRAMES) this.violations.push(`${self} has ${state.frames.length} uncredited frames`);
        }
        const ordered = kind !== PORT_FORWARD_RESET;
        if (ordered) this.inFlight.add(key);
        this.pending++;
        const work = async () => {
          await this.sendHook?.(send);
          await turn();
          if (signal.aborted) return;
          if (!this.open.includes(channel)) throw new Error('link gone');
          if (this.dropHook?.(send)) return;
          if (kind === PORT_FORWARD_CREDIT) this.credited(other, id, payload);
          moved();
          this.onDeliver?.(send);
          this.receive(other, self, channel, Buffer.concat([data.subarray(0, 17), payload]));
        };
        try { await abortable(work(), signal); } finally {
          if (ordered) this.inFlight.delete(key);
          this.pending--; send.settled = true;
          moved();
        }
      },
      isOpen: (endpoint, channel) => { this.asked[self]++; check('isOpen'); return endpoint === other && this.open.includes(channel); },
      hold: channel => {
        check('hold');
        moved();
        this.holds[self]++; this.holdChannels.push(channel);
        let held = true;
        return () => {
          if (!held) { this.violations.push(`${self} released a hold twice`); return; }
          held = false; this.holds[self]--; moved();
        };
      },
      bridgeName: id => { check('bridgeName'); return this.names.has(id) ? this.names.get(id) : null; },
    };
  }
  private check(send: WireSend, endpoint: string, length: number): void {
    const bad = (what: string) => { this.violations.push(`${send.from} kind ${send.kind}: ${what}`); };
    if (endpoint !== OTHER[send.from]) bad(`sent to ${endpoint}`);
    if (send.kind === PORT_FORWARD_RESET && !this.open.includes(send.channel)) bad('sent on a closed link');
    if (length > PORT_FORWARD_MAX_FRAME) bad(`frame of ${length} bytes`);
    if (send.kind === PORT_FORWARD_DATA && send.size === 0) bad('empty DATA');
    const channel = this.channelOf.get(send.id);
    if (channel !== undefined && channel !== send.channel) bad(`moved from ${channel} to ${send.channel}`);
    if (send.kind === PORT_FORWARD_RESET) return;
    if (this.inFlight.has(`${send.from}:${send.id}`)) bad('a second send in flight');
    const requested = this.requests.some(r => r.body.streamId === send.id && r.from === send.from);
    if (requested ? !this.accepted.has(send.id) : channel !== undefined && !this.answered.has(send.id)) bad('sent before the 200');
  }
}

/** One end of a TCP connection that a test drives. */
export class Conn {
  private readonly chunks: Buffer[] = [];
  private started = false;
  private readonly waiters = new Set<() => void>();
  buffered = 0;
  total = 0;
  ended = false;
  closed = false;
  error?: NodeJS.ErrnoException;
  constructor(readonly socket: Socket, paused = false) {
    socket.setNoDelay(true);
    socket.on('error', error => { this.error = error; this.changed(); });
    for (const event of ['connect', 'drain']) socket.on(event, () => this.changed());
    socket.on('end', () => { this.ended = true; this.changed(); });
    socket.on('close', () => { this.closed = true; this.changed(); });
    if (!paused) this.start();
  }
  changed(): void { moved(); for (const waiter of [...this.waiters]) waiter(); }
  start(): void {
    if (this.started) return;
    this.started = true;
    this.socket.on('data', chunk => { this.chunks.push(chunk); this.buffered += chunk.length; this.total += chunk.length; this.changed(); });
  }
  /** Re-checks at every event of the socket. */
  async until(condition: () => boolean, what: string): Promise<void> {
    if (condition()) return;
    let waiter!: () => void;
    const met = new Promise<void>(resolve => { waiter = () => { if (condition()) resolve(); }; });
    this.waiters.add(waiter);
    const state = () => `${what} (${this.total} bytes received, ${this.socket.bytesWritten} sent, ended ${this.ended}, closed ${this.closed})`;
    try { await within(met, state); } finally { this.waiters.delete(waiter); }
  }
  async read(n: number): Promise<Buffer> {
    await this.until(() => this.buffered >= n || this.closed, `${n} bytes on a socket (has ${this.buffered})`);
    assert.ok(this.buffered >= n, `closed after ${this.buffered} of ${n} bytes: ${this.error?.code ?? 'no error'}`);
    const all = Buffer.concat(this.chunks);
    this.chunks.length = 0; this.buffered = all.length - n;
    if (this.buffered) this.chunks.push(all.subarray(n));
    return all.subarray(0, n);
  }
  async text(n: number): Promise<string> { return (await this.read(n)).toString(); }
  async toEnd(): Promise<Buffer> {
    await this.until(() => this.ended || this.closed, 'the end of a socket');
    assert.ok(this.ended, `closed without an end: ${this.error?.code ?? 'no error'}`);
    return this.read(this.buffered);
  }
  whenClosed(): Promise<void> { return this.until(() => this.closed, 'the close of a socket'); }
  /** Waits until the other side has thrown the connection away, not just finished it. */
  async whenReset(): Promise<void> {
    await this.whenClosed();
    assert.ok(this.error?.code === 'ECONNRESET' || this.error?.code === 'EPIPE', `expected a reset, got ${this.error?.code ?? 'a clean close'}`);
  }
  async echo(text: string): Promise<void> {
    this.socket.write(text);
    assert.equal(await this.text(Buffer.byteLength(text)), text);
  }
}

/** The engine's own socket at the other side of a connection of the test. */
export async function engineSocket(conn: Conn): Promise<Socket> {
  const { localPort, remotePort } = conn.socket;
  let found: Socket | undefined;
  await waitFor(() => {
    for (const h of (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles()) {
      if (h instanceof Socket && h !== conn.socket && !h.connecting && h.localPort === remotePort && h.remotePort === localPort) found = h;
    }
    return found !== undefined;
  }, "the engine's socket of this connection");
  return found!;
}

/**
 * Stands in for the send buffer of the system on one socket: takes `free` writes, then none until open(). A client that does not read
 * looks like this to the engine, but how much the system would still take is not left to chance.
 */
export class FullBuffer {
  private readonly waiting: (() => void)[] = [];
  private confirm: (() => void) | undefined;
  private free: number;
  private written = 0;
  /** The write that completes this many bytes is only reported by confirmLast(), so that a test can look before the engine acts on it. */
  holdAt = Infinity;
  constructor(readonly socket: Socket, free = 0) {
    this.free = free;
    type Write = (chunk: Buffer, encoding: BufferEncoding, done: (error?: Error | null) => void) => void;
    const raw = socket as unknown as { _write: Write; _writev?: unknown };
    const write = raw._write.bind(socket);
    // One buffer at a time, so that a write that is taken is exactly one write() of the engine.
    raw._writev = null;
    raw._write = (chunk, encoding, done) => {
      const run = () => {
        if (socket.destroyed) return;
        write(chunk, encoding, error => {
          this.written += chunk.length;
          if (!error && this.written === this.holdAt) this.confirm = () => done();
          else done(error);
        });
      };
      if (this.free > 0) { this.free--; run(); } else this.waiting.push(run);
    };
  }
  open(): void { this.free = Infinity; for (const run of this.waiting.splice(0)) run(); }
  /** Whether everything was written and only the report of the last write is missing. */
  get held(): boolean { return this.confirm !== undefined; }
  confirmLast(): void { const done = this.confirm; this.confirm = undefined; done?.(); }
}

export class TestServer {
  readonly conns: Conn[] = [];
  private taken = 0;
  private wake: (() => void)[] = [];
  port = 0;
  paused = false;
  constructor(readonly server: Server, onConn?: (conn: Conn) => void) {
    server.on('connection', socket => {
      const conn = new Conn(socket, this.paused);
      this.conns.push(conn); moved(); onConn?.(conn);
      for (const wake of this.wake.splice(0)) wake();
    });
  }
  async next(): Promise<Conn> {
    while (this.conns.length <= this.taken) await within(new Promise<void>(resolve => { this.wake.push(resolve); }), 'a connection to the server');
    return this.conns[this.taken++];
  }
  /** Returns once every connection made before this call was accepted, however short it was, and forgets those. */
  async settled(): Promise<Conn[]> {
    const own = connect(this.port, (this.server.address() as { address: string }).address);
    own.on('error', () => {});
    await within(once(own, 'connect'), 'a direct connection to the server');
    const isOwn = (conn: Conn) => conn.socket.remotePort === own.localPort;
    await waitFor(() => this.conns.some(isOwn), 'the direct connection at the server');
    const index = this.conns.findIndex(isOwn), before = this.conns.slice(0, index);
    this.taken = index + 1;
    own.destroy(); this.conns[index].socket.destroy();
    return before;
  }
  async close(): Promise<void> {
    for (const conn of this.conns) conn.socket.destroy();
    if (this.server.listening) await new Promise<void>(resolve => { this.server.close(() => resolve()); });
  }
}

export async function listen(server: Server, port: number, host: string, ipv6Only = false): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host, ipv6Only }, () => { server.off('error', reject); resolve(); });
  });
  return (server.address() as { port: number }).port;
}
/** 'open', or the error code of a failed connection. Linux reports a connection that was accepted and reset at once as ECONNRESET. */
export async function reach(port: number, host = '127.0.0.1'): Promise<string> {
  const socket = connect(port, host);
  try {
    return await within(new Promise<string>(resolve => {
      socket.once('connect', () => resolve('open'));
      socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ECONNRESET' ? 'open' : error.code ?? 'error'));
    }), `an answer from ${host}:${port}`);
  } finally { socket.on('error', () => {}); socket.destroy(); }
}
async function canListen(port: number, host: string): Promise<boolean> {
  const server = createServer();
  try { await listen(server, port, host, host.includes(':')); } catch { return false; }
  await new Promise<void>(resolve => { server.close(() => resolve()); });
  return true;
}
export const hasIPv6 = await canListen(0, '::1');
/**
 * 128 ports that only this process uses among parallel test processes: it holds the first one as long as it lives. They lie below the
 * ephemeral ranges of Linux and macOS, so no outgoing connection and no listen(0) of another process takes one either.
 */
const BLOCK = 128;
const claim = createServer(socket => { socket.destroy(); }).unref();
const block = await (async () => {
  for (;;) {
    const first = 20_000 + randomInt(0, 99) * BLOCK;
    try { await listen(claim, first, '127.0.0.1'); return first; } catch { /* another process has it */ }
  }
})();
let given = 0;
export async function freePort(): Promise<number> {
  for (;;) {
    const port = block + 1 + given++ % (BLOCK - 1);
    if (await canListen(port, '127.0.0.1') && (!hasIPv6 || await canListen(port, '::1'))) return port;
  }
}
const tcpHandles = () => process.getActiveResourcesInfo().filter(name => /^TCP(Socket|Server)Wrap$|^ConnectWrap$/.test(name)).length;

const PATTERN = randomBytes(1024 * 1024);
/** Writes `bytes` of a repeatable pattern with back-pressure and returns its digest; waits at `hold` before the last MiB. */
export async function sendBulk(conn: Conn, bytes: number, hold?: Promise<unknown>): Promise<string> {
  const hash = createHash('sha256');
  for (let sent = 0; sent < bytes;) {
    const chunk = Buffer.from(PATTERN.subarray(0, Math.min(PATTERN.length, bytes - sent)));
    chunk.writeUInt32BE(sent, 0);
    if (sent + chunk.length === bytes) await hold;
    hash.update(chunk); sent += chunk.length;
    if (!conn.socket.write(chunk)) {
      await conn.until(() => !conn.socket.writableNeedDrain || conn.closed, 'a drain');
      assert.ok(!conn.closed, `closed while sending: ${conn.error?.code ?? 'no error'}`);
    }
  }
  return hash.digest('hex');
}
/** Digest of the next `bytes` a not yet started connection receives. */
export async function digest(conn: Conn, bytes: number): Promise<string> {
  const hash = createHash('sha256');
  let seen = 0;
  conn.socket.on('data', chunk => { hash.update(chunk); seen += chunk.length; conn.changed(); });
  await conn.until(() => seen >= bytes || conn.closed, `${bytes} bytes for a digest`);
  assert.equal(seen, bytes);
  return hash.digest('hex');
}

export interface FixtureOptions {
  limits?: Partial<Record<End, Partial<PortForwardLimits>>>;
  timings?: Partial<Omit<PortForwardTimings, 'setTimer'>>;
  enabled?: boolean;
  ownPorts?: () => Iterable<number>;
}

export class Fixture {
  readonly clock = new Clock();
  readonly net = new Network();
  readonly lines: Record<End, string[]> = { a: [], b: [] };
  a!: PortForwarder;
  b!: PortForwarder;
  /** The test leaves streams that only a lost link can end. */
  lossy = false;
  /** Unreadable files the test expects A to have moved aside. */
  setAside = 0;
  private readonly cleanups: (() => unknown)[] = [];
  private readonly all: PortForwarder[] = [];
  private readonly conns: Conn[] = [];
  constructor(readonly dir: string, private readonly options: FixtureOptions) { this.a = this.start('a'); this.b = this.start('b'); }

  file(end: End): string { return join(this.dir, end, 'forwards.json'); }
  /** A forwarder over the same file and link as `end`; replaces it on the link. */
  start(end: End, file = this.file(end)): PortForwarder {
    const node = new PortForwarder({
      links: this.net.links(end), file, enabled: end === 'b' ? this.options.enabled ?? true : true,
      ownPorts: end === 'b' ? this.options.ownPorts ?? (() => []) : () => [],
      timings: { ...this.options.timings, setTimer: this.clock.setTimer }, limits: this.options.limits?.[end],
      log: line => { this.lines[end].push(line); },
    });
    this[end] = node; this.net.nodes.set(end, node); this.all.push(node);
    return node;
  }
  /** Replaces B on the link by answers from the test. Frames A sends are in net.sent. */
  script(answer: (open: PortForwardOpen, channel: string) => number | Promise<number> = () => 200): { opens: PortForwardOpen[] } {
    const opens: PortForwardOpen[] = [];
    this.lossy = true;
    this.net.nodes.set('b', {
      handle: async (_source, channel, body) => { opens.push(body as PortForwardOpen); return { status: await answer(body as PortForwardOpen, channel) }; },
      receive: () => true, linkClosed: () => {},
    });
    return { opens };
  }
  gate<T = void>(value?: T): Gate<T> {
    const gate = new Gate<T>();
    this.cleanup(() => gate.open(value as T));
    return gate;
  }
  cleanup(run: () => unknown): void { this.cleanups.push(run); }

  /** Adds on a free local port, trying another one if another program was faster. */
  async add(port: number, end: End = 'a'): Promise<PortForwardReply> {
    for (;;) {
      const reply = await this[end].add(NAMES[OTHER[end]], port, await freePort());
      if (reply.status !== 409 || !/is in use/.test(reply.body.error)) return reply;
    }
  }
  /** A forward whose probe never reaches the other end, so that the server sees only the test's connections. */
  async forward(port: number, end: End = 'a'): Promise<PortForwardInfo> {
    const hook = this.net.requestHook;
    this.net.requestHook = async () => ({ status: 502 });
    const reply = await this.add(port, end);
    this.net.requestHook = hook;
    this.net.requests.length = 0; this.net.connects.length = 0; this.net.sent.length = 0; this.net.holdChannels.length = 0;
    return added(reply).forward;
  }
  info(id: string, end: End = 'a'): PortForwardInfo {
    const found = this[end].list().find(item => item.id === id);
    assert.ok(found, `forward ${id} is listed`);
    return found;
  }
  async server(onConn?: (conn: Conn) => void, options: { host?: string; port?: number; paused?: boolean } = {}): Promise<TestServer> {
    const host = options.host ?? '127.0.0.1';
    const server = new TestServer(createServer({ allowHalfOpen: true }), onConn);
    server.paused = options.paused ?? false;
    server.port = await listen(server.server, options.port ?? 0, host, host === '::1');
    this.cleanup(() => server.close());
    return server;
  }
  echoServer(options: { host?: string; port?: number } = {}): Promise<TestServer> {
    return this.server(conn => { conn.socket.on('data', chunk => { conn.socket.write(chunk); }); }, options);
  }
  async client(port: number, options: { host?: string; paused?: boolean } = {}): Promise<Conn> {
    const socket = connect({ port, host: options.host ?? '127.0.0.1', allowHalfOpen: true });
    const conn = new Conn(socket, options.paused);
    this.conns.push(conn);
    await conn.until(() => !socket.connecting, 'a local connection');
    // Accepted and reset before this process looked: a connection all the same, which whenReset() then finds.
    assert.ok(!conn.error || conn.error.code === 'ECONNRESET', `could not connect: ${conn.error?.code}`);
    return conn;
  }
  /** One connection through the forward, with the id of its stream. */
  async pair(forward: PortForwardInfo, server: TestServer, paused = false): Promise<{ client: Conn; remote: Conn; id: string }> {
    const before = this.net.requests.length;
    const client = await this.client(forward.localPort, { paused });
    const remote = await server.next();
    return { client, remote, id: this.net.requests[before].body.streamId };
  }
  /** One connection to a scripted B that has answered. */
  async lone(forward: PortForwardInfo, paused = false): Promise<{ client: Conn; id: string }> {
    const before = this.net.requests.length;
    const client = await this.client(forward.localPort, { paused });
    await waitFor(() => this.net.requests.length > before && this.net.pending === 0, 'the answer to an open');
    await turn();
    return { client, id: this.net.requests[before].body.streamId };
  }
  /**
   * The system ended a hanging connect by itself: macOS does so after about 8 s, which may pass between two steps of a starved process.
   * Such a run proves nothing, and scenario() repeats it.
   */
  gaveUp = false;
  /** One connection B serves for a bridge that the test plays. Frames B sends are in net.sent. */
  async served(server: TestServer): Promise<{ conn: Conn; id: string }> {
    this.lossy = true;
    this.net.nodes.set('a', { handle: async () => ({ status: 403 }), receive: () => true, linkClosed: () => {} });
    const id = newId();
    assert.deepEqual(await this.b.handle('a', 'link-1', { type: 'open', streamId: id, port: server.port }), { status: 200 });
    const conn = await server.next();
    await turns(3);
    return { conn, id };
  }
  /** A loopback port on which connecting neither succeeds nor fails: another process listens, never accepts, and its queue is full. */
  async hangingPort(host = '127.0.0.1'): Promise<number> {
    const child = spawn(process.execPath, ['-e', `const s = require('net').createServer();
      s.listen({ host: '${host}', port: 0, backlog: 1 }, () => {
        require('fs').writeSync(1, s.address().port + '\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      });`], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(child, 'exit');
    this.cleanup(async () => { child.kill('SIGKILL'); await exited; });
    // How long a new process takes to start says nothing here, so this wait only ends with its answer or its exit.
    outside++;
    const line = await Promise.race([
      once(child.stdout, 'data').then(([data]) => data as Buffer), exited.then(() => { throw new Error('The full listener could not start'); }),
    ]).finally(() => { outside--; moved(); });
    const port = Number(line.toString());
    const fillers = Array.from({ length: 16 }, () => connect(port, '127.0.0.1').on('error', () => {}));
    this.cleanup(() => { for (const socket of fillers) socket.destroy(); });
    await waitFor(() => fillers.some(socket => !socket.connecting), 'the first queued connection');
    // The loopback handles packets in order: once this round trip is done, all of the above were counted.
    const probe = createServer(socket => socket.destroy());
    const probePort = await listen(probe, 0, '127.0.0.1');
    await reach(probePort);
    await new Promise<void>(resolve => { probe.close(() => resolve()); });
    // Made before any connect of the engine, so it ends first if the system gives such connects up.
    const control = connect(port, '127.0.0.1');
    control.on('error', () => { this.gaveUp = true; }).on('connect', () => { this.gaveUp = true; });
    this.cleanup(() => { control.destroy(); });
    await turn();
    return port;
  }

  finished = false;
  async finish(): Promise<void> {
    const { net, clock } = this;
    net.connectHook = net.turnHook = net.requestHook = net.answerHook = net.sendHook = net.dropHook = undefined;
    net.broken.a.clear(); net.broken.b.clear();
    for (const run of this.cleanups.splice(0).reverse()) await within(Promise.resolve(run()), 'the end of a helper');
    for (const conn of this.conns) conn.socket.destroy();
    if (this.lossy) for (const channel of [...net.open]) net.dropLink(channel);
    const lists = () => [...this.a.list(), ...this.b.list()];
    await waitFor(() => lists().every(item => item.connections === 0), 'every connection released');
    await waitFor(() => net.holds.a === 0 && net.holds.b === 0, 'every hold released');
    const errors = lists().filter(item => item.state === 'error').length;
    const timers = () => [...clock.tasks.values()].map(task => task.ms);
    await waitFor(() => timers().length <= errors && timers().every(ms => ms === RETRY_MS), () => `no timer but the retries of ${errors} forwards (${timers()})`);
    await this.shut();
    assert.deepEqual(net.violations, []);
    for (const end of ['a', 'b'] as const) {
      const names = await readdir(join(this.dir, end)).catch(() => []);
      const aside = names.filter(name => /^forwards\.json\.unreadable-[0-9a-f]{8}$/.test(name));
      assert.equal(aside.length, end === 'a' ? this.setAside : 0, 'files moved aside');
      assert.deepEqual(names.filter(name => name !== 'forwards.json' && !aside.includes(name)), [], 'temporary files left');
    }
    this.finished = true;
  }
  /** Closes every forwarder and checks that nothing survives it. */
  private async shut(): Promise<void> {
    for (const node of this.all) { await within(node.close(), 'close()'); await within(node.close(), 'a second close()'); }
    assert.equal(this.clock.tasks.size, 0, 'timers left after close');
    assert.deepEqual(this.net.holds, { a: 0, b: 0 }, 'holds left after close');
    await waitFor(() => this.net.pending === 0, 'every request and send settled after close');
    await waitFor(() => tcpHandles() === 0, () => `every socket closed (${process.getActiveResourcesInfo()})`);
  }
  /** After a failure: stops everything without judging it. */
  async abandon(): Promise<void> {
    const quiet = async (work: () => unknown) => { try { await within(Promise.resolve().then(work), 'cleanup'); } catch { /* the test has failed already */ } };
    for (const run of this.cleanups.splice(0).reverse()) await quiet(run);
    for (const conn of this.conns) conn.socket.destroy();
    for (const node of this.all) await quiet(() => node.close());
    // What a broken engine leaked would fail every later test and keep the process alive.
    const handles = (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles();
    for (const handle of handles) {
      if (handle instanceof Server && handle !== claim) handle.close();
      else if (handle instanceof Socket && handle.localPort !== undefined) handle.destroy();
    }
  }
}

export function added(reply: PortForwardReply): PortForwardAdded {
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply.body as PortForwardAdded;
}

/** A test on a fresh fixture that afterwards has no socket, timer, hold, connection or temporary file left. */
export function scenario(name: string, run: (f: Fixture) => Promise<void>, options: FixtureOptions & { skip?: boolean | string } = {}): void {
  test(name, { skip: options.skip }, async () => {
    for (let stalledBefore = false; ;) {
      const dir = await mkdtemp(join(tmpdir(), 'ftown-forward-'));
      const f = new Fixture(dir, options);
      moves = 0; describe = () => f.net.describe();
      try {
        await within(run(f), 'the end of the test', true);
        await turns(3);
        if (!f.gaveUp) { await f.finish(); return; }
      } catch (error) {
        await turns(3);
        // A stall outlasts every hanging connect, so it may be excused only once.
        const excused = f.gaveUp && !(error instanceof Stalled && stalledBefore);
        stalledBefore ||= error instanceof Stalled;
        if (!excused) throw error;
      } finally {
        if (!f.finished) await f.abandon();
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
}
