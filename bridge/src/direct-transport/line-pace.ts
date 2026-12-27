/** Bytes on the line for one message to a page: the text as JSON, encrypted, and its envelope. With small messages the envelope is most of it. */
export const ENVELOPE_BYTES = 700;
export const sealedBytes = (text: string): number => Math.round(Buffer.byteLength(JSON.stringify(text)) * 1.37);

/** So much may be on the way to a page: while its line is not known, at least, and at most. */
export const START_BYTES = 64 * 1024;
const LEAST_BYTES = 32 * 1024;
export const MOST_BYTES = 192 * 1024;
/** And in between so many seconds of the line. */
const AHEAD_S = 2;
/** So much waits here at most. */
export const WAITING_BYTES = 2 * 1024 * 1024;
/** A page is behind when what is printed now would be seen only so much later. */
const BEHIND_S = 5;
/** An answer is late when it takes so much longer than the way there and back. */
const LATE_MS = 500;
/** The speed is known after so much, and is that of the last answers. */
const KNOWN_BYTES = 32 * 1024;
const REMEMBERED_BYTES = 128 * 1024;
const SLOW_BYTES_PER_SECOND = 100_000;

/**
 * How fast one page reads, and how much is on its way there. What the relay or the operating system has taken is not read yet, so
 * only the page's own answers count. Pages of every version answer these pings, in the order they were asked.
 */
export class LinePace {
  private sent = 0;
  private read = 0;
  private unasked = 0;
  private lastAnswer?: number;
  /** Shortest time an answer took: the way there and back. */
  private delay = Infinity;
  private readonly asked: { sent: number; at: number }[] = [];
  /** Of the answers that came while more was on the way. */
  private measured = { bytes: 0, ms: 0 };

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Bytes per second, once known. */
  get speed(): number | undefined {
    const { bytes, ms } = this.measured;
    return bytes >= KNOWN_BYTES ? bytes / Math.max(ms, 1) * 1000 : undefined;
  }
  get slow(): boolean { return this.speed !== undefined && this.speed < SLOW_BYTES_PER_SECOND; }
  get limit(): number {
    return this.speed === undefined ? START_BYTES : Math.min(MOST_BYTES, Math.max(LEAST_BYTES, AHEAD_S * this.speed));
  }

  /** True: a ping is due now. */
  wrote(bytes: number): boolean {
    this.sent += bytes; this.unasked += bytes;
    return this.unasked >= Math.min(32 * 1024, this.limit / 4);
  }

  /** A ping goes out, for whatever reason. */
  ask(): void { this.unasked = 0; this.asked.push({ sent: this.sent, at: this.now() }); }

  /** Something has been written behind the last ping. */
  get unanswerable(): boolean { return this.unasked > 0; }

  answered(): void {
    const first = this.asked.shift();
    if (!first) return; // nobody asked
    const now = this.now(), bytes = first.sent - this.read;
    this.delay = Math.min(this.delay, now - first.at);
    // The line was busy all the time between two answers only if this question was on it before the one in front had left it.
    // The time between them then tells the speed, however far away the page is. If it stood idle, it is at least as fast as this
    // looks: that counts only when it is more than was known, and never makes a line slow.
    if (this.lastAnswer !== undefined && bytes > 0) {
      const { measured } = this, ms = now - this.lastAnswer, busy = first.at <= this.lastAnswer - this.delay;
      if (busy || bytes / Math.max(ms, 1) * 1000 > (this.speed ?? SLOW_BYTES_PER_SECOND)) { measured.bytes += bytes; measured.ms += ms; }
      const keep = Math.min(1, REMEMBERED_BYTES / Math.max(1, measured.bytes));
      measured.bytes *= keep; measured.ms *= keep;
    }
    this.read = first.sent; this.lastAnswer = now;
  }

  /** No more should be put on the way now. Never for a page that has not answered yet. */
  get full(): boolean { return this.lastAnswer !== undefined && this.sent - this.read >= this.limit; }

  /** Everything written so far has been read. */
  get caughtUp(): boolean { return this.read === this.sent; }

  /** What is printed now would be seen too late. `waiting`: bytes that have not been sent. */
  tooFar(waiting: number): boolean {
    return this.speed !== undefined && (this.sent - this.read + waiting) / this.speed > BEHIND_S;
  }
  /** Milliseconds until the oldest question is late: 0 when it is, Infinity when none is open. */
  get lateIn(): number {
    const first = this.asked[0];
    return first ? Math.max(0, first.at + this.delay + LATE_MS - this.now()) : Infinity;
  }
  /** A low speed from before counts only while the page is late now, too. */
  behind(waiting: number): boolean { return this.tooFar(waiting) && this.lateIn === 0; }
}
