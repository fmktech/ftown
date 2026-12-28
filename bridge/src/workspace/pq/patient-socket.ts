/**
 * The relay library gives a new socket 5 s, and TCP, TLS and the WebSocket need three trips to the relay before it is open: on a line with
 * about 2 s there and back none ever opens. Its limit also bounds every answer of the relay, so it stays as it is. Instead a socket that is
 * still opening outlives the try that began it, and the next try takes it over.
 * No Node-only imports: browsers use this too.
 */
export const SOCKET_OPENS_WITHIN_MS = 30_000;
/** Open, but nobody took it. The relay itself closes a silent one after 30 s. */
export const UNUSED_SOCKET_MS = 20_000;
/** A try that ran out of time asks again: beside the old socket a fresh one is dialled, in case the line has become good or lost the old one. */
const FRESH_AFTER_MS = 4_000;
/** The library's pause between two tries is shorter. A caller in it still needs its socket. */
const ASKS_AGAIN_WITHIN_MS = 20_000;

type Handler = ((event: any) => void) | null;
export interface RelaySocket {
  readyState: number; binaryType: string; onopen: Handler; onclose: Handler; onerror: Handler; onmessage: Handler;
  send(data: string | Uint8Array): void; close(code?: number, reason?: string): void;
}
export type RelaySocketClass = new (url: string, protocols?: string | string[]) => RelaySocket;
/** The socket is open: `open` tells the library, which logs in at once. `tripMs`: about how long one trip there and back takes. */
export type SocketReady = (tripMs: number, open: () => void) => void;
export interface PatientOptions {
  onReady?: SocketReady;
  /** Somebody looks at what this one connects: the next socket that opens is for it, whoever asked before. Read when one opens. */
  first?(): boolean;
  /** `true`: this try waits for a socket that is still opening. `false`: it got one, or that has failed. */
  onWaiting?(waiting: boolean): void;
}
/** TCP, TLS and the WebSocket. */
const TRIPS_TO_OPEN = 3;
const CONNECTING = 0, OPEN = 1, CLOSING = 2, CLOSED = 3;

interface Line { socket: RelaySocket; at: number; open: boolean; tookMs: number; timer?: ReturnType<typeof setTimeout> }

/** All sockets to one address that belong to nobody yet. None of them has sent anything. */
class Waiting {
  private lines: Line[] = [];
  private wants: PatientSocket[] = [];
  /** Until when each caller that went away without a socket is expected again. */
  private pausing: number[] = [];
  constructor(private readonly dialer: RelaySocketClass, private readonly url: string) {}

  want(caller: PatientSocket): void {
    this.wants.push(caller);
    this.pausing.shift();
    // Closed or closing, only its event has not come yet.
    for (const line of this.lines) if (line.socket.readyState > OPEN) this.drop(line);
    const open = this.lines.find(line => line.open);
    // The library sets its handlers right after the constructor.
    if (open) {
      queueMicrotask(() => {
        if (this.lines.includes(open) && open.socket.readyState === OPEN) this.opened(open);
        else if (this.lines.filter(line => line !== open).length < this.wants.length) { if (this.lines.includes(open)) this.drop(open); this.dial(); } // another one was quicker, or it has just closed
      });
      return;
    }
    this.dialForNeeded();
  }

  private dialForNeeded(): void {
    const newest = this.lines.at(-1);
    if (this.lines.length < this.needed) this.dial();
    else if (newest && Date.now() - newest.at >= FRESH_AFTER_MS) {
      // The oldest has come furthest and stays. Never more than one beyond those that are needed.
      if (this.lines.length > this.needed) this.drop(newest);
      this.dial();
    }
  }

  unwant(caller: PatientSocket): void {
    if (!this.wants.includes(caller)) return;
    this.wants = this.wants.filter(other => other !== caller);
    this.pausing.push(Date.now() + ASKS_AGAIN_WITHIN_MS);
  }

  private get needed(): number {
    this.pausing = this.pausing.filter(until => until > Date.now());
    return this.wants.length + this.pausing.length;
  }

  /** Before anybody asks for it. */
  prepare(): void { if (!this.lines.length) this.dial(); }

  /** Somebody will ask soon, as soon as it has its permission. Returns how to take that back; what is dialled stays for the next one. */
  reserve(): () => void {
    const until = Date.now() + SOCKET_OPENS_WITHIN_MS;
    this.pausing.push(until);
    // One that is left from a try some seconds ago may have been dialled while the line was gone.
    if (this.lines.length < this.needed || !this.lines.some(line => line.open)) this.dialForNeeded();
    return () => { const place = this.pausing.indexOf(until); if (place >= 0) this.pausing.splice(place, 1); };
  }

  /** What nobody waits for. With `now`, what nobody waits for in this moment. */
  dropUnused(now = false): void {
    if (now) this.pausing = [];
    this.trim();
  }
  dropAll(): void { this.pausing = []; for (const line of [...this.lines]) this.drop(line); }
  get idle(): boolean { return !this.lines.length && !this.wants.length; }

