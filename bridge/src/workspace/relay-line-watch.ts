import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import WebSocket from 'ws';

/**
 * Notices that the line to the relay is dead long before the relay's own ping is missed (25 s, and 10 s of patience): a computer
 * that changed its network, woke up, or got another address outside gets no word that its old connection leads nowhere.
 *
 * Starting over ends every page's session, so no signal alone may do it. A second connection to the relay must stand first, while
 * the first one is still silent. A line that only is slow or gone for a moment keeps its connection.
 */
const LOOK_MS = 1_000;
const ASK_MS = 5_000;
/** Nobody waits for an answer, but a page opened next should find this computer. */
const ASK_UNUSED_MS = 15_000;
/** While no page has a session here, starting over disturbs nobody. Not right after the last one: a weak line loses them and gets them back. */
const WAIT_UNUSED_MS = 5_000;
const UNUSED_AFTER_MS = 60_000;
/**
 * Lost packets are sent again after 1, 2, 4, 8 s. So a few in a row, or 10 s without radio, are silence on a line that lives, also when it
 * was quick until then. Shorter waits cut such lines (measured: 10 s).
 */
const WAIT_MS = 15_000;
const ASK_BYTES = 48 * 1024;
const MAX_ASKS = 32;
/** Bytes per second, as long as none are measured. A measured speed may be from a better moment, so it counts only up to a limit. */
const SLOW_LINE = 5_000;
const FAST_LINE = 30_000;
/** Too little data tells the distance and not the speed. */
const SPEED_BYTES = 16 * 1024;
/**
 * A look that comes this much too late means that the process did not run: the computer slept, or was very busy. The wall clock tells
 * it, because the other one may stand still during sleep; so a clock set forward looks like a sleep too, once.
 */
const SLEPT_MS = 10_000;
/** After this long the relay has given the connection up by itself. */
const FORGOTTEN_MS = 45_000;
const WAIT_FORGOTTEN_MS = 3_000;
const SILENT_AGAIN_MS = 30_000;
const NEW_ADDRESS_AGAIN_MS = 5_000;
/** Starting containers bring new addresses as well. */
const NEW_ADDRESS_MAX_MS = 30_000;
const SPREAD_MS = 2_000;
const SECOND_TIMEOUT_MS = 10_000;

/** One connection to the relay. */
export interface RelayLine {
  url: string;
  /** This computer's address of the connection. */
  localAddress?: string;
  bytesRead(): number;
  /** The relay sends `id` back behind everything written before it. */
  ask(id: string): void;
  /** Without the farewell that a dead line would hold up for half a minute. */
  end(): void;
}
export interface RelayLineWatchOptions {
  /** Leaves the connection and connects anew. */
  startOver(): void;
  /** While the relay is not connected: a new address is here, so waiting any longer makes no sense. */
  tryNow(): void;
  /** Streams that pages have open. */
  sessions(): number;
  /** Makes another connection to the relay: this computer's address of it, or null when none stands. */
  second?(url: string): Promise<string | null>;
  interfaces?: typeof networkInterfaces;
  /** Monotonic; it may or may not stand still while the computer sleeps. */
  now?: () => number;
  wallClock?: () => number;
  random?: () => number;
  log?: (message: string) => void;
}

/** One spelling for one address, or null for what is none. */
export function canonicalAddress(value: string | undefined): string | null {
  const address = value?.split('%')[0].toLowerCase() ?? '';
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6) return null;
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** Comes before the real address, and leads nowhere but to the next cable. */
const linkLocal = (address: string) => address.startsWith('169.254.') || /^fe[89ab]/.test(address);

interface Watched {
  line: RelayLine; read: number; quietSince: number;
  written: number; answered: number; asks: Map<string, { at: number; written: number }>; askedAt: number; askedBytes: number; answeredAt: number;
  everAnswered: boolean; speed: number; forgotten: boolean;
  address: string | null; missing: number;
}

