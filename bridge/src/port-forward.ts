import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import {
  PORT_FORWARD_CREDIT as CREDIT, PORT_FORWARD_CREDIT_BATCH, PORT_FORWARD_CREDIT_FRAMES, PORT_FORWARD_DATA as DATA,
  PORT_FORWARD_FIN as FIN, PORT_FORWARD_HEADER as HEADER, PORT_FORWARD_MAX_FRAME, PORT_FORWARD_MAX_PAYLOAD,
  PORT_FORWARD_MAX_UNCREDITED_FRAMES, PORT_FORWARD_RESET as RESET, PORT_FORWARD_WINDOW,
  type PortForwardAdded, type PortForwardInfo, type PortForwardLimits, type PortForwardLink, type PortForwardOpen,
  type PortForwardProbe, type PortForwardReply, type PortForwardState, type PortForwardTimings, type PortForwarderOptions,
} from './port-forward-protocol.js';

const IPV4 = '127.0.0.1', IPV6 = '::1';
/** How long another program may take to accept a check connection before its port counts as in use. */
const CHECK_MS = 1000;
/** Log lines per forward, and per lifetime for connections other bridges open. */
const MAX_LOG_LINES = 256;

/** FIFO whose head operations are O(1) amortised: no Array.shift(). */
class Fifo<T> {
  private items: (T | undefined)[] = [];
  private head = 0;
  get length(): number { return this.items.length - this.head; }
  push(value: T): void { this.items.push(value); }
  peek(): T | undefined { return this.items[this.head]; }
  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const value = this.items[this.head];
    this.items[this.head++] = undefined;
    if (this.head === this.items.length) this.clear();
    else if (this.head >= 1024 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return value;
  }
  clear(): void { this.items = []; this.head = 0; }
}

/** Bytes and frames of one direction not yet covered by cumulative CREDIT. */
class Window {
  private readonly ends = new Fifo<number>();
  private total = 0;
  private covered = 0;
  get bytes(): number { return this.total - this.covered; }
  get frames(): number { return this.ends.length; }
  fits(size: number): boolean {
    return this.bytes + size <= PORT_FORWARD_WINDOW && this.frames < PORT_FORWARD_MAX_UNCREDITED_FRAMES;
  }
  add(size: number): void {
    this.total += size;
    this.ends.push(this.total);
  }
  /** Retires every frame the cumulative CREDIT now covers; false if n exceeds the uncredited bytes. */
  credit(n: number): boolean {
    if (n <= 0 || n > this.bytes) return false;
    this.covered += n;
    for (let end = this.ends.peek(); end !== undefined && end <= this.covered; end = this.ends.peek()) this.ends.shift();
    return true;
  }
}

interface Forward {
  id: string;
  localPort: number;
  bridgeId: string;
  /** Last known name of the bridge. */
  bridge: string;
  remotePort: number;
  state: PortForwardState;
  detail?: string;
  bytesSent: number;
  bytesReceived: number;
  servers: Server[];
  /** Stopped, removed or shut down: whatever still runs for it must undo itself. */
  ended: boolean;
  /** Taking the local port, or saving a new forward. Never rejects. */
  work?: Promise<unknown>;
  cancelRetry?: () => void;
  /** Ends the port checks in progress. */
  checks: Set<() => void>;
  logged: Set<string>;
}

/**
 * One TCP connection on either end, and its slot. It exists from accept() or the open request until it closed and
 * its own open request and RESET settled; `link` is set once it is bound to one.
 */
interface Stream {
  id: string;
  port: number;
  /** The forward it came in through; absent on the serving end and for a probe. */
  forward?: Forward;
  serves: boolean;
  link?: PortForwardLink | Pick<PortForwardLink, 'endpointId' | 'channel'>;
  socket?: Socket;
  /** The open request was answered with 200: both directions may flow. */
  open: boolean;
  closed: boolean;
  /**
   * Cut short, but still handing on what came before: `here` the own socket died, and what was read from it goes to the link
   * before RESET; `there` RESET arrived, and what was received goes to the socket before it is reset.
   */
  aborted?: 'here' | 'there';
  cancelFlush?: () => void;
  /** Open request and RESET sends that have not settled. */
  pending: number;
  release?: () => void;
  cancelDial?: () => void;
  // Socket to link.
  out: Window;
  queue: Fifo<Buffer>;
  sending: boolean;
  abortSend?: () => void;
  ended: boolean;
  finSent: boolean;
  // Link to socket.
  in: Window;
  incoming: Fifo<Buffer>;
  /** write() returned false; nothing more is written until 'drain'. */
  blocked: boolean;
  /** Payloads given to write() whose callback has not come. */
  writing: number;
  finReceived: boolean;
  /** Both halves of the socket ended normally and it closed. */
  socketClosed: boolean;
  /** Accepted by the socket, CREDIT not yet due. */
  owed: number;
  owedFrames: number;
  cancelCredit?: () => void;
  /** CREDIT that is due and waits for its turn to be sent. */
  credit: number;
}