  private dial(): void {
    const line: Line = { socket: new this.dialer(this.url), at: Date.now(), open: false, tookMs: 0 };
    this.lines.push(line);
    const { socket } = line;
    socket.onopen = () => this.opened(line);
    socket.onerror = () => {}; // `close` follows
    socket.onclose = event => this.failed(line, event);
    line.timer = later(() => this.drop(line), SOCKET_OPENS_WITHIN_MS);
  }

  private opened(line: Line): void {
    if (!line.open) line.tookMs = Date.now() - line.at;
    line.open = true;
    const caller = this.wants.find(one => one.first) ?? this.wants[0];
    if (!caller) {
      clearTimeout(line.timer);
      line.timer = later(() => this.drop(line), UNUSED_SOCKET_MS);
      this.trim(Math.max(1, this.needed)); // one that was dialled before anybody asked stays
      return;
    }
    this.wants = this.wants.filter(other => other !== caller);
    this.remove(line);
    this.trim();
    caller.take(line.socket, line.tookMs / TRIPS_TO_OPEN);
  }

  /** Ends what is beyond the number needed. Open ones stay first, then those that have come furthest. */
  private trim(keep = this.needed): void {
    const lines = [...this.lines.filter(line => line.open), ...this.lines.filter(line => !line.open)];
    for (const line of lines.slice(keep)) this.drop(line);
  }

  private failed(line: Line, event: unknown): void {
    if (!this.lines.includes(line)) return;
    this.remove(line);
    if (this.lines.length < this.wants.length) this.wants.shift()!.lost(event);
  }

  private remove(line: Line): void { clearTimeout(line.timer); this.lines = this.lines.filter(other => other !== line); }

  private drop(line: Line): void {
    this.remove(line);
    const { socket } = line;
    socket.onopen = socket.onclose = socket.onmessage = null;
    socket.onerror = () => {}; // closing one that is still opening counts as an error
    try { socket.close(); } catch { /* It is gone. */ }
  }
}

function later(run: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(run, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

const all = new Map<RelaySocketClass, Map<string, Waiting>>();
function waiting(dialer: RelaySocketClass, url: string): Waiting {
  let byUrl = all.get(dialer);
  if (!byUrl) all.set(dialer, byUrl = new Map());
  for (const [other, group] of byUrl) if (other !== url && group.idle) byUrl.delete(other);
  let group = byUrl.get(url);
  if (!group) byUrl.set(url, group = new Waiting(dialer, url));
  return group;
}

/** What the relay library holds. Until a real socket is open it only waits for one. */
class PatientSocket implements RelaySocket {
  readyState = CONNECTING;
  onopen: Handler = null; onclose: Handler = null; onerror: Handler = null; onmessage: Handler = null;
  private type?: string;
  private socket?: RelaySocket;
  constructor(private readonly group: Waiting, private readonly options: PatientOptions) { group.want(this); options.onWaiting?.(true); }

  get first(): boolean { return this.options.first?.() === true; }

  get binaryType(): string { return this.socket?.binaryType ?? this.type ?? 'blob'; }
  set binaryType(type: string) { this.type = type; if (this.socket) this.socket.binaryType = type; }

  take(socket: RelaySocket, tripMs: number): void {
    this.socket = socket;
    if (this.type) socket.binaryType = this.type;
    socket.onopen = null;
    socket.onmessage = event => this.onmessage?.(event);
    socket.onerror = event => this.onerror?.(event);
    socket.onclose = event => { this.readyState = CLOSED; this.onclose?.(event); };
    this.readyState = OPEN;
    this.options.onWaiting?.(false);
    const open = () => { this.onopen?.({ type: 'open' }); };
    if (this.options.onReady) this.options.onReady(tripMs, open); else open();
  }
  lost(event: unknown): void { this.readyState = CLOSED; this.options.onWaiting?.(false); this.onclose?.(event); }
  send(data: string | Uint8Array): void {
    if (!this.socket) throw new Error('The connection to the relay is not open yet');
    this.socket.send(data);
  }
  close(code?: number, reason?: string): void {
    if (this.readyState >= CLOSING) return;
    this.readyState = CLOSING;
    if (this.socket) { this.socket.close(code, reason); return; }
    this.readyState = CLOSED;
    this.group.unwant(this);
  }
}

/** The WebSocket class for the relay library, over the one that really dials. */
export function patientSockets(dialer: RelaySocketClass, options: PatientOptions = {}): RelaySocketClass {
  return function (url: string, protocols?: string | string[]) {
    // Only the plain socket of the relay client can be shared between tries.
    return protocols === undefined ? new PatientSocket(waiting(dialer, url), options) : new dialer(url, protocols);
  } as unknown as RelaySocketClass;
}

/** Dials before anybody needs it. */
export function prepareSocket(dialer: RelaySocketClass, url: string): void { waiting(dialer, url).prepare(); }

/** Dials for one that waits for its permission. */
export function reserveSocket(dialer: RelaySocketClass, url: string): () => void { return waiting(dialer, url).reserve(); }

/** The network is gone: what is still opening on it leads nowhere. */
export function dropWaitingSockets(dialer: RelaySocketClass): void { for (const group of all.get(dialer)?.values() ?? []) group.dropAll(); }
export function dropUnusedSockets(dialer: RelaySocketClass, url?: string, now = false): void {
  for (const [other, group] of all.get(dialer) ?? []) if (url === undefined || other === url) group.dropUnused(now);
}
