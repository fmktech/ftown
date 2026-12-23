import { randomUUID } from 'node:crypto';
import type { LinkDataChannel } from './peer-link.js';

export { PEER_FORWARD_PATH } from './protocol/peer-routing.js';
/** Unacknowledged DATA payload bytes allowed per direction. */
export const PEER_FORWARD_WINDOW = 2 * 1024 * 1024;
/** Unacknowledged DATA frames allowed per direction, beside the byte window. */
export const PEER_FORWARD_MAX_UNCREDITED_FRAMES = 1024;
/** Largest whole frame on an outer link: 16-byte id, kind, payload. */
export const PEER_FORWARD_MAX_FRAME = 60 * 1024;
/** The receiver returns CREDIT once this many bytes, or this many frames, were delivered. */
export const PEER_FORWARD_CREDIT_BATCH = 256 * 1024;
export const PEER_FORWARD_CREDIT_FRAMES = 256;

const HEADER = 17;
const DATA = 0, CREDIT = 1, CLOSE = 2;
/**
 * Unsettled CLOSE sends per outer link for tunnels that never became active; further ones are dropped, as the other
 * end's timers clean up. An established tunnel always sends its CLOSE.
 */
const MAX_CLOSING_PER_LINK = 16;
/** Local bytes a sender may hold, waiting for credit or in flight, before the tunnel is closed. */
const LOCAL_QUEUE_LIMIT = 8 * 1024 * 1024;
/** request() result for a setup that timed out. */
const SETUP_TIMEOUT = -1;

export type ForwardRequest =
  | { type: 'open'; tunnelId: string; to: string }
  | { type: 'accept'; tunnelId: string; from: string };

/** Outer links, implemented over PeerLinks in the bridge and by a fake in tests. */
export interface OuterLinks {
  /** Channel name of the preferred open, pinned, NON-forwarded link to this endpoint; null if none. Only for choosing a channel. */
  physical(endpointId: string): string | null;
  /** That exact link is open, pinned and not forwarded. */
  isPhysical(endpointId: string, channel: string): boolean;
  send(endpointId: string, channel: string, frame: Buffer, signal: AbortSignal): Promise<void>;
  /** Sends a setup request on exactly that physical link; rejects if that link is gone. Never on the relay or a forwarded link. */
  request(endpointId: string, channel: string, body: ForwardRequest, signal: AbortSignal): Promise<{ status: number }>;
  /** Current roster members with role bridge that are not revoked. */
  isBridge(endpointId: string): boolean;
}

export interface PeerForwardTimings {
  setupMs: number;
  sendMs: number;
  tlsOpenMs: number;
  idleMs: number;
  creditIdleMs: number;
  setTimer(cb: () => void, delayMs: number): () => void;
}

export interface PeerForwardLimits {
  carried: number;
  perPair: number;
  perSource: number;
  ends: number;
}

interface Options {
  selfEndpointId: string;
  links: OuterLinks;
  enabled: boolean;
  adopt(peerEndpointId: string, tunnelId: string, raw: LinkDataChannel, server: boolean, viaEndpointId: string): boolean;
  timings?: Partial<PeerForwardTimings>;
  limits?: Partial<PeerForwardLimits>;
  now?: () => number;
}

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
  get credited(): number { return this.covered; }
  fits(size: number): boolean {
    return this.bytes + size <= PEER_FORWARD_WINDOW && this.frames < PEER_FORWARD_MAX_UNCREDITED_FRAMES;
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

interface Leg {
  id: string;
  channel: string;
  queue: Fifo<{ frame: Buffer; size: number }>;
  /** Pending CREDIT for this leg; later ones are summed into it. */
  credit: number;
  ready?: (size: number) => boolean;
  handed: (size: number) => void;
  creditHanded?: (amount: number) => void;
  running: boolean;
  cancelSend?: () => void;
}

interface Raw extends LinkDataChannel {
  deliver(data: Buffer): void;
  finish(): void;
}

interface Slot { a: string; b: string }

interface Tunnel {
  id: string;
  a: string;
  b: string;
  legs: Leg[];
  carried: boolean;
  active: boolean;
  closed: boolean;
  /** Ends: [outgoing, incoming]. C: per direction, DATA arriving on leg i. */
  windows: [Window, Window];
  /** C: cumulative DATA bytes from leg i handed to send() on the other leg. */
  handed: [number, number];
  abort: AbortController;
  slot?: Slot;
  setupSettled: boolean;
  /** Settles the setup and aborts its request; only for the setup timeout and close(). */
  abortSetup?: () => void;
  cancelTls?: () => void;
  cancelIdle?: () => void;
  last: number;
  raw?: Raw;
  opened: boolean;
  resolveOpen?: (opened: boolean) => void;
  done: Promise<void>;
  doneResolve: () => void;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const timer = (cb: () => void, ms: number) => {
  const t = setTimeout(cb, ms);
  t.unref();
  return () => clearTimeout(t);
};
const defaultLimits: PeerForwardLimits = { carried: 8, perPair: 2, perSource: 4, ends: 8 };

function encode(id: string, kind: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from(id.replaceAll('-', ''), 'hex'), Buffer.from([kind]), payload]);
}