export class RelayLineWatch {
  private current?: Watched;
  private addresses: Set<string>;
  private lookedAt: number;
  private next = 0;
  private checking = false;
  private silentPause = { until: 0, delay: SECOND_TIMEOUT_MS };
  private addressPause = { until: 0, delay: 2_000 };
  private silentAt = -Infinity;
  private usedAt: number;
  private untried = false;
  private tryNowPause = { until: 0, delay: NEW_ADDRESS_AGAIN_MS };
  private stopped = false;
  private readonly now: () => number;
  private readonly wall: () => number;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly options: RelayLineWatchOptions) {
    this.now = options.now ?? (() => performance.now());
    this.wall = options.wallClock ?? Date.now;
    this.addresses = this.readAddresses();
    this.lookedAt = this.wall();
    this.usedAt = this.now();
    this.timer = setInterval(() => this.look(), LOOK_MS);
    this.timer.unref?.();
  }

  stop(): void { this.stopped = true; this.current = undefined; clearInterval(this.timer); }

  opened(line: RelayLine): void {
    if (this.stopped) return;
    const now = this.now(), address = canonicalAddress(line.localAddress);
    this.addresses = this.readAddresses();
    this.current = { line, read: line.bytesRead(), quietSince: now, written: 0, answered: 0, asks: new Map(), askedAt: now, askedBytes: 0, answeredAt: now,
      everAnswered: false, speed: SLOW_LINE, forgotten: false,
      // An address that is on no card of this computer (a container, a proxy) tells nothing when it is missing.
      address: address !== null && this.addresses.has(address) ? address : null, missing: 0 };
    this.addressPause = { until: 0, delay: 2_000 };
    this.untried = false;
    this.tryNowPause = { until: 0, delay: NEW_ADDRESS_AGAIN_MS };
    this.ask(this.current);
  }

  closed(line: RelayLine): void { if (this.current?.line === line) this.current = undefined; }

  wrote(line: RelayLine, bytes: number): void {
    const watched = this.current;
    if (watched?.line !== line) return;
    watched.written += bytes;
    if (watched.written - watched.askedBytes >= ASK_BYTES) this.ask(watched);
  }

  answered(line: RelayLine, id: string): void {
    const watched = this.current;
    const ask = watched?.line === line ? watched.asks.get(id) : undefined;
    if (!watched || !ask) return;
    const now = this.now(), bytes = ask.written - watched.answered;
    if (bytes >= SPEED_BYTES) watched.speed = Math.min(FAST_LINE, bytes / Math.max(0.001, (now - Math.max(ask.at, watched.answeredAt)) / 1_000));
    for (const key of watched.asks.keys()) { watched.asks.delete(key); if (key === id) break; }
    watched.answered = ask.written; watched.answeredAt = now; watched.quietSince = now;
    watched.everAnswered = true; watched.forgotten = false;
    this.silentPause = { until: 0, delay: SECOND_TIMEOUT_MS };
  }

  private readAddresses(): Set<string> {
    const found = new Set<string>();
    for (const entries of Object.values((this.options.interfaces ?? networkInterfaces)())) for (const entry of entries ?? []) {
      const address = canonicalAddress(entry.address);
      if (address) found.add(address);
    }
    return found;
  }

  private unused(): boolean { return this.now() - this.usedAt > UNUSED_AFTER_MS; }

  private ask(watched: Watched): void {
    if (watched.asks.size >= MAX_ASKS) return;
    const id = String(++this.next);
    watched.asks.set(id, { at: this.now(), written: watched.written });
    watched.askedAt = this.now(); watched.askedBytes = watched.written;
    try { watched.line.ask(id); } catch { /* The connection reports its own end. */ }
  }

  /** How long the oldest open ask may stay without a single byte from the relay. Its answer waits only behind what was written before it. */
  private patience(watched: Watched, oldest: { written: number }): number {
    const bytes = oldest.written - watched.answered, waiting = 2_000 * bytes / watched.speed;
    if (watched.forgotten) return WAIT_FORGOTTEN_MS + waiting;
    return (this.unused() ? WAIT_UNUSED_MS : WAIT_MS) + waiting;
  }

  look(): void {
    if (this.stopped) return;
    const now = this.now(), wall = this.wall(), late = wall - this.lookedAt - LOOK_MS;
    this.lookedAt = wall;
    if (this.options.sessions()) this.usedAt = now;
    const before = this.addresses, addresses = this.addresses = this.readAddresses();
    const added = [...addresses].some(address => !before.has(address) && !linkLocal(address));
    if (added || before.size !== addresses.size) this.addressPause = { until: 0, delay: 2_000 };
    const watched = this.current;
    if (!watched) {
      this.untried ||= added;
      if (this.untried && now >= this.tryNowPause.until) {
        this.untried = false;
        this.tryNowPause = { until: now + this.tryNowPause.delay, delay: Math.min(this.tryNowPause.delay * 2, NEW_ADDRESS_MAX_MS) };
        this.options.tryNow();
      }
      return;
    }
    const read = watched.line.bytesRead();
    if (read !== watched.read) { watched.read = read; watched.quietSince = now; }
    if (late > SLEPT_MS) {
      // What was asked before had no chance of being answered; what arrived meanwhile is read after this look.
      watched.asks.clear(); watched.quietSince = now; watched.forgotten = late > FORGOTTEN_MS;
      this.ask(watched);
      return;
    }
    if (watched.address !== null) {
      if (addresses.has(watched.address)) {
        if (watched.missing) { watched.missing = 0; this.ask(watched); }
      } else if (++watched.missing >= 2 && now >= this.addressPause.until) return void this.suspect(watched, 'address');
    }
    const quiet = now - watched.quietSince;
    if (!watched.asks.size) {
      if (quiet >= (this.unused() ? ASK_UNUSED_MS : ASK_MS) || (watched.written > watched.answered && now - watched.askedAt >= ASK_MS)) this.ask(watched);
      return;
    }
    const oldest = watched.asks.values().next().value!;
    const silent = now - Math.max(oldest.at, watched.quietSince);
    if (watched.everAnswered && silent >= this.patience(watched, oldest) && now >= this.silentPause.until && now - this.silentAt >= SILENT_AGAIN_MS) void this.suspect(watched, 'silence');
  }

  private async suspect(watched: Watched, signal: 'address' | 'silence'): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    const read = watched.line.bytesRead();
    const still = () => !this.stopped && this.current === watched &&
      (signal === 'address' ? !this.readAddresses().has(watched.address!) : watched.line.bytesRead() === read);
    try {
      const address = await (this.options.second ?? secondConnection)(watched.line.url);
      if (!still()) return;
      if (address === null || (signal === 'address' && canonicalAddress(address) === watched.address)) {
        const pause = signal === 'address' ? this.addressPause : this.silentPause;
        pause.until = this.now() + pause.delay;
        pause.delay = Math.min(pause.delay * 2, signal === 'address' ? 30_000 : 60_000);
        return;
      }
      if (signal === 'silence') {
        // A relay that stood still for a moment does not get all its computers back at once.
        await new Promise<void>(resolve => { setTimeout(resolve, SPREAD_MS * (this.options.random ?? Math.random)()).unref?.(); });
        if (!still()) return;
        this.silentAt = this.now();
      }
      this.options.log?.(`the line is dead (${signal === 'address' ? 'the address it used is gone' : `silent for ${Math.round((this.now() - watched.quietSince) / 1_000)} s`}, ${
        watched.written - watched.answered} bytes on the way); connecting anew`);
      this.current = undefined;
      this.options.startOver();
      watched.line.end();
    } finally { this.checking = false; }
  }
}