/** A failed command: its status and the sentence for the user. */
class Refusal extends Error {
  constructor(readonly status: 400 | 404 | 409 | 502, message: string) { super(message); }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const timer = (cb: () => void, ms: number) => {
  const t = setTimeout(cb, ms);
  t.unref();
  return () => clearTimeout(t);
};
const defaultLimits: PortForwardLimits = { forwards: 32, streamsPerLink: 128, streams: 256 };
const ignore = () => {};
const lost = (name: string) => `The connection to ${name} was lost.`;
const gone = (name: string) => `${name} is no longer one of your bridges.`;

function encode(id: string, kind: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from(id.replaceAll('-', ''), 'hex'), Buffer.from([kind]), payload]);
}

function idOf(b: Buffer): string {
  const s = b.subarray(0, 16).toString('hex');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/** The value as a record if it has all required keys and no others but the optional ones. */
function record(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  return required.every(k => keys.includes(k)) && keys.every(k => required.includes(k) || optional.includes(k))
    ? value as Record<string, unknown> : undefined;
}

/** The link connect() found; throws its sentence, or an error for anything else. */
function usable(found: PortForwardLink | { error: string }): PortForwardLink {
  if ('error' in found) throw new Refusal(502, found.error);
  if (![found.bridgeId, found.endpointId, found.channel].every(v => typeof v === 'string' && v)) throw Error('Invalid link');
  return found;
}

const isPort = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535;

/** With nothing listening, a connect inside the ephemeral range can pick its own target as source port and reach itself. */
const reachedItself = (socket: Socket) => socket.localPort === socket.remotePort && socket.localAddress === socket.remoteAddress;

function resetSocket(socket: Socket): void {
  if (socket.destroyed) return;
  // A reset after end() leaks the handle in Node.
  if (socket.connecting || socket.writableEnded) socket.destroy();
  else socket.resetAndDestroy();
}

export class PortForwarder {
  private readonly forwards = new Map<string, Forward>();
  /** Forwards add() is still creating; they count against the limit. */
  private readonly adding = new Set<Forward>();
  /** Every listener that has not closed yet, with its port. */
  private readonly servers = new Map<Server, number>();
  /** Streams bound to a link, by id. */
  private readonly streams = new Map<string, Stream>();
  /** All streams, bound or waiting for a link, and closed ones whose request or RESET has not settled. */
  private readonly slots = new Set<Stream>();
  /** On-demand connects in progress, by bridge. */
  private readonly dials = new Map<string, Promise<PortForwardLink | { error: string }>>();
  /** Requests and sends in progress. */
  private readonly calls = new Set<AbortController>();
  /** The one read of the file, by whatever needs the saved forwards first. */
  private loading?: Promise<Forward[]>;
  private restoring?: Promise<void>;
  /** Writes of the file, one after the other. Never rejects. */
  private filing: Promise<unknown> = Promise.resolve();
  private readonly served = new Set<string>();
  private readonly timing: PortForwardTimings;
  private readonly limit: PortForwardLimits;
  private stopped = false;
  private closing?: Promise<void>;

  constructor(private readonly o: PortForwarderOptions) {
    this.timing = {
      openMs: 15000, connectMs: 5000, sendMs: 20000, creditIdleMs: 0, flushMs: 2000, retryMs: 30000, keepAliveMs: 30000,
      setTimer: timer, ...o.timings,
    };
    this.limit = { ...defaultLimits, ...o.limits };
    for (const k of ['forwards', 'streamsPerLink', 'streams'] as const) {
      if (!Number.isInteger(this.limit[k]) || this.limit[k] < 0 || this.limit[k] > defaultLimits[k]) throw Error('Invalid limit');
    }
    for (const k of ['openMs', 'connectMs', 'sendMs', 'creditIdleMs', 'flushMs', 'retryMs', 'keepAliveMs'] as const) {
      if (!Number.isFinite(this.timing[k]) || this.timing[k] < 0) throw Error('Invalid timing');
    }
  }

  async local(body: unknown): Promise<PortForwardReply> {
    const add = record(body, ['action', 'bridge', 'port'], ['localPort']);
    if (add?.action === 'add' && typeof add.bridge === 'string' && add.bridge && add.bridge.length <= 200 && isPort(add.port)
      && (!('localPort' in add) || isPort(add.localPort))) return this.add(add.bridge, add.port, add.localPort as number | undefined);
    if (record(body, ['action'])?.action === 'list') {
      await this.load();
      return { status: 200, body: { forwards: this.list() } };
    }
    const stop = record(body, ['action', 'id']);
    if (stop?.action === 'stop' && typeof stop.id === 'string') return this.stop(stop.id);
    return { status: 400, body: { error: 'Invalid forward request.' } };
  }

  async add(bridge: string, port: number, localPort = port): Promise<PortForwardReply> {
    await this.load();
    if (this.stopped) return { status: 502, body: { error: 'The bridge is stopping.' } };
    if (this.forwards.size + this.adding.size >= this.limit.forwards) {
      return { status: 409, body: { error: `This computer already keeps ${this.limit.forwards} forwards. Stop one first.` } };
    }
    const f = this.forward({ id: this.newId(), localPort, bridgeId: '', bridge, remotePort: port }, 'listening');
    this.adding.add(f);
    try {
      return { status: 200, body: await this.create(f, bridge) };
    } catch (error) {
      await this.release(f);
      const refusal = error instanceof Refusal ? error : new Refusal(502, `${lost(f.bridge)} Try again.`);
      return { status: refusal.status, body: { error: refusal.message } };
    } finally {
      this.adding.delete(f);
    }
  }

  list(): PortForwardInfo[] {
    return [...this.forwards.values()].map(f => this.info(f));
  }

  async stop(id: string): Promise<PortForwardReply> {
    await this.load();
    const f = this.forwards.get(id);
    if (!f) return { status: 404, body: { error: `No forward ${id}.` } };
    this.forwards.delete(id);
    const saved = this.save().then(() => true, () => false);
    await this.release(f);
    if (await saved) return { status: 200, body: { stopped: id } };
    return { status: 502, body: { error: 'The forward stopped, but the change could not be saved. It returns when the bridge restarts.' } };
  }

  restore(): Promise<void> {
    return this.restoring ??= this.load().then(async saved => { await Promise.all(saved.map(f => this.tryListen(f))); });
  }

  async handle(sourceEndpointId: string, channel: string, body: unknown): Promise<{ status: number }> {
    try {
      return { status: await this.serve({ endpointId: sourceEndpointId, channel }, body) };
    } catch {
      return { status: 403 };
    }
  }

  receive(sourceEndpointId: string, channel: string, frame: Buffer): boolean {
    if (this.stopped || !Buffer.isBuffer(frame) || frame.length < 16) return false;
    const s = this.streams.get(idOf(frame));
    if (!s) return false;
    if (s.link?.endpointId !== sourceEndpointId || s.link.channel !== channel) return true;
    if (!this.accept(s, frame)) this.drop(s, true, 'Invalid data arrived from the other bridge.');
    return true;
  }

  linkClosed(endpointId: string, channel: string): void {
    for (const s of [...this.streams.values()]) {
      if (s.link?.endpointId === endpointId && s.link.channel === channel) this.dropLost(s);
    }
  }

  /** Retires forwards whose bridge left, and resets streams whose link went away. */
  rosterChanged(): void {
    if (this.stopped) return;
    let changed = false;
    for (const f of [...this.forwards.values(), ...this.adding]) {
      if (f.state === 'removed' || !f.bridgeId || this.bridgeName(f.bridgeId) !== null) continue;
      f.state = 'removed';
      f.detail = gone(f.bridge);
      this.logForward(f, f.detail);
      void this.release(f);
      changed = true;
    }
    if (changed) this.save().catch(() => this.log('Could not save the forwards.'));
    for (const s of [...this.streams.values()]) if (!this.alive(s)) this.dropLost(s);
  }

  close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    this.stopped = true;
    const released = [...this.forwards.values(), ...this.adding].map(f => this.release(f));
    for (const s of [...this.slots]) this.drop(s, true);
    for (const call of [...this.calls]) call.abort();
    await Promise.all(released);
    await this.filing;
  }

  // Forwards.

  private forward(
    saved: Pick<Forward, 'id' | 'localPort' | 'bridgeId' | 'bridge' | 'remotePort'>, state: PortForwardState, detail?: string,
  ): Forward {
    return { ...saved, state, detail, bytesSent: 0, bytesReceived: 0, servers: [], ended: false, checks: new Set(), logged: new Set() };
  }

  private newId(): string {
    for (;;) {
      const id = randomBytes(4).toString('hex');
      if (!this.forwards.has(id) && ![...this.adding].some(f => f.id === id)) return id;
    }
  }

  private name(f: Forward): string {
    return f.bridge = this.bridgeName(f.bridgeId) ?? f.bridge;
  }

  /** Undefined when the adapter fails: that must neither remove a forward nor stop a stream from closing. */
  private bridgeName(bridgeId: string): string | null | undefined {
    try { return this.o.links.bridgeName(bridgeId); } catch { return undefined; }
  }

  private info(f: Forward): PortForwardInfo {
    let connections = 0;
    for (const s of this.slots) if (s.forward === f && !s.closed) connections++;
    return {
      id: f.id, localPort: f.localPort, bridge: { id: f.bridgeId, name: this.name(f) }, remotePort: f.remotePort, state: f.state,
      ...(f.detail === undefined ? {} : { detail: f.detail }), connections, bytesSent: f.bytesSent, bytesReceived: f.bytesReceived,
    };
  }

  private async create(f: Forward, bridge: string): Promise<PortForwardAdded> {
    const link = usable(await this.o.links.connect(bridge, 'user'));
    f.bridgeId = link.bridgeId;
    f.bridge = this.o.links.bridgeName(link.bridgeId) ?? link.bridgeId;
    this.assertCurrent(f);
    const taken = await this.listen(f);
    this.assertCurrent(f);
    if (taken) throw new Refusal(409, taken);
    const remote = await this.probe(f, link);
    this.assertCurrent(f);
    const commit = this.commit(f);
    f.work = commit.catch(ignore);
    await commit;
    return { forward: this.info(f), network: link.network, ...(link.via === undefined ? {} : { via: link.via }), remote };
  }

  private assertCurrent(f: Forward): void {
    if (this.stopped) throw new Refusal(502, 'The bridge is stopping.');
    if (f.ended) throw new Refusal(502, `${lost(f.bridge)} Try again.`);
  }

  /** Opens and at once resets one connection, to learn whether anything listens there. */
  private async probe(f: Forward, link: PortForwardLink): Promise<PortForwardProbe> {
    if (this.full(link)) return 'unconfirmed';
    if (!this.o.links.isOpen(link.endpointId, link.channel)) throw Error('Link closed');
    const s = this.stream(randomUUID(), f.remotePort);
    let status = 0;
    try {
      this.bind(s, link);
      status = await this.open(s);
    } finally {
      this.drop(s, !status || status === 200);
    }
    if (!status && !this.isOpen(link)) throw Error('Link closed');
    if (status === 403) throw new Refusal(502, `${f.bridge} does not allow forwarding port ${f.remotePort}.`);
    return status === 200 ? 'listening' : status === 502 ? 'nothing' : 'unconfirmed';
  }

  /** Keeps and saves a new forward, or takes it back out of both. */
  private async commit(f: Forward): Promise<void> {
    this.forwards.set(f.id, f);
    this.adding.delete(f);
    try {
      await this.save().catch(() => { throw new Refusal(502, 'Could not save the forward.'); });
      this.assertCurrent(f);
    } catch (error) {
      if (this.forwards.delete(f.id)) await this.save().catch(ignore);
      throw error;
    }
  }

  /** Ends everything a forward runs. Resolves once its listeners are closed. */
  private async release(f: Forward): Promise<void> {
    f.ended = true;
    f.cancelRetry?.();
    f.cancelRetry = undefined;
    for (const cancel of [...f.checks]) cancel();
    await this.closeServers(f);
    await f.work;
  }

  /** A listener only closes once its connections are gone, so they are reset. */
  private async closeServers(f: Forward): Promise<void> {
    const closed = f.servers.splice(0).map(server => new Promise<void>(resolve => {
      server.close(() => {
        this.servers.delete(server);
        resolve();
      });
    }));
    for (const s of [...this.slots]) if (s.forward === f) this.drop(s, true);
    await Promise.all(closed);
  }

  private async tryListen(f: Forward): Promise<void> {
    if (f.ended || f.state === 'removed') return;
    f.cancelRetry = undefined;
    const error = await this.listen(f);
    if (f.ended) return;
    f.state = error ? 'error' : 'listening';
    f.detail = error;
    if (!error) return;
    this.logForward(f, error);
    f.cancelRetry = this.timing.setTimer(() => { void this.tryListen(f); }, this.timing.retryMs);
  }

  private listen(f: Forward): Promise<string | undefined> {
    const work = this.takePort(f);
    f.work = work.catch(ignore);
    return work;
  }

  /** Listens on both loopback addresses. Resolves with the reason when it cannot; never leaves a listener for an ended forward. */
  private async takePort(f: Forward): Promise<string | undefined> {
    const port = f.localPort, inUse = `Port ${port} is in use on this computer. Choose another with --local-port.`;
    // Checking a port of our own would open a connection through its forward.
    if ([...this.servers.values()].includes(port)) return inUse;
    // macOS lets 127.0.0.1 be taken beside another program's wildcard listener, which would silently shadow it.
    const used = await Promise.all([this.occupied(f, IPV4), this.occupied(f, IPV6)]);
    if (used.includes(true)) return inUse;
    let error = f.ended ? undefined : await this.bindServer(f, IPV4);
    if (!error && !f.ended && await this.bindServer(f, IPV6) === 'EADDRINUSE') error = 'EADDRINUSE';
    if (error || f.ended) await this.closeServers(f);
    if (!error) return undefined;
    if (error === 'EADDRINUSE') return inUse;
    if (error === 'EACCES') return `Port ${port} needs administrator rights on this computer. Choose another with --local-port.`;
    return `Could not listen on port ${port} on this computer (${error}).`;
  }

  private occupied(f: Forward, host: string): Promise<boolean> {
    return new Promise(resolve => {
      const socket = connect({ host, port: f.localPort });
      const done = (used: boolean) => {
        cancel();
        f.checks.delete(stop);
        socket.destroy();
        resolve(used);
      };
      const stop = () => done(false);
      const cancel = this.timing.setTimer(() => done(true), CHECK_MS);
      f.checks.add(stop);
      socket.once('connect', () => done(!reachedItself(socket)));
      socket.on('error', stop);
    });
  }

  /** Resolves with the error code when it cannot listen. */
  private bindServer(f: Forward, host: string): Promise<string | undefined> {
    return new Promise(resolve => {
      const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => { void this.connection(f, socket); });
      // Stays for the life of the listener: a failed accept must not take the bridge down.
      server.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'unknown error'));
      server.listen({ host, port: f.localPort, ipv6Only: true }, () => {
        this.servers.set(server, f.localPort);
        f.servers.push(server);
        resolve(undefined);
      });
    });
  }

  // The file.

  private save(): Promise<void> {
    const saving = this.filing.then(() => this.write());
    this.filing = saving.catch(ignore);
    return saving;
  }

  private async write(): Promise<void> {
    const forwards = [...this.forwards.values()].map(f => ({
      id: f.id, localPort: f.localPort, bridgeId: f.bridgeId, bridge: this.name(f), remotePort: f.remotePort,
      ...(f.state === 'removed' ? { removed: true } : {}),
    }));
    const temporary = `${this.o.file}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.o.file), { recursive: true, mode: 0o700 });
      await writeFile(temporary, `${JSON.stringify({ version: 1, forwards })}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.o.file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(ignore);
      throw error;
    }
  }

  /** Resolves with the saved forwards that should listen, once all are listed. Never rejects. */
  private load(): Promise<Forward[]> {
    return this.loading ??= this.readSaved();
  }

  private async readSaved(): Promise<Forward[]> {
    let entries: unknown[];
    try {
      const text = await readFile(this.o.file, 'utf8');
      const saved = record(JSON.parse(text), ['version', 'forwards']);
      if (saved?.version !== 1 || !Array.isArray(saved.forwards)) throw Error('Invalid file');
      entries = saved.forwards;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log('Could not read the saved forwards. Starting without them.');
      return [];
    }
    const restored: Forward[] = [];
    let changed = false;
    for (const entry of entries) {
      if (this.stopped || this.forwards.size >= this.limit.forwards) break;
      const v = record(entry, ['id', 'localPort', 'bridgeId', 'bridge', 'remotePort'], ['removed']);
      if (!v || typeof v.id !== 'string' || !/^[0-9a-f]{8}$/.test(v.id) || this.forwards.has(v.id) || !isPort(v.localPort)
        || !isPort(v.remotePort) || typeof v.bridgeId !== 'string' || !v.bridgeId || typeof v.bridge !== 'string'
        || ('removed' in v && v.removed !== true)) continue;
      const removed = v.removed === true || this.bridgeName(v.bridgeId) === null;
      const f = this.forward({
        id: v.id, localPort: v.localPort, bridgeId: v.bridgeId, bridge: v.bridge || v.bridgeId, remotePort: v.remotePort,
      }, removed ? 'removed' : 'error', removed ? undefined : 'Not listening yet.');
      if (removed) f.detail = gone(this.name(f));
      changed ||= removed && !v.removed;
      this.forwards.set(f.id, f);
      if (!removed) restored.push(f);
    }
    if (changed) await this.save().catch(() => this.log('Could not save the forwards.'));
    return restored;
  }

  // Streams.

  private stream(id: string, port: number, forward?: Forward, serves = false): Stream {
    const s: Stream = {
      id, port, forward, serves, open: false, closed: false, pending: 0, out: new Window(), queue: new Fifo(), sending: false, ended: false,
      finSent: false, in: new Window(), incoming: new Fifo(), blocked: false, writing: 0, finReceived: false, socketClosed: false,
      owed: 0, owedFrames: 0, credit: 0,
    };
    this.slots.add(s);
    return s;
  }

  private full(link: { endpointId: string; channel: string }): boolean {
    if (this.slots.size >= this.limit.streams) return true;
    return this.onLink(link) >= this.limit.streamsPerLink;
  }

  private onLink(link: { endpointId: string; channel: string }): number {
    let n = 0;
    for (const s of this.slots) if (s.link?.endpointId === link.endpointId && s.link.channel === link.channel) n++;
    return n;
  }

  private bind(s: Stream, link: { endpointId: string; channel: string }): void {
    s.release = this.o.links.hold(link.channel);
    s.link = link;
    this.streams.set(s.id, s);
  }

  private alive(s: Stream): boolean {
    return !!s.link && this.isOpen(s.link);
  }

  /** A link the adapter fails on is as good as closed; closing a stream asks this, so it must not throw. */
  private isOpen(link: { endpointId: string; channel: string }): boolean {
    try { return this.o.links.isOpen(link.endpointId, link.channel); } catch { return false; }
  }

  /** A: one accepted local connection. */
  private async connection(f: Forward, socket: Socket): Promise<void> {
    socket.on('error', ignore);
    if (this.stopped || f.ended || this.slots.size >= this.limit.streams) {
      resetSocket(socket);
      if (!f.ended) this.fail(f, 'This computer has too many forwarded connections.');
      return;
    }
    const s = this.stream(randomUUID(), f.remotePort, f);
    this.attach(s, socket);
    // Fills Node's own small buffer without leaving the paused state: only a socket that reads notices a client's reset.
    socket.read(0);
    try {
      const link = usable(await this.connectTo(f));
      if (s.closed) return;
      if (this.onLink(link) >= this.limit.streamsPerLink) {
        return this.drop(s, false, `This computer has too many forwarded connections to ${this.name(f)}.`);
      }
      this.bind(s, link);
      const status = await this.open(s);
      if (status === 200 && f.state === 'listening') f.detail = undefined;
      if (s.closed || s.aborted) return;
      if (status === 200) this.start(s);
      else this.drop(s, !status, this.refusal(f, status));
    } catch (error) {
      this.drop(s, true, error instanceof Refusal ? error.message : lost(this.name(f)));
    }
  }

  private refusal(f: Forward, status: number): string {
    const name = this.name(f), port = f.remotePort;
    if (status === 502) return `Nothing listens on port ${port} on ${name}.`;
    if (status === 504) return `Port ${port} on ${name} did not answer.`;
    if (status === 403) return `${name} does not allow forwarding port ${port}.`;
    if (status === 429) return `${name} has too many open connections.`;
    return lost(name);
  }

  /** One connect() for all connections to a bridge that wait at the same time. */
  private connectTo(f: Forward): Promise<PortForwardLink | { error: string }> {
    const running = this.dials.get(f.bridgeId);
    if (running) return running;
    const dial = Promise.resolve().then(() => this.o.links.connect(f.bridgeId, 'on-demand')).finally(() => this.dials.delete(f.bridgeId));
    this.dials.set(f.bridgeId, dial);
    return dial;
  }

  /** Sends the open request and resolves with its status, or 0 when it failed or timed out. */
  private async open(s: Stream): Promise<number> {
    const { endpointId, channel } = s.link!;
    const body: PortForwardOpen = { type: 'open', streamId: s.id, port: s.port };
    s.pending++;
    const status = await this.call(this.timing.openMs, new AbortController(), async signal => {
      const reply = await this.o.links.request(endpointId, channel, body, signal);
      // The other end opened a connection for a stream that is over here: tell it.
      if (reply.status === 200 && (s.closed || s.aborted)) this.sendReset(s);
      return reply.status;
    });
    s.pending--;
    this.vacate(s);
    return status ?? 0;
  }

  /** B: checks an open request and connects to the port. */
  private async serve(link: { endpointId: string; channel: string }, body: unknown): Promise<number> {
    const v = record(body, ['type', 'streamId', 'port']);
    if (!v || v.type !== 'open' || typeof v.streamId !== 'string' || !uuid.test(v.streamId) || !isPort(v.port)) return 400;
    const port = v.port;
    if (this.stopped || !this.isOpen(link)) return 403;
    if (!this.o.enabled) {
      this.logServed(link.endpointId, port, 'Port forwarding is turned off on this computer.');
      return 403;
    }
    if (new Set(this.o.ownPorts()).has(port) || [...this.servers.values()].includes(port)) {
      this.logServed(link.endpointId, port, 'The bridge uses this port itself.');
      return 403;
    }
    if (this.streams.has(v.streamId)) return 409;
    if (this.full(link)) {
      this.logServed(link.endpointId, port, 'Too many open connections.');
      return 429;
    }
    const s = this.stream(v.streamId, port, undefined, true);
    let status: number;
    try {
      this.bind(s, link);
      status = await this.dial(s);
    } catch (error) {
      this.drop(s, false);
      throw error;
    }
    if (s.closed) return 502;
    if (status !== 200) {
      this.drop(s, false, status === 504 ? 'The port did not answer.' : 'Nothing listens on this port.');
      return status;
    }
    s.open = true;
    // The answer goes first; nothing may be sent before it.
    setImmediate(() => { if (!s.closed && !s.aborted) this.start(s); });
    return 200;
  }

  /** Connects a stream to its port on IPv4, or on IPv6 when IPv4 refuses. */
  private dial(s: Stream): Promise<200 | 502 | 504> {
    return new Promise(resolve => {
      const done = (status: 200 | 502 | 504) => {
        cancel();
        s.cancelDial = undefined;
        resolve(status);
      };
      const cancel = this.timing.setTimer(() => done(504), this.timing.connectMs);
      s.cancelDial = () => done(502);
      const attempt = (host: string) => {
        const socket = connect({ host, port: s.port, allowHalfOpen: true });
        s.socket = socket;
        const refused = (error?: NodeJS.ErrnoException) => {
          socket.destroy();
          if (s.closed || s.socket !== socket || !s.cancelDial) return;
          if (host === IPV4 && (!error || error.code === 'ECONNREFUSED')) attempt(IPV6);
          else done(502);
        };
        socket.on('error', refused);
        socket.once('connect', () => {
          if (s.closed || !s.cancelDial) return;
          if (reachedItself(socket)) return refused();
          socket.off('error', refused);
          socket.on('error', ignore);
          this.attach(s, socket);
          done(200);
        });
      };
      attempt(IPV4);
    });
  }

  /** Wires a connected socket to its stream, paused. Errors are followed by 'close', which acts on them. */
  private attach(s: Stream, socket: Socket): void {
    s.socket = socket;
    socket.pause();
    socket.setNoDelay(true);
    socket.setKeepAlive(true, this.timing.keepAliveMs);
    const take = (chunk: Buffer) => {
      for (let i = 0; i < chunk.length; i += PORT_FORWARD_MAX_PAYLOAD) s.queue.push(chunk.subarray(i, i + PORT_FORWARD_MAX_PAYLOAD));
    };
    socket.on('data', (chunk: Buffer) => {
      if (s.closed || s.aborted) return;
      take(chunk);
      void this.pump(s);
      // Whatever could not be handed to send() at once waits; pump() resumes the socket when it is gone.
      if (s.queue.length) socket.pause();
    });
    socket.on('end', () => {
      s.ended = true;
      void this.pump(s);
    });
    socket.on('drain', () => {
      s.blocked = false;
      this.flush(s);
    });
    socket.on('close', hadError => {
      if (s.closed) return;
      if (!hadError && !s.aborted && s.ended && s.finReceived && socket.writableFinished) {
        s.socketClosed = true;
        return this.finish(s);
      }
      if (!s.open || s.aborted) return this.drop(s, true);
      // A paused socket that dies emits no more 'data', but still returns what Node had read from it.
      for (let chunk = socket.read() as Buffer | null; chunk; chunk = socket.read() as Buffer | null) take(chunk);
      s.incoming.clear();
      this.abort(s, 'here');
      void this.pump(s);
    });
  }

  private start(s: Stream): void {
    s.open = true;
    this.flush(s);
    this.resume(s);
    void this.pump(s);
  }

  /** Never on a failed socket: Node would discard what it had read, which 'close' still has to pass on. */
  private resume(s: Stream): void {
    if (s.socket && !s.socket.destroyed && !s.socket.errored) s.socket.resume();
  }

  /** Starts the one flush an aborted stream gets. When its time is up the stream ends with whatever is left. */
  private abort(s: Stream, end: 'here' | 'there'): void {
    s.aborted = end;
    this.cancelCredits(s);
    s.cancelFlush = this.timing.setTimer(() => this.drop(s, true), this.timing.flushMs);
  }

  private cancelCredits(s: Stream): void {
    s.cancelCredit?.();
    s.cancelCredit = undefined;
    s.credit = 0;
  }

  /** Acts on one frame for this stream; false if the other end broke the protocol. */
  private accept(s: Stream, frame: Buffer): boolean {
    if (s.aborted === 'there') return true;
    if (frame.length < HEADER || frame.length > PORT_FORWARD_MAX_FRAME) return false;
    const kind = frame[16], payload = frame.subarray(HEADER);
    if (kind === RESET && !payload.length) {
      if (s.aborted || !s.socket || s.socket.destroyed || (s.serves && !s.open)) this.drop(s, false);
      else {
        s.socket.pause();
        s.queue.clear();
        this.abort(s, 'there');
        this.flush(s);
      }
      return true;
    }
    if (s.serves && !s.open) return false;
    if (kind === DATA && payload.length && !s.finReceived && s.in.fits(payload.length)) {
      s.in.add(payload.length);
      if (s.forward) s.forward.bytesReceived += payload.length;
      if (!s.aborted) s.incoming.push(Buffer.from(payload));
      this.flush(s);
      return true;
    }
    if (kind === CREDIT && payload.length === 4 && s.out.credit(payload.readUInt32BE())) {
      void this.pump(s);
      return true;
    }
    if (kind === FIN && !payload.length && !s.finReceived) {
      s.finReceived = true;
      // The other end sends no more DATA, so it needs no more CREDIT.
      this.cancelCredits(s);
      this.flush(s);
      return true;
    }
    return false;
  }

  /** Writes received DATA to the socket for as long as it takes more, then ends it after FIN, or resets it after RESET. */
  private flush(s: Stream): void {
    const socket = s.socket;
    if (!socket || s.closed || s.aborted === 'here' || (!s.open && !s.aborted)) return;
    while (s.incoming.length && !s.blocked) {
      const payload = s.incoming.shift()!;
      s.writing++;
      s.blocked = !socket.write(payload, error => {
        s.writing--;
        if (!error) this.accepted(s, payload.length);
      });
    }
    if (s.finReceived && !s.incoming.length && !socket.writableEnded) socket.end();
    if (s.aborted && !s.incoming.length && !s.writing) this.drop(s, false);
  }

  /** The socket took a payload: its CREDIT is due at a batch limit, or shortly. */
  private accepted(s: Stream, size: number): void {
    if (s.aborted) return this.flush(s);
    if (s.closed || s.finReceived) return;
    s.owed += size;
    s.owedFrames++;
    const due = () => {
      s.cancelCredit?.();
      s.cancelCredit = undefined;
      s.credit += s.owed;
      s.owed = 0;
      s.owedFrames = 0;
      void this.pump(s);
    };
    if (s.owed >= PORT_FORWARD_CREDIT_BATCH || s.owedFrames >= PORT_FORWARD_CREDIT_FRAMES) due();
    else s.cancelCredit ??= this.timing.setTimer(due, this.timing.creditIdleMs);
  }

  /** Sends whatever may go now, one send() at a time. */
  private async pump(s: Stream): Promise<void> {
    if (s.sending || !s.open) return;
    s.sending = true;
    while (!s.closed) {
      if (!this.alive(s)) {
        this.dropLost(s);
        break;
      }
      const frame = this.next(s);
      if (!frame) {
        if (s.aborted === 'here' && !s.queue.length) this.drop(s, true);
        break;
      }
      const controller = new AbortController();
      s.abortSend = () => controller.abort();
      const sent = await this.send(s, frame, controller);
      s.abortSend = undefined;
      if (!sent) this.drop(s, true, s.forward ? lost(this.name(s.forward)) : 'The connection was lost.');
      else if (frame[16] === FIN) {
        s.finSent = true;
        this.finish(s);
      }
    }
    s.sending = false;
  }

  /** Takes the next frame, and accounts for it as sent: CREDIT, then DATA the window allows, then FIN. */
  private next(s: Stream): Buffer | undefined {
    if (s.credit) {
      const payload = Buffer.allocUnsafe(4);
      payload.writeUInt32BE(s.credit);
      s.in.credit(s.credit);
      s.credit = 0;
      return encode(s.id, CREDIT, payload);
    }
    const data = s.queue.peek();
    if (data) {
      if (!s.out.fits(data.length)) return undefined;
      s.queue.shift();
      s.out.add(data.length);
      if (s.forward) s.forward.bytesSent += data.length;
      if (!s.queue.length) this.resume(s);
      return encode(s.id, DATA, data);
    }
    return s.ended && !s.finSent && !s.aborted ? encode(s.id, FIN) : undefined;
  }

  private async send(s: Stream, frame: Buffer, controller: AbortController): Promise<boolean> {
    const { endpointId, channel } = s.link!;
    return await this.call(this.timing.sendMs, controller, async signal => {
      await this.o.links.send(endpointId, channel, frame, signal);
      return true;
    }) ?? false;
  }

  /** Resolves with the result, or undefined once it failed, timed out or was aborted, whichever comes first. */
  private call<T>(ms: number, controller: AbortController, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    return new Promise(resolve => {
      if (this.stopped) {
        // The last RESETs of a shutdown are handed over without waiting for them.
        run(controller.signal).catch(ignore);
        return resolve(undefined);
      }
      const cancel = this.timing.setTimer(() => controller.abort(), ms);
      this.calls.add(controller);
      const done = (value?: T) => {
        cancel();
        this.calls.delete(controller);
        resolve(value);
      };
      controller.signal.addEventListener('abort', () => done(), { once: true });
      run(controller.signal).then(done, () => done());
    });
  }

  private sendReset(s: Stream): void {
    if (!this.alive(s)) return;
    s.pending++;
    void this.send(s, encode(s.id, RESET), new AbortController()).then(() => {
      s.pending--;
      this.vacate(s);
    });
  }

  /** Both directions ended and the socket closed: nothing is left to tell the other end. */
  private finish(s: Stream): void {
    if (s.finSent && s.finReceived && s.socketClosed) this.drop(s, false);
  }

  private dropLost(s: Stream): void {
    this.drop(s, false, s.forward ? lost(this.name(s.forward)) : 'The connection was lost.');
  }

  /** The only way a stream closes. `reset` tells the other end; `why` is for the user and the log. */
  private drop(s: Stream, reset: boolean, why?: string): void {
    if (s.closed) return;
    s.closed = true;
    if (this.streams.get(s.id) === s) this.streams.delete(s.id);
    s.cancelDial?.();
    s.cancelCredit?.();
    s.cancelFlush?.();
    s.abortSend?.();
    s.queue.clear();
    s.incoming.clear();
    if (s.socket) resetSocket(s.socket);
    s.release?.();
    // Until its 200 the serving end sends nothing: the answer itself tells the other end. A RESET is never answered with one.
    if (reset && s.aborted !== 'there' && (s.open || !s.serves)) this.sendReset(s);
    if (why && s.forward) this.fail(s.forward, why);
    else if (why && s.serves && s.link) this.logServed(s.link.endpointId, s.port, why);
    this.vacate(s);
  }

  private vacate(s: Stream): void {
    if (s.closed && !s.pending) this.slots.delete(s);
  }

  // Failures and the log.

  /** Records why the latest connection of a forward failed. */
  private fail(f: Forward, why: string): void {
    if (this.stopped || f.ended) return;
    f.detail = why;
    this.logForward(f, why);
  }

  private logForward(f: Forward, why: string): void {
    if (f.logged.has(why) || f.logged.size >= MAX_LOG_LINES) return;
    f.logged.add(why);
    this.log(`${f.bridge} port ${f.remotePort}: ${why}`);
  }

  private logServed(endpointId: string, port: number, why: string): void {
    const key = `${endpointId}\n${port}\n${why}`;
    if (this.served.has(key) || this.served.size >= MAX_LOG_LINES) return;
    this.served.add(key);
    this.log(`${endpointId} port ${port}: ${why}`);
  }

  private log(text: string): void {
    const line = `[Forward] ${text}`.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?');
    if (this.o.log) this.o.log(line);
    else console.log(line);
  }
}
