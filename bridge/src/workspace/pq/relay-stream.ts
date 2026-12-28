// Ordered byte streams multiplexed over one relay pair channel. The relay delivers a channel's publications in order and
// echoes each publication to its sender, so a stream detects loss instead of repairing it.
// Runs in browsers and Node: no Node-only imports.

export const RELAY_FRAME_VERSION = 1;
export const MAX_RELAY_PAYLOAD_BYTES = 48 * 1024;
/**
 * Payload on its way at once. On a slow line the relay's ping waits behind it, so only a line that proved fast gets more.
 * Counted in bytes, because the dashboard's TLS writes pieces of at most 16 KiB and each is a frame of its own.
 */
export const RELAY_SEND_WINDOW_BYTES = 4 * MAX_RELAY_PAYLOAD_BYTES;
export const RELAY_FAST_SEND_WINDOW_BYTES = 8 * MAX_RELAY_PAYLOAD_BYTES;
/** Bounds the overhead of tiny frames. */
export const MAX_RELAY_FRAMES_ON_THE_WAY = 64;
const FAST_MS = 1_000;
const SLOW_MS = 2_000;
const MAX_PAYLOAD_TEXT = Math.ceil(MAX_RELAY_PAYLOAD_BYTES * 4 / 3);
const STREAM_ID_BYTES = 16;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_CLOSED_IDS = 256;
/** Ends of streams the other party may not have heard of, kept until the relay confirms them. */
const MAX_UNHEARD_CLOSES = 64;
const UNHEARD_CLOSE_MS = 2 * 60_000;

export type RelayFrameType = 'open' | 'data' | 'close';
export interface RelayFrame { v: 1; s: string; d: 0 | 1; n: number; t: RelayFrameType; p?: string }

export class RelayStreamError extends Error {
  constructor(message: string) { super(message); this.name = 'RelayStreamError'; }
}

class OpenTimeout extends RelayStreamError {}
const OPEN_ATTEMPTS = 4, OPEN_AGAIN_MS = 1_500;

/** The relay was given a frame but its confirmation is late. The frame is usually delivered: a busy relay or computer is enough. */
export class RelayConfirmationLate extends Error {
  constructor() { super('The relay has not confirmed a frame yet'); this.name = 'RelayConfirmationLate'; }
}
/** Without any proof of delivery for this long after a confirmation was late, about 30 s after the frame, the relay counts as gone. */
const SILENCE_CHECK_MS = 5_000;
const MAX_SILENT_CHECKS = 5;

export interface RelayStream {
  readonly id: string;
  /** Resolves once every chunk is published within the send window; rejects if the stream closes first. */
  write(bytes: Uint8Array): Promise<void>;
  onData(listener: (bytes: Uint8Array) => void): void;
  onClose(listener: (error?: Error) => void): void;
  close(): Promise<void>;
}

export interface RelayStreamOptions {
  /** Publish one frame to the pair channel. A rejection closes the stream that sent it, except RelayConfirmationLate. */
  publish(frame: RelayFrame): Promise<void>;
  /** Called once per stream the other party opens. Without it, inbound streams are refused. */
  accept?(stream: RelayStream): void;
  maxInboundStreams?: number;
  /** Asked when one more would be too many: ends another stream for it, or says no. */
  makeRoom?(): boolean;
  /** Close a stream whose open exchange does not complete within this time. */
  openTimeoutMs?: number;
  randomBytes?(length: number): Uint8Array;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_INDEX = new Map([...B64].map((char, index) => [char, index]));

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const chunk = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = i + 2 < bytes.length ? 4 : i + 1 < bytes.length ? 3 : 2;
    for (let j = 0; j < chars; j++) out += B64[(chunk >> (18 - 6 * j)) & 63];
  }
  return out;
}

/** Strict decoding: rejects padding, foreign characters and aliases with surplus bits. */
export function decodeBase64Url(text: string): Uint8Array | null {
  if (text.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor(text.length * 3 / 4));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of text) {
    const digit = B64_INDEX.get(char);
    if (digit === undefined) return null;
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (value >> bits) & 255;
    }
    value &= (1 << bits) - 1;
  }
  return value === 0 ? out : null;
}

