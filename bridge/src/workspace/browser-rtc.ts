/**
 * WebRTC answerer for authenticated browser-device sessions. A device that already holds an unlocked session offers a
 * data channel; the bridge answers and hands the open channel to the caller as an untrusted ByteCarrier, on which a
 * fresh TLS session with a fresh device proof must run. Nothing else is ever sent on the channel.
 */
import { PeerConnection, type DataChannel } from 'node-datachannel';
import { STUN_SERVERS } from '../direct-transport/contract.js';
import { closeChannel, retainChannel, retainReceivedChannel } from '../webrtc-channels.js';
import type { SessionContext } from './browser-session.js';
import type { ByteCarrier } from './pq/carrier.js';

export const BROWSER_SESSION_CHANNEL = 'ftown-browser-session';
/** Same bound as rendezvous descriptions (rendezvous-crypto.ts). */
const MAX_SDP_BYTES = 20_000;
const CHUNK_BYTES = 16 * 1024;
const MAX_INBOUND_MESSAGE = 64 * 1024;
const BUFFERED_LOW = 256 * 1024;
/** Kept until the session listens. The page only sends its first TLS message by then. */
const MAX_EARLY_BYTES = 64 * 1024;

export interface BrowserRtcLimits { perMember: number; total: number; gatherMs: number; openMs: number }
const DEFAULT_LIMITS: BrowserRtcLimits = { perMember: 2, total: 16, gatherMs: 5_000, openMs: 15_000 };

export interface BrowserRtcOptions {
  /** No ICE servers at all: host candidates only. */
  localOnly?: boolean;
  /** Local address for the ICE sockets; every interface when unset. */
  bindAddress?: string;
  onCarrier(carrier: ByteCarrier, info: { memberId: string }): void;
  limits?: Partial<BrowserRtcLimits>;
  /** At the limit of a device: ends one of its connections that no page answers on any more, or finds out for a later offer. */
  makeRoom?(memberId: string): boolean;
}

export interface BrowserRtcAnswerer {
  acceptOffer(session: SessionContext, id: string, sdp: string, hostOnly?: boolean): Promise<{ sdp: string } | null>;
  closeMember(memberId: string): void;
  close(): void;
  /** Live peer connections, optionally for one member. */
  size(memberId?: string): number;
}

/** The rules rendezvous descriptions follow (rendezvous-crypto.ts `description`). */
export function validBrowserSdp(sdp: unknown): sdp is string {
  return typeof sdp === 'string' && Buffer.byteLength(sdp) <= MAX_SDP_BYTES && /^v=0\r?\n/.test(sdp) && !/\r(?!\n)/.test(sdp)
    && !/(?:^|\n)\s*a=candidate:[^\r\n]*\btyp\s+relay\b/i.test(sdp);
}

interface Entry { memberId: string; pc: PeerConnection; dc?: DataChannel; carrier?: DirectCarrier; timer?: ReturnType<typeof setTimeout>; closed: boolean }

class DirectCarrier implements ByteCarrier {
  readonly kind = 'direct' as const;
  #closed = false;
  #tail: Promise<void> = Promise.resolve();
  #data: ((bytes: Uint8Array) => void)[] = [];
  /** Under load a message of the page can be delivered before the news that the channel is open. */
  #early: Uint8Array[] = [];
  #earlyBytes = 0;
  #close: ((error?: Error) => void)[] = [];
  #low: (() => void)[] = [];
  #error: Error | undefined;