function idOf(b: Buffer): string {
  const s = b.subarray(0, 16).toString('hex');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

export class PeerForwarder {
  private readonly ts = new Map<string, Tunnel>();
  /** Tunnels whose setup request has not settled, by id; their ids stay taken. */
  private readonly setups = new Map<string, Tunnel>();
  /** C's carried slots; each is held until its tunnel closed and its setup settled. */
  private readonly slots = new Set<Slot>();
  /** Unsettled CLOSE sends per outer link. */
  private readonly closing = new Map<string, number>();
  private readonly timing: PeerForwardTimings;
  private readonly limit: PeerForwardLimits;
  private readonly now: () => number;
  private stopped = false;

  constructor(private readonly o: Options) {
    this.timing = {
      setupMs: 5000, sendMs: 20000, tlsOpenMs: 10000, idleMs: 15 * 60 * 1000, creditIdleMs: 0, setTimer: timer, ...o.timings,
    };
    this.limit = { ...defaultLimits, ...o.limits };
    for (const k of ['carried', 'perPair', 'perSource', 'ends'] as const) {
      if (!Number.isInteger(this.limit[k]) || this.limit[k] < 0 || this.limit[k] > defaultLimits[k]) throw Error('Invalid limit');
    }
    for (const k of ['setupMs', 'sendMs', 'tlsOpenMs', 'idleMs', 'creditIdleMs'] as const) {
      if (!Number.isFinite(this.timing[k]) || this.timing[k] < 0) throw Error('Invalid timing');
    }
    this.now = o.now ?? Date.now;
  }

  async dial(peerEndpointId: string, via: readonly string[], signal: AbortSignal): Promise<boolean> {
    const self = this.o.selfEndpointId;
    try {
      if (signal.aborted || !this.valid(self, peerEndpointId) || peerEndpointId === self) return false;
      const seen = new Set<string>();
      let tried = 0;
      for (const v of via) {
        if (seen.has(v)) continue;
        seen.add(v);
        if (v === peerEndpointId || v === self || !this.valid(v)) continue;
        const channel = this.o.links.physical(v);
        if (!channel) continue;
        if (++tried > 3 || signal.aborted || this.stopped || this.ends() >= this.limit.ends) break;
        if (await this.attempt(peerEndpointId, v, channel, signal)) return true;
      }
    } catch { /* A failed attempt is a refusal. */ }
    return false;
  }

  async handle(sourceEndpointId: string, channel: string, body: unknown): Promise<{ status: number }> {
    const source = sourceEndpointId, self = this.o.selfEndpointId;
    try {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400 };
      const v = body as Record<string, unknown>;
      if ((v.type !== 'open' && v.type !== 'accept')
        || Object.keys(v).sort().join(',') !== (v.type === 'open' ? 'to,tunnelId,type' : 'from,tunnelId,type')
        || typeof v.tunnelId !== 'string' || !uuid.test(v.tunnelId)) return { status: 400 };
      const remote = v.type === 'open' ? v.to : v.from;
      if (typeof remote !== 'string' || !remote || !source || !channel) return { status: 400 };
      if (!this.valid(self, source, remote) || source === self || remote === source || remote === self
        || !this.o.links.isPhysical(source, channel) || (v.type === 'open' && !this.o.enabled)) return { status: 403 };
      if (this.ts.has(v.tunnelId) || this.setups.has(v.tunnelId)) return { status: 409 };
      if (v.type === 'accept') return { status: this.accept(v.tunnelId, remote, source, channel) };
      return { status: await this.carry(v.tunnelId, source, channel, remote) };
    } catch {
      return { status: 403 };
    }
  }

  /** Called from the adopted secure channel's onOpen on both ends; dial() resolves true only after it. */
  tlsOpened(tunnelId: string): void {
    const t = this.ts.get(tunnelId);
    if (!t || t.carried || t.closed || t.opened) return;
    t.opened = true;
    t.cancelTls?.();
    t.cancelTls = undefined;
    t.resolveOpen?.(true);
    t.resolveOpen = undefined;
  }

  receive(sourceEndpointId: string, channel: string, b: Buffer): boolean {
    if (!Buffer.isBuffer(b) || b.length < 16) return false;
    const t = this.ts.get(idOf(b));
    if (!t) return false;
    const i = t.legs.findIndex(l => l.id === sourceEndpointId && l.channel === channel);
    if (i < 0) return true;
    if (!this.alive(t)) {
      this.destroy(t, 'link changed');
      return true;
    }
    if (b.length < HEADER || b.length > PEER_FORWARD_MAX_FRAME) {
      this.destroy(t, 'invalid frame');
      return true;
    }
    const kind = b[16], p = b.subarray(HEADER);
    if (kind === CLOSE && !p.length) {
      this.destroy(t, 'remote closed', t.legs[i]);
      return true;
    }
    if (kind === DATA && p.length) {
      // Nothing may be sent before setup completes; early DATA is a protocol violation.
      if (!t.active) this.destroy(t, 'early data');
      else if (!t.carried) t.raw?.deliver(Buffer.from(p));
      else if (!t.windows[i].fits(p.length)) this.destroy(t, 'window exceeded');
      else {
        t.windows[i].add(p.length);
        t.last = this.now();
        this.sendData(t, t.legs[1 - i], Buffer.from(b), p.length);
      }
      return true;
    }
    if (kind === CREDIT && p.length === 4) {
      const n = p.readUInt32BE();
      if (n > 0 && n <= PEER_FORWARD_WINDOW) {
        if (t.carried) {
          // CREDIT from leg i acknowledges DATA that arrived on the other leg, and only bytes already handed to send().
          const d = 1 - i, w = t.windows[d];
          if (n <= t.handed[d] - w.credited && w.credit(n)) {
            this.sendCredit(t, t.legs[d], n);
            return true;
          }
        } else if (t.windows[0].credit(n)) {
          this.pump(t, t.legs[0]);
          return true;
        }
      }
    }
    this.destroy(t, 'invalid frame');
    return true;
  }

  outerClosed(endpointId: string, channel: string): void {
    for (const t of [...this.ts.values()]) {
      const leg = t.legs.find(l => l.id === endpointId && l.channel === channel);
      if (leg) this.destroy(t, 'outer closed', leg);
    }
  }

  /** Closes tunnels whose ends are no longer bridges, or whose outer links went away. */
  rosterChanged(): void {
    for (const t of [...this.ts.values()]) if (!this.alive(t)) this.destroy(t, 'roster changed');
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of [...this.ts.values()]) this.destroy(t, 'shutdown');
    for (const t of [...this.setups.values()]) t.abortSetup?.();
    this.slots.clear();
  }

  private async attempt(peer: string, via: string, channel: string, signal: AbortSignal): Promise<boolean> {
    const t = this.create(randomUUID(), this.o.selfEndpointId, peer, [this.leg(via, channel)], false);
    const abort = () => this.destroy(t, 'aborted');
    signal.addEventListener('abort', abort, { once: true });
    try {
      const status = await this.request(t, via, { type: 'open', tunnelId: t.id, to: peer });
      if (status !== 200 || !this.alive(t) || signal.aborted) {
        this.destroy(t, 'setup failed');
        return false;
      }
      t.active = true;
      t.raw = this.raw(t);
      let adopted = false;
      try { adopted = this.o.adopt(peer, t.id, t.raw, false, via); } catch { /* Refused. */ }
      if (!adopted || t.closed) {
        this.destroy(t, 'adopt refused');
        return false;
      }
      const opened = await new Promise<boolean>(resolve => {
        if (t.opened) return resolve(true);
        if (t.closed) return resolve(false);
        t.resolveOpen = resolve;
        t.cancelTls = this.timing.setTimer(() => this.destroy(t, 'TLS timeout'), this.timing.tlsOpenMs);
      });
      if (opened && this.alive(t) && !signal.aborted) return true;
      this.destroy(t, 'TLS failed');
      return false;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  /** B: creates the server end for a tunnel C carries from `from`. */
  private accept(id: string, from: string, via: string, channel: string): number {
    if (this.ends() >= this.limit.ends) return 429;
    const t = this.create(id, from, this.o.selfEndpointId, [this.leg(via, channel)], false);
    t.active = true;
    t.raw = this.raw(t);
    let adopted = false;
    try { adopted = this.o.adopt(from, id, t.raw, true, via); } catch { /* Refused. */ }
    if (!adopted || !this.alive(t)) {
      this.destroy(t, 'adopt refused');
      return 403;
    }
    if (!t.opened) t.cancelTls = this.timing.setTimer(() => this.destroy(t, 'TLS timeout'), this.timing.tlsOpenMs);
    return 200;
  }

  /** C: reserves a slot, asks the target to accept, and registers the tunnel only on its 200. */
  private async carry(id: string, source: string, channel: string, to: string): Promise<number> {
    const target = this.o.links.physical(to);
    if (!target) return 404;
    const slots = [...this.slots];
    if (slots.length >= this.limit.carried
      || slots.filter(s => (s.a === source && s.b === to) || (s.a === to && s.b === source)).length >= this.limit.perPair
      || slots.filter(s => s.a === source).length >= this.limit.perSource) return 429;
    const slot: Slot = { a: source, b: to };
    this.slots.add(slot);
    const t = this.create(id, source, to, [this.leg(source, channel), this.leg(to, target)], true);
    t.slot = slot;
    t.legs[0].handed = size => { t.handed[1] += size; };
    t.legs[1].handed = size => { t.handed[0] += size; };
    const status = await this.request(t, to, { type: 'accept', tunnelId: id, from: source });
    if (status !== 200 || !this.alive(t)) {
      this.destroy(t, 'setup failed');
      return status === SETUP_TIMEOUT ? 504 : 502;
    }
    t.active = true;
    this.idle(t);
    return 200;
  }

  private valid(...ids: string[]): boolean {
    return !this.stopped && ids.every(id => !!id && this.o.links.isBridge(id));
  }

  private alive(t: Tunnel): boolean {
    return !t.closed && this.valid(this.o.selfEndpointId, t.a, t.b, ...t.legs.map(l => l.id))
      && t.legs.every(l => this.o.links.isPhysical(l.id, l.channel));
  }

  private ends(): number {
    let n = 0;
    for (const t of this.ts.values()) if (!t.carried) n++;
    return n;
  }

  private leg(id: string, channel: string): Leg {
    return { id, channel, queue: new Fifo(), credit: 0, handed: () => {}, running: false };
  }

  private create(id: string, a: string, b: string, legs: Leg[], carried: boolean): Tunnel {
    let doneResolve!: () => void;
    const done = new Promise<void>(resolve => { doneResolve = resolve; });
    const t: Tunnel = {
      id, a, b, legs, carried, active: false, closed: false, windows: [new Window(), new Window()], handed: [0, 0],
      abort: new AbortController(), setupSettled: false, last: this.now(), opened: false, done, doneResolve,
    };
    this.ts.set(id, t);
    return t;
  }

  /**
   * Sends one setup request on the link its leg is bound to. Resolves with its status, SETUP_TIMEOUT, or 0 when it
   * failed or the tunnel closed. The setup stays unsettled, holding C's slot and the id, until the request settles or
   * times out. The request has its own signal: CLOSE during setup must not end it early, or C would free the slot
   * while the target still works on it.
   */
  private request(t: Tunnel, to: string, body: ForwardRequest): Promise<number> {
    const leg = t.legs.find(l => l.id === to)!;
    const controller = new AbortController();
    return new Promise<number>(resolve => {
      let answered = false;
      const answer = (status: number) => {
        if (answered) return;
        answered = true;
        resolve(status);
      };
      const cancel = this.timing.setTimer(() => {
        settle();
        this.destroy(t, 'setup timeout');
        answer(SETUP_TIMEOUT);
        controller.abort();
      }, this.timing.setupMs);
      const settle = () => {
        if (t.setupSettled) return;
        t.setupSettled = true;
        cancel();
        if (this.setups.get(t.id) === t) this.setups.delete(t.id);
        this.release(t);
      };
      t.abortSetup = () => {
        settle();
        controller.abort();
      };
      this.setups.set(t.id, t);
      void t.done.then(() => answer(0));
      void Promise.resolve().then(() => this.o.links.request(to, leg.channel, body, controller.signal)).then(result => {
        settle();
        const status = result && typeof result.status === 'number' ? result.status : 0;
        // The other side created state for a tunnel that is gone here: tell it.
        if (status === 200 && t.closed && this.o.links.isPhysical(leg.id, leg.channel)) this.sendClose(t.id, leg, true);
        answer(status);
      }, () => {
        settle();
        answer(0);
      });
    });
  }

  private release(t: Tunnel): void {
    if (!t.slot || !t.closed || !t.setupSettled) return;
    this.slots.delete(t.slot);
    t.slot = undefined;
  }

  private sendData(t: Tunnel, leg: Leg, frame: Buffer, size: number): void {
    if (t.closed) return;
    leg.queue.push({ frame, size });
    this.pump(t, leg);
  }

  private sendCredit(t: Tunnel, leg: Leg, amount: number): void {
    if (t.closed) return;
    if (leg.credit + amount > PEER_FORWARD_WINDOW) {
      this.destroy(t, 'credit overflow');
      return;
    }
    leg.credit += amount;
    this.pump(t, leg);
  }

  /** One send() in flight per leg; pending CREDIT goes ahead of queued DATA. */
  private pump(t: Tunnel, leg: Leg): void {
    if (t.closed || leg.running) return;
    leg.running = true;
    void (async () => {
      try {
        while (!t.closed) {
          let frame: Buffer;
          if (leg.credit) {
            if (!this.alive(t)) {
              this.destroy(t, 'link changed');
              break;
            }
            const amount = leg.credit;
            leg.credit = 0;
            const payload = Buffer.allocUnsafe(4);
            payload.writeUInt32BE(amount);
            frame = encode(t.id, CREDIT, payload);
            leg.creditHanded?.(amount);
          } else {
            const item = leg.queue.peek();
            if (!item || (leg.ready && !leg.ready(item.size))) break;
            if (!this.alive(t)) {
              this.destroy(t, 'link changed');
              break;
            }
            leg.queue.shift();
            frame = item.frame;
            leg.handed(item.size);
          }
          if (!(await this.transmit(t, leg, frame))) break;
        }
      } catch {
        if (!t.closed) this.destroy(t, 'send failed');
      } finally {
        leg.running = false;
      }
    })();
  }

  /** Resolves true once send() settles, false if the tunnel closed first; a rejected send() throws. */
  private async transmit(t: Tunnel, leg: Leg, frame: Buffer): Promise<boolean> {
    const cancel = this.timing.setTimer(() => this.destroy(t, 'send timeout'), this.timing.sendMs);
    leg.cancelSend = cancel;
    let onAbort!: () => void;
    const aborted = new Promise<boolean>(resolve => { onAbort = () => resolve(false); });
    t.abort.signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (t.abort.signal.aborted) return false;
      const sending = Promise.resolve(this.o.links.send(leg.id, leg.channel, frame, t.abort.signal));
      return await Promise.race([sending.then(() => true), aborted]);
    } finally {
      cancel();
      if (leg.cancelSend === cancel) leg.cancelSend = undefined;
      t.abort.signal.removeEventListener('abort', onAbort);
    }
  }

  private sendClose(id: string, leg: Leg, capped: boolean): void {
    const key = `${leg.id}\n${leg.channel}`;
    const pending = this.closing.get(key) ?? 0;
    if (capped && pending >= MAX_CLOSING_PER_LINK) return;
    this.closing.set(key, pending + 1);
    const controller = new AbortController();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      cancel();
      const left = (this.closing.get(key) ?? 1) - 1;
      if (left > 0) this.closing.set(key, left);
      else this.closing.delete(key);
    };
    const cancel = this.timing.setTimer(() => {
      controller.abort();
      finish();
    }, this.timing.sendMs);
    try {
      void Promise.resolve(this.o.links.send(leg.id, leg.channel, encode(id, CLOSE), controller.signal)).then(finish, finish);
    } catch {
      finish();
    }
  }

  /** CLOSE is an abort: queued DATA and CREDIT are dropped, then CLOSE goes on every other live leg. */
  private destroy(t: Tunnel, why: string, except?: Leg): void {
    if (t.closed) return;
    t.closed = true;
    if (this.ts.get(t.id) === t) this.ts.delete(t.id);
    t.abort.abort();
    t.cancelTls?.();
    t.cancelIdle?.();
    t.resolveOpen?.(false);
    t.doneResolve();
    for (const l of t.legs) {
      l.cancelSend?.();
      l.cancelSend = undefined;
      l.queue.clear();
      l.credit = 0;
    }
    t.raw?.finish();
    for (const l of t.legs) if (l !== except && this.o.links.isPhysical(l.id, l.channel)) this.sendClose(t.id, l, !t.active);
    this.release(t);
    // The caller of dial() reports a setup that failed, at its own pace.
    if (t.opened || t.carried || t.a !== this.o.selfEndpointId) console.log(`[Peers] Forward ${t.a} ${t.b} closed: ${why}`);
  }

  /** C closes a carried tunnel after idleMs without DATA in either direction; CREDIT does not extend it. */
  private idle(t: Tunnel): void {
    t.cancelIdle = this.timing.setTimer(() => {
      if (t.closed) return;
      if (this.now() - t.last >= this.timing.idleMs) this.destroy(t, 'idle timeout');
      else this.idle(t);
    }, Math.max(0, this.timing.idleMs - (this.now() - t.last)));
  }

  /** The virtual channel an end hands to adopt(). One message is one DATA frame. */
  private raw(t: Tunnel): Raw {
    const leg = t.legs[0], [out, inbound] = t.windows;
    let closed = false;
    let onOpen: (() => void) | undefined;
    let onClosed: (() => void) | undefined;
    let onMessage: ((message: string | Buffer | ArrayBuffer) => void) | undefined;
    let queued = 0;
    const incoming = new Fifo<Buffer>();
    let returned = 0, returnedFrames = 0;
    let delivering = false;
    let cancelCredit: (() => void) | undefined;
    // The sender waits at either limit; bytes count as outstanding once handed to send().
    leg.ready = size => out.fits(size);
    leg.handed = size => {
      queued -= size;
      out.add(size);
    };
    // Received bytes stay uncredited until their CREDIT is handed to send().
    leg.creditHanded = amount => { inbound.credit(amount); };
    const credit = () => {
      cancelCredit?.();
      cancelCredit = undefined;
      if (closed || !returned) return;
      const amount = returned;
      returned = 0;
      returnedFrames = 0;
      this.sendCredit(t, leg, amount);
    };
    const deliver = () => {
      if (delivering || closed || !onMessage) return;
      delivering = true;
      try {
        while (!closed && incoming.length) {
          const data = incoming.shift()!;
          try {
            onMessage!(data);
          } catch {
            this.destroy(t, 'consumer failed');
            break;
          }
          if (closed) break;
          returned += data.length;
          returnedFrames++;
          if (returned >= PEER_FORWARD_CREDIT_BATCH || returnedFrames >= PEER_FORWARD_CREDIT_FRAMES) credit();
          else if (!cancelCredit) cancelCredit = this.timing.setTimer(credit, this.timing.creditIdleMs);
        }
      } finally {
        delivering = false;
      }
    };
    return {
      sendMessage: () => false,
      sendMessageBinary: data => {
        if (closed || t.closed) return false;
        if (!Buffer.isBuffer(data) || !data.length || data.length > PEER_FORWARD_MAX_FRAME - HEADER) {
          this.destroy(t, 'invalid message');
          return false;
        }
        if (queued + out.bytes + data.length > LOCAL_QUEUE_LIMIT) {
          this.destroy(t, 'send buffer exceeded');
          return false;
        }
        queued += data.length;
        this.sendData(t, leg, encode(t.id, DATA, data), data.length);
        return queued === 0;
      },
      bufferedAmount: () => queued + out.bytes,
      isOpen: () => !closed && !t.closed && t.active,
      close: () => this.destroy(t, 'local closed'),
      onOpen: cb => {
        onOpen = cb;
        queueMicrotask(() => { if (!closed && onOpen === cb) cb(); });
      },
      onClosed: cb => { onClosed = cb; },
      // Transport failures close the raw channel, which is signaled by onClosed.
      onError: () => {},
      onMessage: cb => {
        onMessage = cb;
        deliver();
      },
      deliver: data => {
        if (closed) return;
        if (!inbound.fits(data.length)) {
          this.destroy(t, 'window exceeded');
          return;
        }
        inbound.add(data.length);
        incoming.push(data);
        deliver();
      },
      finish: () => {
        if (closed) return;
        closed = true;
        cancelCredit?.();
        incoming.clear();
        queued = 0;
        try { onClosed?.(); } catch { /* The consumer's failure cannot reopen the channel. */ }
        onMessage = undefined;
        onClosed = undefined;
        onOpen = undefined;
      },
    };
  }
}