const randomDefault = (length: number) => crypto.getRandomValues(new Uint8Array(length));

function streamId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 22 && decodeBase64Url(value)?.length === STREAM_ID_BYTES;
}

type Parsed = { frame: RelayFrame; payload?: Uint8Array } | { invalid: string | null };

function parseFrame(data: unknown): Parsed {
  let value = data;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return { invalid: null }; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { invalid: null };
  const record = value as Record<string, unknown>;
  const stream = streamId(record.s) ? record.s : null;
  const keys = Object.keys(record);
  const hasPayload = Object.hasOwn(record, 'p');
  if (keys.length !== (hasPayload ? 6 : 5) || !['v', 's', 'd', 'n', 't'].every(key => Object.hasOwn(record, key)) ||
      record.v !== RELAY_FRAME_VERSION || !stream || (record.d !== 0 && record.d !== 1) ||
      typeof record.n !== 'number' || !Number.isSafeInteger(record.n) || record.n < 0 ||
      (record.t !== 'open' && record.t !== 'data' && record.t !== 'close')) return { invalid: stream };
  const frame: RelayFrame = { v: 1, s: stream, d: record.d, n: record.n, t: record.t };
  if (!hasPayload) return record.t === 'data' ? { invalid: stream } : { frame };
  if (record.t !== 'data' || typeof record.p !== 'string' || record.p.length > MAX_PAYLOAD_TEXT) return { invalid: stream };
  const payload = decodeBase64Url(record.p);
  if (!payload || payload.length === 0 || payload.length > MAX_RELAY_PAYLOAD_BYTES) return { invalid: stream };
  frame.p = record.p;
  return { frame, payload };
}

class Stream implements RelayStream {
  private sent = 0;
  private expected = 0;
  /** Sent frames that the relay has neither confirmed nor returned. They may still wait on a slow line, so they fill the window. */
  private readonly unproven = new Map<number, { at: number; bytes: number; tellsSpeed: boolean }>();
  private bytesOnTheWay = 0;
  private window = RELAY_SEND_WINDOW_BYTES;
  private waiters: (() => void)[] = [];
  private queue: Promise<void> = Promise.resolve();
  private buffered: Uint8Array[] = [];
  private bufferedBytes = 0;
  private dataListener?: (bytes: Uint8Array) => void;
  private closeListener?: (error?: Error) => void;
  private closed?: { error?: Error };
  private timer?: ReturnType<typeof setTimeout>;
  private closing?: Promise<void>;
  private opened = false;
  private silence?: ReturnType<typeof setTimeout>;

  constructor(readonly id: string, readonly direction: 0 | 1, private readonly mux: RelayStreamMux, timeoutMs: number, private onAccepted?: (error?: Error) => void) {
    if (direction === 0) {
      this.timer = setTimeout(() => this.fail(new OpenTimeout('The relay stream was not accepted in time')), timeoutMs);
    }
  }

  send(t: RelayFrameType, payload?: Uint8Array): Promise<void> {
    const frame: RelayFrame = { v: 1, s: this.id, d: this.direction, n: this.sent++, t };
    if (payload) frame.p = encodeBase64Url(payload);
    const bytes = payload?.length ?? 0;
    this.bytesOnTheWay += bytes;
    // A little data is fast on any line; the last frame of a nearly full window is not.
    this.unproven.set(frame.n, { at: performance.now(), bytes, tellsSpeed: this.bytesOnTheWay >= RELAY_SEND_WINDOW_BYTES * 3 / 4 });
    const sent = this.mux.publishFrame(frame).then(() => this.proven(frame.n), error => {
      // Not sent again: if a late frame was lost after all, the other party sees the gap at the next one.
      if (error instanceof RelayConfirmationLate) return this.watchSilence();
      throw error;
    });
    sent.catch(() => this.fail(new RelayStreamError('The relay refused a stream frame')));
    return sent;
  }