  constructor(private readonly dc: DataChannel, private readonly teardown: () => void) {
    dc.setBufferedAmountLowThreshold(BUFFERED_LOW);
    dc.onBufferedAmountLow(() => { for (const wake of this.#low.splice(0)) wake(); });
    dc.onMessage(message => {
      if (this.#closed) return;
      if (typeof message === 'string') return this.fail(new Error('Text message on browser session channel'));
      const bytes = message instanceof ArrayBuffer ? new Uint8Array(message) : new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
      if (bytes.byteLength > MAX_INBOUND_MESSAGE) return this.fail(new Error('Oversized browser session message'));
      const copy = new Uint8Array(bytes);
      if (this.#data.length) return this.#deliver(copy);
      this.#earlyBytes += copy.length;
      if (this.#earlyBytes > MAX_EARLY_BYTES) return void this.fail(new Error('Too much data before the browser session'));
      this.#early.push(copy);
    });
  }

  #deliver(bytes: Uint8Array): void {
    try { for (const listener of this.#data) listener(bytes); }
    catch (error) {
      console.error('[Bridge] Handling browser session data failed; its connection is closed:', error);
      this.fail(new Error('Browser session data could not be handled'));
    }
  }

  write(bytes: Uint8Array): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('Carrier closed'));
    if (!(bytes instanceof Uint8Array)) return Promise.reject(new Error('Carrier accepts bytes only'));
    const copy = new Uint8Array(bytes);
    const next = this.#tail.then(async () => {
      for (let offset = 0; offset < copy.length; offset += CHUNK_BYTES) {
        await this.#drained();
        if (!this.dc.sendMessageBinary(copy.subarray(offset, Math.min(offset + CHUNK_BYTES, copy.length))) && !this.dc.isOpen()) {
          throw this.fail(new Error('Browser session channel send failed'));
        }
      }
      await this.#drained();
    });
    this.#tail = next.catch(() => undefined);
    return next;
  }

  onData(listener: (bytes: Uint8Array) => void): void {
    this.#data.push(listener);
    for (const bytes of this.#early.splice(0)) if (!this.#closed) this.#deliver(bytes);
  }
  onClose(listener: (error?: Error) => void): void {
    if (this.#closed) queueMicrotask(() => listener(this.#error));
    else this.#close.push(listener);
  }
  close(): void { this.teardown(); }

  /** Called by the owner once the channel or connection is gone. */
  ended(error?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#error = error;
    for (const wake of this.#low.splice(0)) wake();
    this.#data = []; this.#early = [];
    queueMicrotask(() => { for (const listener of this.#close.splice(0)) listener(error); });
  }

  private fail(error: Error): Error {
    this.ended(error);
    this.teardown();
    return error;
  }

  #drained(): Promise<void> {
    const check = () => {
      if (this.#closed || !this.dc.isOpen()) throw new Error('Carrier closed');
      return this.dc.bufferedAmount() <= BUFFERED_LOW;
    };
    if (check()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const wake = () => { try { if (check()) resolve(); else this.#low.push(wake); } catch (error) { reject(error); } };
      this.#low.push(wake);
    });
  }
}

/** The channel of a connection over the fixed port as a carrier. `end` closes the connection; it ends by itself when nothing opens it in time. */
export function carryLocal(pc: Pick<PeerConnection, 'onStateChange' | 'close'>, dc: DataChannel, options: { openMs: number; onCarrier(carrier: ByteCarrier): void; onEnd(): void }): { end(): void } {
  let ended = false, taken = false;
  const end = (error?: Error) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    carrier.ended(error);
    closeChannel(dc);
    try { pc.close(); } catch { /* Already closed. */ }
    options.onEnd();
  };
  const timer = setTimeout(() => end(new Error('Browser session channel did not open')), options.openMs);
  timer.unref?.();
  const carrier = new DirectCarrier(dc, () => end());
  retainChannel(dc, () => end());
  dc.onError(() => end(new Error('Browser session channel failed')));
  pc.onStateChange(state => { if (state === 'failed' || state === 'closed') end(); });
  const open = () => {
    if (ended || taken) return;
    taken = true;
    clearTimeout(timer);
    try { options.onCarrier(carrier); } catch { end(); }
  };
  dc.onOpen(open);
  if (dc.isOpen()) open();
  return { end: () => end() };
}

export function createBrowserRtcAnswerer(options: BrowserRtcOptions): BrowserRtcAnswerer {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const iceServers = options.localOnly ? [] : [...STUN_SERVERS];
  const entries = new Set<Entry>();
  let closed = false;

  const count = (memberId?: string) => {
    let total = 0;
    for (const entry of entries) if (!entry.closed && (memberId === undefined || entry.memberId === memberId)) total++;
    return total;
  };

  function end(entry: Entry, error?: Error) {
    if (entry.closed) return;
    entry.closed = true;
    entries.delete(entry);
    clearTimeout(entry.timer);
    entry.carrier?.ended(error);
    if (entry.dc) closeChannel(entry.dc);
    try { entry.pc.close(); } catch { /* Already closed. */ }
  }

  function bind(entry: Entry, dc: DataChannel) {
    // Exactly one channel, with the expected label and no subprotocol; anything else ends the connection.
    if (entry.closed || entry.dc || dc.getLabel() !== BROWSER_SESSION_CHANNEL || dc.getProtocol() !== '') {
      retainReceivedChannel(dc);
      closeChannel(dc);
      end(entry, new Error('Unexpected data channel'));
      return;
    }
    entry.dc = dc;
    const carrier = new DirectCarrier(dc, () => end(entry));
    retainReceivedChannel(dc, () => end(entry));
    dc.onError(() => end(entry, new Error('Browser session channel failed')));
    const open = () => {
      if (entry.closed || entry.carrier) return;
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.carrier = carrier;
      try { options.onCarrier(carrier, { memberId: entry.memberId }); } catch { end(entry); }
    };
    dc.onOpen(open);
    if (dc.isOpen()) open();
  }

  function gather(entry: Entry): Promise<string | null> {
    return new Promise(resolve => {
      let done = false;
      const finish = (complete: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!complete || entry.closed) return resolve(null);
        try {
          const local = entry.pc.localDescription();
          resolve(local?.type === 'answer' ? local.sdp : null);
        } catch { resolve(null); }
      };
      // Non-trickle: an answer whose gathering has not completed in time is refused rather than sent partially.
      const timer = setTimeout(() => finish(false), limits.gatherMs);
      entry.pc.onGatheringStateChange(state => { if (state === 'complete') finish(true); });
      entry.pc.onStateChange(state => { if (state === 'failed' || state === 'closed') { finish(false); end(entry); } });
      if (entry.pc.gatheringState() === 'complete') finish(true);
    });
  }

  return {
    async acceptOffer(session, _id, sdp, hostOnly) {
      let entry: Entry | undefined;
      try {
        if (closed || !session || typeof session.memberId !== 'string' || !session.memberId || !validBrowserSdp(sdp)) return null;
        if (count() >= limits.total) return null;
        // The page gives an attempt only a few seconds and tries again by itself, so an offer never waits.
        if (count(session.memberId) >= limits.perMember && (!options.makeRoom?.(session.memberId) || count(session.memberId) >= limits.perMember)) return null;
        entry = { memberId: session.memberId, pc: new PeerConnection(BROWSER_SESSION_CHANNEL, { iceServers: hostOnly ? [] : iceServers, bindAddress: options.bindAddress }), closed: false };
        entries.add(entry);
        const current = entry;
        entry.pc.onDataChannel(dc => bind(current, dc));
        const answering = gather(entry);
        entry.pc.setRemoteDescription(sdp, 'offer');
        const answer = await answering;
        if (closed || entry.closed || answer === null || !validBrowserSdp(answer)) { end(entry); return null; }
        if (!entry.carrier) {
          current.timer = setTimeout(() => end(current, new Error('Browser session channel did not open')), limits.openMs);
          current.timer.unref?.();
        }
        return { sdp: answer };
      } catch {
        if (entry) end(entry);
        return null;
      }
    },
    closeMember(memberId) {
      for (const entry of [...entries]) if (entry.memberId === memberId) end(entry);
    },
    close() {
      closed = true;
      for (const entry of [...entries]) end(entry);
    },
    size: count,
  };
}
