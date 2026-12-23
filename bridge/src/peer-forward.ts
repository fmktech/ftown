import { randomUUID } from 'node:crypto';
import type { LinkDataChannel } from './peer-link.js';
export const PEER_FORWARD_PATH = '/api/peers/forward';
export const PEER_FORWARD_WINDOW = 2 * 1024 * 1024;
export const PEER_FORWARD_MAX_FRAME = 60 * 1024;
export const PEER_FORWARD_CREDIT_BATCH = 256 * 1024;
export type ForwardRequest = {
  type: 'open';
  tunnelId: string;
  to: string;
} | {
  type: 'accept';
  tunnelId: string;
  from: string;
};
/** Outer links, implemented over PeerLinks in the bridge and by a fake in tests. */
export interface OuterLinks {
  /** Channel name of the open, pinned, NON-forwarded link to this endpoint; null if none. */
  physical(id: string): string | null;
  send(id: string, channel: string, frame: Buffer, signal: AbortSignal): Promise<void>;
  request(id: string, body: ForwardRequest, signal: AbortSignal): Promise<{
    status: number;
  }>;
  /** Current roster members with role bridge that are not revoked. */
  isBridge(id: string): boolean;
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
  ends: number;
}
interface Options {
  selfEndpointId: string;
  links: OuterLinks;
  enabled: boolean;
  adopt(peer: string, id: string, raw: LinkDataChannel, server: boolean, via: string): boolean;
  timings?: Partial<PeerForwardTimings>;
  limits?: Partial<PeerForwardLimits>;
  now?: () => number;
}
interface Leg {
  id: string;
  channel: string;
  queue: Array<{ data: Buffer; ready?: () => boolean; start?: () => void }>;
  credit: number;
  creditStart?: (amount: number) => void;
  running: boolean;
  cancelSend?: () => void;
}
interface Raw extends LinkDataChannel {
  deliver(data: Buffer): void;
  credit(): void;
  finish(): void;
}
interface Tunnel {
  id: string;
  a: string;
  b: string;
  legs: Leg[];
  carried: boolean;
  active: boolean;
  closed: boolean;
  debt: number[];
  handed: number[];
  abort: AbortController;
  cancelSetup?: () => void;
  cancelTls?: () => void;
  cancelIdle?: () => void;
  last: number;
  raw?: Raw;
  opened: boolean;
  resolveOpen?: (v: boolean) => void;
  done: Promise<void>;
  doneResolve: () => void;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const timer = (cb: () => void, ms: number) => {
  const t = setTimeout(cb, ms);
  t.unref();
  return () => clearTimeout(t);
};
const limits = {
  carried: 8, perPair: 2, ends: 8
};
function frame(id: string, kind: number, data: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from(id.replaceAll('-', ''), 'hex'), Buffer.from([kind]), data]);
}
function idOf(b: Buffer): string {
  const s = b.subarray(0, 16).toString('hex');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}