function secondConnection(url: string): Promise<string | null> {
  return new Promise(resolve => {
    const socket = new WebSocket(url, { handshakeTimeout: SECOND_TIMEOUT_MS, perMessageDeflate: false });
    let address = '';
    socket.on('upgrade', response => { address = response.socket.localAddress ?? ''; });
    socket.on('open', () => { resolve(address); socket.terminate(); });
    socket.on('error', () => resolve(null));
    socket.on('close', () => resolve(null));
  });
}

/** The WebSocket class for the relay client. Node's own one tells neither its address nor what it read, and cannot ask. */
export function watchedWebSocket(watch: RelayLineWatch): new (url: string, protocols?: string | string[]) => WebSocket {
  const lines = new WeakMap<WebSocket, RelayLine>();
  return class extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      // As Node's own WebSocket: the relay may send compressed data, which a slow line needs (a full frame is a quarter smaller).
      super(url, protocols ?? [], { perMessageDeflate: true, maxPayload: 32 * 1024 * 1024 });
      this.on('upgrade', ({ socket }) => {
        lines.set(this, { url, localAddress: socket.localAddress, bytesRead: () => socket.bytesRead, ask: id => this.ping(id), end: () => this.terminate() });
      });
      const tell = (what: (line: RelayLine) => void) => { const line = lines.get(this); if (line) what(line); };
      this.on('open', () => tell(line => watch.opened(line)));
      this.on('pong', data => tell(line => watch.answered(line, data.toString())));
      this.on('close', () => tell(line => watch.closed(line)));
    }
    override send(data: string | Uint8Array): void {
      super.send(data, { compress: false });
      // After the data: the watch may ask right away, and that ask must stand behind what it counts.
      const line = lines.get(this);
      if (line) watch.wrote(line, Buffer.byteLength(data));
    }
  };
}

/** Node's own WebSocket follows a proxy from the environment when told to; `ws` does not, so there everything stays as it was. */
export const proxyFromEnvironment = (env = process.env, args = process.execArgv) =>
  env.NODE_USE_ENV_PROXY === '1' || args.includes('--use-env-proxy') || /(^|\s)--use-env-proxy(\s|$)/.test(env.NODE_OPTIONS ?? '');