  /** The relay confirmed or returned this frame. It takes and delivers frames in order, so the ones before it are settled too. */
  proven(n: number): void {
    for (const [sent, { at, bytes, tellsSpeed }] of this.unproven) {
      if (sent > n) break;
      const took = performance.now() - at;
      if (took > SLOW_MS) this.window = RELAY_SEND_WINDOW_BYTES;
      else if (tellsSpeed && took < FAST_MS) this.window = RELAY_FAST_SEND_WINDOW_BYTES;
      this.unproven.delete(sent);
      this.bytesOnTheWay -= bytes;
      this.waiters.shift()?.();
    }
    if (!this.silence) return;
    clearTimeout(this.silence);
    this.silence = undefined;
    this.watchSilence();
  }

  /** Counts short waits instead of one long one: after this process itself stood still, the answers that wait are read first. */
  private watchSilence(checks = 0): void {
    if (this.closed || !this.unproven.size || (this.silence && !checks)) return;
    this.silence = setTimeout(() => {
      if (checks + 1 >= MAX_SILENT_CHECKS) this.fail(new RelayStreamError('The relay no longer confirms stream frames'));
      else this.watchSilence(checks + 1);
    }, SILENCE_CHECK_MS);
  }

  private async room(bytes: number): Promise<void> {
    const full = () => this.bytesOnTheWay + bytes > this.window || this.unproven.size >= MAX_RELAY_FRAMES_ON_THE_WAY;
    while (full() && !this.closed) await new Promise<void>(resolve => this.waiters.push(resolve));
    if (this.closed) throw this.closed.error ?? new RelayStreamError('The relay stream is closed');
  }

