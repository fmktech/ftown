/**
 * Notices that this computer itself stood still: it slept, or the process was stopped. What was sent to it meanwhile waits in its
 * sockets and is read right after waking, before anything tells that a connection has ended.
 */

/** A gap this long between two ticks is a stop. A busy process can cause one as well; then a page is only asked once more. */
export const STOP_GAP_MS = 3_000;
const TICK_MS = 500;

export class StopWatch {
  private stops = 0;
  private wall: number;
  private monotonic: number;

  constructor(private readonly clocks: { wall(): number; monotonic(): number } = { wall: () => Date.now(), monotonic: () => performance.now() }) {
    this.wall = clocks.wall();
    this.monotonic = clocks.monotonic();
  }

  /**
   * The number of stops so far, the one that has just ended included: after waking, sockets can be read before any timer runs.
   * On some systems the monotonic clock stands still during sleep, so either clock is enough.
   */
  count(): number {
    const wall = this.clocks.wall(), monotonic = this.clocks.monotonic();
    if (wall - this.wall > STOP_GAP_MS || monotonic - this.monotonic > STOP_GAP_MS) this.stops++;
    this.wall = wall;
    this.monotonic = monotonic;
    return this.stops;
  }
}

let watch: StopWatch | undefined;
/** The stops of this process. */
export function ownStops(): number {
  if (!watch) {
    const started = watch = new StopWatch();
    setInterval(() => started.count(), TICK_MS).unref();
  }
  return watch.count();
}

/** Waiting for the answer may take as long as all output already queued needs on a slow line. */
export const PROOF_MS = 60_000;
export const MAX_HELD_BYTES = 8 * 1024 * 1024;

/**
 * After a stop, holds what a page has sent until the page answers a question asked after the stop. Then all of it goes on in its
 * order. If the page has given the connection up, no answer comes and nothing of it is taken in: the page has already told the
 * person that it may be lost. Past a limit the connection ends; leaving out the middle and going on would be worse.
 */
export class StopGate<T> {
  private proven: number;
  private asked: number | undefined;
  private held: T[] = [];
  private bytes = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: { ask(): void; giveUp(): void; stops?: () => number; maxBytes?: number; proofMs?: number }) {
    this.proven = this.stops();
  }

  private stops(): number { return (this.options.stops ?? ownStops)(); }

  private ask(stop: number): void {
    this.asked = stop;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.options.giveUp(), this.options.proofMs ?? PROOF_MS);
    this.timer.unref?.();
    this.options.ask();
  }

  /** Whether something is held: what arrives now can have been sent after it. */
  get holds(): boolean { return this.asked !== undefined; }

  /** Whether this may go on now; otherwise it is held. */
  passes(item: T, bytes: number): boolean {
    const stop = this.stops();
    if (stop !== (this.asked ?? this.proven)) this.ask(stop);
    if (this.asked === undefined) return true;
    this.held.push(item);
    this.bytes += bytes;
    if (this.bytes > (this.options.maxBytes ?? MAX_HELD_BYTES)) this.options.giveUp();
    return false;
  }

  /** The page answered the latest question. Returns what goes on now, in its order. */
  answered(): T[] {
    if (this.asked === undefined) return [];
    const stop = this.stops();
    // Stopped once more since the question: this answer may have waited in the socket too.
    if (stop !== this.asked) { this.ask(stop); return []; }
    this.proven = stop;
    const held = this.held;
    this.clear();
    return held;
  }

  /** Drops what is held. */
  clear(): void {
    clearTimeout(this.timer);
    this.asked = undefined;
    this.held = [];
    this.bytes = 0;
  }
}
