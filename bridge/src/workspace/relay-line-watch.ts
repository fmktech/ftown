import { isIP } from 'node:net';
import { networkInterfaces, uptime } from 'node:os';
import WebSocket from 'ws';

/**
 * Notices that the line to the relay is dead long before the relay's own ping is missed (25 s, and 10 s of patience): when this
 * computer changed its network, or woke up, its old connection gets no word that it leads nowhere.
 *
 * Starting over ends every page's session. So it takes a clear sign: the computer no longer has the address the line uses (on Linux also
 * while its cable is out: nothing passes then), or it stood still for longer than the relay waits. And a second connection must stand
 * first. Silence is no such sign: with lost packets a line that lives is silent for 20 s and more (measured with 10, 15 and 20 s of
 * patience, all of them cut such lines).
 */
const LOOK_MS = 1_000;
/** The relay asks every 25 s and gives up 20 s later: whoever stood still for longer has no connection any more. */
const FORGOTTEN_MS = 45_000;
/** Still, a relay with other limits may answer. */
const WAIT_FORGOTTEN_MS = 3_000;
const SECOND_AGAIN_MS = 2_000;
const SECOND_MAX_MS = 30_000;
const NEW_ADDRESS_AGAIN_MS = 5_000;
/** Starting containers bring new addresses as well. */
const NEW_ADDRESS_MAX_MS = 30_000;
const SECOND_TIMEOUT_MS = 10_000;

/** One connection to the relay. */
export interface RelayLine {
  url: string;
  /** This computer's address of the connection. */
  localAddress?: string;
  bytesRead(): number;
  /** The relay sends `id` back. */
  ask(id: string): void;
  /** Without the farewell that a dead line would hold up for half a minute. */
  end(): void;
}
export interface RelayLineWatchOptions {
  /** Leaves the connection and connects anew. */
  startOver(): void;
  /** While the relay is not connected: a new address is here, so waiting any longer makes no sense. */
  tryNow(): void;
  /** Makes another connection to the relay: this computer's address of it, or null when none stands. */
  second?(url: string): Promise<string | null>;
  interfaces?: typeof networkInterfaces;
  now?: () => number;
  /** In ms. It goes on while the computer sleeps, and setting the clock does not change it. */
  uptime?: () => number;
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
  /** The ask after waking; undefined: nothing says that the relay gave this line up. */
  ask?: string;
  address: string | null; missing: number;
}

export class RelayLineWatch {
  private current?: Watched;
  private addresses = new Set<string>();
  private lookedAt: number;
  private next = 0;
  private checking = false;
  private pause = { until: 0, delay: SECOND_AGAIN_MS };
  private triedAt = -Infinity;
  private untried = false;
  private tryNowPause = { until: 0, delay: NEW_ADDRESS_AGAIN_MS };
  private stopped = false;
  private readonly now: () => number;
  private readonly uptime: () => number;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly options: RelayLineWatchOptions) {
    this.now = options.now ?? (() => performance.now());
    this.uptime = options.uptime ?? (() => uptime() * 1_000);
    this.addresses = this.readAddresses();
    this.lookedAt = this.uptime();
    this.timer = setInterval(() => this.look(), LOOK_MS);
    this.timer.unref?.();
  }

  stop(): void { this.stopped = true; this.current = undefined; clearInterval(this.timer); }

  opened(line: RelayLine): void {
    if (this.stopped) return;
    const now = this.now(), address = canonicalAddress(line.localAddress);
    this.addresses = this.readAddresses();
    this.current = { line, read: line.bytesRead(), quietSince: now,
      // An address that is on no card of this computer (a container, a proxy) tells nothing when it is missing.
      address: address !== null && this.addresses.has(address) ? address : null, missing: 0 };
    this.pause = { until: 0, delay: SECOND_AGAIN_MS };
    this.untried = false;
    this.tryNowPause = { until: 0, delay: NEW_ADDRESS_AGAIN_MS };
  }

  closed(line: RelayLine): void { if (this.current?.line === line) this.current = undefined; }

  answered(line: RelayLine, id: string): void {
    if (this.current?.line === line && this.current.ask === id) this.current.ask = undefined;
  }

  private readAddresses(): Set<string> {
    const found = new Set<string>();
    let cards: ReturnType<typeof networkInterfaces>;
    // The system refuses when this process has no file descriptor left: then what was known last still holds.
    try { cards = (this.options.interfaces ?? networkInterfaces)(); } catch { return this.addresses; }
    for (const entries of Object.values(cards)) for (const entry of entries ?? []) {
      const address = canonicalAddress(entry.address);
      if (address) found.add(address);
    }
    return found;
  }

  look(): void {
    if (this.stopped) return;
    const now = this.now(), up = this.uptime(), late = up - this.lookedAt - LOOK_MS;
    this.lookedAt = up;
    const before = this.addresses, addresses = this.addresses = this.readAddresses();
    const added = [...addresses].some(address => !before.has(address) && !linkLocal(address));
    // Soon again, but a card that comes and goes must not bring a try every time.
    if (added) this.pause = { until: Math.min(this.pause.until, this.triedAt + NEW_ADDRESS_AGAIN_MS), delay: Math.min(this.pause.delay, NEW_ADDRESS_AGAIN_MS) };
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
    if (late > FORGOTTEN_MS) {
      // What arrived meanwhile is read after this look.
      watched.quietSince = now; watched.ask = String(++this.next);
      this.pause = { until: 0, delay: SECOND_AGAIN_MS };
      try { watched.line.ask(watched.ask); } catch { /* The connection reports its own end. */ }
    }
    if (watched.address !== null && addresses !== before) watched.missing = addresses.has(watched.address) ? 0 : watched.missing + 1;
    if (now < this.pause.until) return;
    if (watched.missing >= 2) void this.suspect(watched, 'address');
    else if (watched.ask !== undefined && now - watched.quietSince >= WAIT_FORGOTTEN_MS) void this.suspect(watched, 'sleep');
  }

  private async suspect(watched: Watched, signal: 'address' | 'sleep'): Promise<void> {
    if (this.checking) return;
    this.checking = true; this.triedAt = this.now();
    const read = watched.line.bytesRead();
    const still = () => !this.stopped && this.current === watched &&
      (signal === 'address' ? !this.readAddresses().has(watched.address!) : watched.ask !== undefined && watched.line.bytesRead() === read);
    try {
      const address = await (this.options.second ?? secondConnection)(watched.line.url);
      if (!still()) return;
      if (address === null || (signal === 'address' && canonicalAddress(address) === watched.address)) {
        this.pause = { until: this.now() + this.pause.delay, delay: Math.min(this.pause.delay * 2, SECOND_MAX_MS) };
        return;
      }
      this.options.log?.(`the line is dead (${signal === 'address' ? 'the address it used is gone' : 'this computer slept'}); connecting anew`);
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
    override send(data: string | Uint8Array): void { super.send(data, { compress: false }); }
  };
}

/** Node's own WebSocket follows a proxy from the environment when told to; `ws` does not, so there everything stays as it was. */
export const proxyFromEnvironment = (env = process.env, args = process.execArgv) =>
  env.NODE_USE_ENV_PROXY === '1' || args.includes('--use-env-proxy') || /(^|\s)--use-env-proxy(\s|$)/.test(env.NODE_OPTIONS ?? '');