  write(bytes: Uint8Array): Promise<void> {
    if (this.closing && !this.closed) return Promise.reject(new RelayStreamError('The relay stream is closing'));
    const run = this.queue.then(async () => {
      if (this.closed) throw this.closed.error ?? new RelayStreamError('The relay stream is closed');
      for (let offset = 0; offset < bytes.length; offset += MAX_RELAY_PAYLOAD_BYTES) {
        const part = bytes.subarray(offset, offset + MAX_RELAY_PAYLOAD_BYTES);
        await this.room(part.length);
        void this.send('data', part).catch(() => {});
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  onData(listener: (bytes: Uint8Array) => void): void {
    this.dataListener = listener;
    const pending = this.buffered;
    this.buffered = [];
    this.bufferedBytes = 0;
    for (const bytes of pending) listener(bytes);
  }

  onClose(listener: (error?: Error) => void): void {
    this.closeListener = listener;
    if (this.closed) listener(this.closed.error);
  }

  get ending(): boolean { return !!this.closing; }

  /** Ends the stream after writes already accepted have been published. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    if (this.closed) return Promise.resolve();
    this.closing = this.queue.then(async () => {
      if (this.closed) return;
      await this.send('close').catch(() => {});
      if (!this.closed) this.finish();
    });
    return this.closing;
  }

  fail(error: Error): void {
    if (this.closed) return;
    void this.send('close').catch(() => {});
    this.finish(error);
  }

  private finish(error?: Error): void {
    this.closed = { error };
    this.onAccepted?.(error ?? new RelayStreamError('The relay stream closed before opening'));
    this.onAccepted = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.silence);
    for (const wake of this.waiters.splice(0)) wake();
    this.mux.forget(this);
    this.closeListener?.(error);
  }

  receive(frame: RelayFrame, payload?: Uint8Array): void {
    if (frame.n !== this.expected) {
      this.fail(new RelayStreamError(frame.n < this.expected ? 'The relay repeated a stream frame' : 'The relay lost a stream frame'));
      return;
    }
    this.expected++;
    if (frame.t === 'open') {
      if (frame.n !== 0 || this.opened) return this.fail(new RelayStreamError('The relay stream was opened twice'));
      this.opened = true;
      this.onAccepted?.();
      this.onAccepted = undefined;
      clearTimeout(this.timer);
      return;
    }
    if (frame.t === 'close') {
      this.finish(this.opened ? undefined : new RelayStreamError('The bridge refused to open another relay stream'));
      return;
    }
    if (!this.opened) return this.fail(new RelayStreamError('The relay stream sent data before it was accepted'));
    if (this.dataListener) return this.dataListener(payload!);
    this.bufferedBytes += payload!.length;
    if (this.bufferedBytes > MAX_BUFFERED_BYTES) return this.fail(new RelayStreamError('The relay stream has no reader'));
    this.buffered.push(payload!);
  }
}

/** Multiplexes streams over one pair channel. Feed every publication of the channel to `receive`. */
export class RelayStreamMux {
  private readonly local = new Map<string, Stream>();
  private readonly remote = new Map<string, Stream>();
  private readonly closedIds = new Set<string>();
  private readonly maxInbound: number;
  private readonly openTimeoutMs: number;
  private readonly random: (length: number) => Uint8Array;
  private readonly unheard = new Map<string, { frame: RelayFrame; at: number }>();
  private shut = false;

  constructor(private readonly options: RelayStreamOptions) {
    this.maxInbound = options.maxInboundStreams ?? 4;
    this.openTimeoutMs = options.openTimeoutMs ?? 15_000;
    this.random = options.randomBytes ?? randomDefault;
  }

  publishFrame(frame: RelayFrame): Promise<void> {
    if (frame.t !== 'close') return this.options.publish(frame);
    // A line that dies takes the close with it, and while it is down the relay client gives a frame up after a few seconds.
    this.unheard.delete(frame.s);
    this.unheard.set(frame.s, { frame, at: performance.now() });
    if (this.unheard.size > MAX_UNHEARD_CLOSES) this.unheard.delete(this.unheard.keys().next().value!);
    return this.tellClose(frame);
  }

  private tellClose(frame: RelayFrame): Promise<void> {
    return this.options.publish(frame).then(() => { this.unheard.delete(frame.s); });
  }

  /** The relay is connected again: tells the other party which streams ended while it could not hear it. */
  reconnected(): void {
    if (this.shut) return;
    for (const [id, { frame, at }] of this.unheard) {
      if (performance.now() - at > UNHEARD_CLOSE_MS) this.unheard.delete(id);
      else this.tellClose(frame).catch(() => { /* Kept for the next time. */ });
    }
  }

  /** Streams that are open now. */
  get size(): number { return this.local.size + this.remote.size; }

  open(): RelayStream { return this.start(this.openTimeoutMs); }

  /**
   * New invitation grants can precede the listener, so the open is sent again after 1.5, 4.5 and 9 s. On a far line the first one is merely
   * still on its way: it stays, and the first stream that is accepted is taken, before it is exposed for writing. The others end.
   * Never more than two at a time: the other party takes only a few.
   *
   * `first` goes right behind the first open and spares a trip: whoever accepts a stream reads what follows. If another stream is taken in
   * the end, it is sent there again, so it must be something that only begins a conversation.
   */
  openWhenReady(first?: Uint8Array): Promise<RelayStream> {
    return new Promise<RelayStream>((resolve, reject) => {
      const waiting: Stream[] = [];
      let again: ReturnType<typeof setTimeout> | undefined, settled = false;
      let told: Stream | undefined;
      const settle = (end: () => void, kept?: Stream) => {
        if (settled) return;
        settled = true;
        clearTimeout(again);
        for (const other of waiting.splice(0)) if (other !== kept) other.fail(new RelayStreamError('Another stream was accepted'));
        end();
      };
      const dial = (attempt: number) => {
        // The oldest has come furthest.
        if (waiting.length > 1) waiting.pop()!.fail(new RelayStreamError('The relay stream was not accepted in time'));
        // All end together, 15 s after the first.
        const left = OPEN_AGAIN_MS * (OPEN_ATTEMPTS * (OPEN_ATTEMPTS + 1) - attempt * (attempt + 1)) / 2;
        let stream!: Stream;
        const accepted = new Promise<void>((yes, no) => { stream = this.start(Math.min(this.openTimeoutMs * (OPEN_ATTEMPTS - attempt), left), error => error ? no(error) : yes()); });
        waiting.push(stream);
        if (first && !told) { told = stream; void stream.send('data', first).catch(() => {}); }
        accepted.then(() => settle(() => {
          if (first && told !== stream) void stream.write(first).catch(() => {});
          resolve(stream);
        }, stream), error => {
          const place = waiting.indexOf(stream);
          if (place < 0) return;
          waiting.splice(place, 1);
          if (!waiting.length) settle(() => reject(error));
        });
        if (attempt + 1 < OPEN_ATTEMPTS) again = setTimeout(() => { try { dial(attempt + 1); } catch (error) { settle(() => reject(error)); } }, Math.min(this.openTimeoutMs, OPEN_AGAIN_MS * (attempt + 1)));
      };
      dial(0);
    });
  }

  private start(timeoutMs: number, onAccepted?: (error?: Error) => void): Stream {
    if (this.shut) throw new RelayStreamError('The relay channel is closed');
    let id: string;
    do id = encodeBase64Url(this.random(STREAM_ID_BYTES)); while (this.local.has(id) || this.remote.has(id) || this.closedIds.has(id));
    const stream = new Stream(id, 0, this, timeoutMs, onAccepted);
    this.local.set(id, stream);
    void stream.send('open').catch(() => {});
    return stream;
  }

  receive(data: unknown): void {
    if (this.shut) return;
    const parsed = parseFrame(data);
    if ('invalid' in parsed) {
      if (parsed.invalid === null) return;
      const stream = this.local.get(parsed.invalid) ?? this.remote.get(parsed.invalid);
      stream?.fail(new RelayStreamError('The relay delivered a malformed stream frame'));
      return;
    }
    const { frame, payload } = parsed;
    // Our own frames come back as echoes: d = 0 on streams we opened, d = 1 on streams we accepted.
    const own = (frame.d === 0 ? this.local : this.remote).get(frame.s);
    // Either the relay returned our own, or the other party ended the stream too.
    if (frame.t === 'close') this.unheard.delete(frame.s);
    if (own) return own.proven(frame.n);
    if (this.closedIds.has(frame.s)) return;
    const owned = frame.d === 1 ? this.local.get(frame.s) : this.remote.get(frame.s);
    if (owned) return owned.receive(frame, payload);
    if (frame.d === 1 || frame.t !== 'open' || frame.n !== 0) return;
    const stream = new Stream(frame.s, 1, this, this.openTimeoutMs);
    this.remote.set(frame.s, stream);
    stream.receive(frame);
    if (!this.options.accept || !this.roomForRemote()) {
      stream.fail(new RelayStreamError('The relay channel refused another stream'));
      return;
    }
    void stream.send('open').catch(() => {});
    this.options.accept(stream);
  }

  /** One that this side has ended takes no place while the relay confirms that. Only so many may wait for it, though. */
  private roomForRemote(): boolean {
    let open = 0;
    for (const stream of this.remote.values()) if (!stream.ending) open++;
    return this.remote.size <= 2 * this.maxInbound && (open <= this.maxInbound || !!this.options.makeRoom?.());
  }

  /** For a party that only dials and must not answer the streams of others: takes the echoes of its own frames, nothing else. */
  receiveEcho(data: unknown): void {
    const parsed = parseFrame(data);
    if ('frame' in parsed && parsed.frame.d === 0) this.local.get(parsed.frame.s)?.proven(parsed.frame.n);
  }

  forget(stream: Stream): void {
    (stream.direction === 0 ? this.local : this.remote).delete(stream.id);
    this.closedIds.add(stream.id);
    if (this.closedIds.size > MAX_CLOSED_IDS) this.closedIds.delete(this.closedIds.values().next().value!);
  }

  disconnect(): void {
    for (const stream of [...this.local.values(), ...this.remote.values()]) stream.fail(new RelayStreamError('Relay disconnected'));
  }

  async close(): Promise<void> {
    this.shut = true;
    await Promise.all([...this.local.values(), ...this.remote.values()].map(stream => stream.close()));
  }
}

export function relayCarrier(stream: RelayStream): import('./carrier.js').ByteCarrier {
  return { kind: 'relay', write: bytes => stream.write(bytes), close: () => stream.close(),
    onData: listener => stream.onData(listener), onClose: listener => stream.onClose(listener) };
}