export class PeerForwarder {
  private readonly ts = new Map<string, Tunnel>();
  private readonly timing: PeerForwardTimings;
  private readonly limit: PeerForwardLimits;
  private readonly now: () => number;
  private stopped = false;
  constructor(private readonly o: Options) {
    this.timing = {
      setupMs: 5000, sendMs: 20000, tlsOpenMs: 10000, idleMs: 900000, creditIdleMs: 0, setTimer: timer, ...o.timings
    };
    this.limit = { ...limits, ...o.limits };
    this.now = o.now ?? Date.now;
    for (const k of ['carried', 'perPair', 'ends'] as const)
      if (!Number.isInteger(this.limit[k]) || this.limit[k] < 0 || this.limit[k] > limits[k])
        throw Error('Invalid limit');
    for (const k of ['setupMs', 'sendMs', 'tlsOpenMs', 'idleMs', 'creditIdleMs'] as const)
      if (!Number.isFinite(this.timing[k]) || this.timing[k] < 0)
        throw Error('Invalid timing');
  }
  private valid(...ids: string[]): boolean {
    return !this.stopped && ids.every(id => !!id && this.o.links.isBridge(id));
  }
  private alive(t: Tunnel): boolean {
    return !t.closed && this.valid(this.o.selfEndpointId, t.a, t.b, ...t.legs.map(l => l.id)) && t.legs.every(l => this.o.links.physical(l.id) === l.channel);
  }
  private leg(id: string, channel: string): Leg {
    return {
      id, channel, queue: [], credit: 0, running: false
    };
  }
  private create(id: string, a: string, b: string, legs: Leg[], carried: boolean): Tunnel {
    let doneResolve!: () => void;
    const done = new Promise<void>(r => {
      doneResolve = r;
    });
    const t: Tunnel = {
      id, a, b, legs, carried, active: false, closed: false, debt: [0, 0], handed: [0, 0], abort: new AbortController(), last: this.now(), opened: false, done, doneResolve
    };
    this.ts.set(id, t);
    return t;
  }
  private count(carried: boolean): number {
    return [...this.ts.values()].filter(t => t.carried === carried).length;
  }
  private sendData(t: Tunnel, leg: Leg, data: Buffer, start?: () => void, ready?: () => boolean): void {
    if (t.closed) return;
    leg.queue.push({ data, start, ready });
    this.pump(t, leg);
  }
  private sendCredit(t: Tunnel, leg: Leg, amount: number, start?: (amount: number) => void): void {
    if (t.closed) return;
    if (leg.credit + amount > PEER_FORWARD_WINDOW) {
      this.destroy(t, 'credit overflow');
      return;
    }
    leg.credit += amount;
    if (start) leg.creditStart = start;
    this.pump(t, leg);
  }
  private pump(t: Tunnel, leg: Leg): void {
    if (t.closed || leg.running) return;
    leg.running = true;
    void (async () => {
      try {
        while (!t.closed && (leg.credit || leg.queue.length)) {
          if (!this.alive(t)) {
            this.destroy(t, 'link changed');
            break;
          }
          let data: Buffer;
          let start: (() => void) | undefined;
          if (leg.credit) {
            const amount = leg.credit;
            leg.credit = 0;
            const callback = leg.creditStart;
            leg.creditStart = undefined;
            const payload = Buffer.allocUnsafe(4);
            payload.writeUInt32BE(amount);
            data = frame(t.id, 1, payload);
            start = () => callback?.(amount);
          } else {
            const item = leg.queue[0];
            if (item.ready && !item.ready()) break;
            leg.queue.shift();
            data = item.data;
            start = item.start;
          }
          start?.();
          if (t.closed) break;
          const cancelTimer = this.timing.setTimer(() => this.destroy(t, 'send timeout'), this.timing.sendMs);
          leg.cancelSend = cancelTimer;
          let abortWait!: () => void;
          const stopped = new Promise<boolean>(resolve => {
            abortWait = () => resolve(false);
            t.abort.signal.addEventListener('abort', abortWait, { once: true });
            if (t.abort.signal.aborted) abortWait();
          });
          let result: boolean;
          try {
            const sending = Promise.resolve(this.o.links.send(leg.id, leg.channel, data, t.abort.signal));
            result = await Promise.race([sending.then(() => true), stopped]);
          } finally {
            cancelTimer();
            if (leg.cancelSend === cancelTimer) leg.cancelSend = undefined;
            t.abort.signal.removeEventListener('abort', abortWait);
          }
          if (!result) break;
        }
      } catch {
        if (!t.closed) this.destroy(t, 'send failed');
      } finally {
        leg.running = false;
      }
    })();
  }
  private sendClose(id: string, leg: Leg): void {
    const controller = new AbortController();
    const cancel = this.timing.setTimer(() => controller.abort(), this.timing.sendMs);
    try {
      void Promise.resolve(this.o.links.send(leg.id, leg.channel, frame(id, 2), controller.signal))
        .then(cancel, cancel);
    } catch {
      cancel();
    }
  }
  private destroy(t: Tunnel, why: string, except?: Leg): void {
    if (t.closed)
      return;
    t.closed = true;
    this.ts.delete(t.id);
    t.abort.abort();
    t.cancelSetup?.();
    t.cancelTls?.();
    t.cancelIdle?.();
    t.resolveOpen?.(false);
    t.doneResolve();
    for (const l of t.legs) {
      l.cancelSend?.();
      l.cancelSend = undefined;
      l.queue.length = 0;
      l.credit = 0;
      l.creditStart = undefined;
    }
    t.raw?.finish();
    for (const l of t.legs)
      if (l !== except && this.o.links.physical(l.id) === l.channel) {
        this.sendClose(t.id, l);
      }
    console.log(`[Peers] Forward ${t.a} ${t.b} closed: ${why}`);
  }
  private idle(t: Tunnel): void {
    t.cancelIdle?.();
    t.cancelIdle = this.timing.setTimer(() => {
      if (t.closed)
        return;
      if (this.now() - t.last >= this.timing.idleMs)
        this.destroy(t, 'idle timeout');
      else
        this.idle(t);
    }, Math.max(0, this.timing.idleMs - (this.now() - t.last)));
  }
  private async request(t: Tunnel, id: string, body: ForwardRequest): Promise<number> {
    let cancel = () => {
    };
    const timeout = new Promise<number>(resolve => {
      cancel = this.timing.setTimer(() => {
        this.destroy(t, 'setup timeout');
        resolve(504);
      }, this.timing.setupMs);
    });
    t.cancelSetup = cancel;
    const request = Promise.resolve().then(() => this.o.links.request(id, body, t.abort.signal)).then(result => {
      if (result.status === 200 && t.closed && body.type === 'accept' && !this.ts.has(t.id)) {
        const leg = t.legs.find(item => item.id === id);
        if (leg && this.o.links.physical(id) === leg.channel) {
          this.sendClose(t.id, leg);
        }
      }
      return result.status;
    }, () => 0);
    try {
      return await Promise.race([request, timeout, t.done.then(() => 0)]);
    }
    finally {
      cancel();
      if (t.cancelSetup === cancel)
        t.cancelSetup = undefined;
    }
  }
  async dial(peer: string, via: readonly string[], signal: AbortSignal): Promise<boolean> {
    try {
      if (signal.aborted || !this.valid(this.o.selfEndpointId, peer) || peer === this.o.selfEndpointId)
        return false;
      const seen = new Set<string>();
      let n = 0;
      for (const v of via) {
        if (seen.has(v))
          continue;
        seen.add(v);
        if (v === peer || v === this.o.selfEndpointId || !this.valid(v))
          continue;
        const channel = this.o.links.physical(v);
        if (!channel)
          continue;
        if (++n > 3 || signal.aborted || this.stopped || this.count(false) >= this.limit.ends)
          break;
        const t = this.create(randomUUID(), this.o.selfEndpointId, peer, [this.leg(v, channel)], false);
        const abort = () => this.destroy(t, 'aborted');
        signal.addEventListener('abort', abort, { once: true });
        try {
          const status = await this.request(t, v, {
            type: 'open', tunnelId: t.id, to: peer
          });
          if (status !== 200 || !this.alive(t) || signal.aborted) {
            this.destroy(t, 'setup failed');
            continue;
          }
          t.active = true;
          t.raw = this.raw(t);
          let ok = false;
          try {
            ok = this.o.adopt(peer, t.id, t.raw, false, v);
          }
          catch {
          }
          if (!ok || t.closed) {
            this.destroy(t, 'adopt refused');
            continue;
          }
          const opened = await new Promise<boolean>(r => {
            if (t.opened)
              return r(true);
            if (t.closed)
              return r(false);
            t.resolveOpen = r;
            t.cancelTls = this.timing.setTimer(() => this.destroy(t, 'TLS timeout'), this.timing.tlsOpenMs);
          });
          if (opened && this.alive(t) && !signal.aborted)
            return true;
          this.destroy(t, 'TLS failed');
        }
        finally {
          signal.removeEventListener('abort', abort);
        }
      }
    }
    catch {
    }
    return false;
  }
  async handle(source: string, channel: string, body: unknown): Promise<{
    status: number;
  }> {
    try {
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return { status: 400 };
      const v = body as Record<string, unknown>;
      if ((v.type !== 'open' && v.type !== 'accept') || Object.keys(v).sort().join(',') !== (v.type === 'open' ? 'to,tunnelId,type' : 'from,tunnelId,type') || typeof v.tunnelId !== 'string' || !uuid.test(v.tunnelId))
        return { status: 400 };
      const remote = v.type === 'open' ? v.to : v.from;
      if (typeof remote !== 'string' || !remote || !source || !channel)
        return { status: 400 };
      if (!this.valid(this.o.selfEndpointId, source, remote) || source === this.o.selfEndpointId || remote === source || remote === this.o.selfEndpointId || this.o.links.physical(source) !== channel || (v.type === 'open' && !this.o.enabled))
        return { status: 403 };
      if (this.ts.has(v.tunnelId))
        return { status: 409 };
      if (v.type === 'accept') {
        if (this.count(false) >= this.limit.ends)
          return { status: 429 };
        const t = this.create(v.tunnelId, remote, this.o.selfEndpointId, [this.leg(source, channel)], false);
        t.active = true;
        t.raw = this.raw(t);
        let ok = false;
        try {
          ok = this.o.adopt(remote, t.id, t.raw, true, source);
        }
        catch {
        }
        if (!ok || !this.alive(t)) {
          this.destroy(t, 'adopt refused');
          return { status: 403 };
        }
        if (!t.opened)
          t.cancelTls = this.timing.setTimer(() => this.destroy(t, 'TLS timeout'), this.timing.tlsOpenMs);
        return { status: 200 };
      }
      const c = this.o.links.physical(remote);
      if (!c)
        return { status: 404 };
      if (this.count(true) >= this.limit.carried || [...this.ts.values()].filter(t => t.carried && ((t.a === source && t.b === remote) || (t.a === remote && t.b === source))).length >= this.limit.perPair)
        return { status: 429 };
      const t = this.create(v.tunnelId, source, remote, [this.leg(source, channel), this.leg(remote, c)], true);
      const status = await this.request(t, remote, {
        type: 'accept', tunnelId: t.id, from: source
      });
      if (status !== 200 || !this.alive(t)) {
        this.destroy(t, 'setup failed');
        return { status: status === 200 ? 403 : status || 504 };
      }
      t.active = true;
      this.idle(t);
      return { status: 200 };
    }
    catch {
      return { status: 403 };
    }
  }
  /** Called from the adopted secure channel's onOpen on both ends; dial() resolves true only after it. */
  tlsOpened(id: string): void {
    const t = this.ts.get(id);
    if (!t || t.carried || t.closed || t.opened)
      return;
    t.opened = true;
    t.cancelTls?.();
    t.cancelTls = undefined;
    t.resolveOpen?.(true);
    t.resolveOpen = undefined;
  }
  receive(source: string, channel: string, b: Buffer): boolean {
    if (!Buffer.isBuffer(b) || b.length < 16)
      return false;
    const t = this.ts.get(idOf(b));
    if (!t)
      return false;
    const i = t.legs.findIndex(l => l.id === source && l.channel === channel);
    if (i < 0)
      return true;
    const leg = t.legs[i];
    if (!this.alive(t)) {
      this.destroy(t, 'link changed');
      return true;
    }
    if (b.length < 17 || b.length > PEER_FORWARD_MAX_FRAME) {
      this.destroy(t, 'invalid frame');
      return true;
    }
    const kind = b[16], p = b.subarray(17);
    if (kind === 2 && !p.length) {
      this.destroy(t, 'remote closed', leg);
      return true;
    }
    if (kind === 0 && p.length) {
      if (!t.active) {
        // Nothing may be sent before setup completes; early DATA is a protocol violation.
        this.destroy(t, 'early data');
        return true;
      }
      if (t.carried) {
        if (t.debt[i] + p.length > PEER_FORWARD_WINDOW) {
          this.destroy(t, 'window exceeded');
          return true;
        }
        t.debt[i] += p.length;
        t.last = this.now();
        this.sendData(t, t.legs[1 - i], Buffer.from(b), () => { t.handed[i] += p.length; });
      } else {
        t.raw?.deliver(Buffer.from(p));
      }
      return true;
    }
    if (kind === 1 && p.length === 4) {
      const n = p.readUInt32BE();
      const direction = t.carried ? 1 - i : 0;
      const outstanding = t.carried ? t.handed[direction] : t.debt[0];
      if (n > 0 && n <= PEER_FORWARD_WINDOW && n <= outstanding) {
        t.debt[direction] -= n;
        if (t.carried) {
          t.handed[direction] -= n;
          this.sendCredit(t, t.legs[1 - i], n);
        } else {
          t.raw?.credit();
        }
        return true;
      }
    }
    this.destroy(t, 'invalid frame');
    return true;
  }
  outerClosed(id: string, channel: string): void {
    for (const t of [...this.ts.values()]) {
      const leg = t.legs.find(l => l.id === id && l.channel === channel);
      if (leg)
        this.destroy(t, 'outer closed', leg);
    }
  }
  rosterChanged(): void {
    for (const t of [...this.ts.values()])
      if (!this.alive(t))
        this.destroy(t, 'roster changed');
  }
  close(): void {
    if (this.stopped)
      return;
    this.stopped = true;
    for (const t of [...this.ts.values()])
      this.destroy(t, 'shutdown');
  }
  private raw(t: Tunnel): Raw {
    let closed = false;
    let onOpen: (() => void) | undefined;
    let onClosed: (() => void) | undefined;
    let onMessage: ((message: string | Buffer | ArrayBuffer) => void) | undefined;
    let queuedBytes = 0;
    let incoming: Buffer[] = [];
    let incomingBytes = 0;
    let returned = 0;
    let delivering = false;
    let cancelCredit: (() => void) | undefined;
    const credit = () => {
      cancelCredit?.();
      cancelCredit = undefined;
      if (closed || !returned) return;
      const amount = returned;
      returned = 0;
      this.sendCredit(t, t.legs[0], amount, sent => { incomingBytes -= sent; });
    };
    const deliver = () => {
      if (delivering || closed || !onMessage) return;
      delivering = true;
      try {
        while (!closed && incoming.length) {
          const data = incoming.shift()!;
          try { onMessage!(data); } catch { this.destroy(t, 'consumer failed'); break; }
          if (closed) break;
          returned += data.length;
          if (returned >= PEER_FORWARD_CREDIT_BATCH) credit();
          else if (!cancelCredit) cancelCredit = this.timing.setTimer(credit, this.timing.creditIdleMs);
        }
      } finally { delivering = false; }
    };
    return {
      sendMessage: () => false,
      sendMessageBinary: data => {
        if (closed || t.closed) return false;
        if (!Buffer.isBuffer(data) || !data.length || data.length > PEER_FORWARD_MAX_FRAME - 17 || queuedBytes + t.debt[0] + data.length > 8 * 1024 * 1024) {
          this.destroy(t, 'send buffer exceeded');
          return false;
        }
        const size = data.length;
        queuedBytes += size;
        this.sendData(t, t.legs[0], frame(t.id, 0, Buffer.from(data)), () => {
          queuedBytes -= size;
          t.debt[0] += size;
        }, () => t.debt[0] + size <= PEER_FORWARD_WINDOW);
        return queuedBytes === 0;
      },
      bufferedAmount: () => queuedBytes + t.debt[0],
      isOpen: () => !closed && !t.closed && t.active,
      close: () => this.destroy(t, 'local closed'),
      onOpen: cb => {
        onOpen = cb;
        queueMicrotask(() => { if (!closed && onOpen === cb) cb(); });
      },
      onClosed: cb => { onClosed = cb; },
      // Transport failures close the raw channel, which is signaled by onClosed.
      onError: () => {},
      onMessage: cb => { onMessage = cb; deliver(); },
      deliver: data => {
        if (closed) return;
        if (incomingBytes + data.length > PEER_FORWARD_WINDOW) {
          this.destroy(t, 'window exceeded');
          return;
        }
        incomingBytes += data.length;
        incoming.push(data);
        deliver();
      },
      credit: () => this.pump(t, t.legs[0]),
      finish: () => {
        if (closed) return;
        closed = true;
        cancelCredit?.();
        incoming = [];
        queuedBytes = 0;
        incomingBytes = 0;
        try { onClosed?.(); } catch {}
        onMessage = undefined;
        onClosed = undefined;
        onOpen = undefined;
      },
    };
  }
}
