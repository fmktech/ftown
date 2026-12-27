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
/** What was written in one go. */
const ONE_GO_BYTES = 8 * 1024;
const ONE_GO_MS = 5;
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
  private readonly asked: { sent: number; at: number; from: number; to: number }[] = [];
  /** When the first and the last byte since the last question were written. The question itself can come later. */
  private from?: number;
  private to = 0;
  /** Nothing is limited for a page that has not answered for so long. */
  private silent = false;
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
    this.to = this.now(); this.from ??= this.to;
    this.sent += bytes; this.unasked += bytes;
    return this.unasked >= Math.min(32 * 1024, this.limit / 4);
  }

  /** A ping goes out, for whatever reason. */
  ask(): void {
    const at = this.now();
    this.asked.push({ sent: this.sent, at, from: this.from ?? at, to: this.from === undefined ? at : this.to });
    this.unasked = 0; this.from = undefined;
  }

  /** The page has never answered, and is not waited for any longer. Every page should answer: this is only so that none gets nothing. */
  giveUp(): void { this.silent = this.lastAnswer === undefined; }

  /** Something has been written behind the last ping. */
  get unanswerable(): boolean { return this.unasked > 0; }

  answered(): void {
    const first = this.asked.shift();
    if (!first) return; // nobody asked
    const now = this.now(), bytes = first.sent - this.read;
    const shortest = now - first.at < this.delay;
    this.delay = Math.min(this.delay, now - first.at);
    // The line began with these bytes when it was done with the ones before or, if it stood idle, when they were given to it. The
    // first answer after an idle time counts too: answers can arrive together, and are right only in the sum. But then only much
    // that was written in one go says something, and never the answer that has just set the shortest way.
    const given = first.from + this.delay, before = this.lastAnswer ?? -Infinity;
    if (bytes > 0 && !shortest && (given <= before || (bytes >= ONE_GO_BYTES && first.to - first.from <= ONE_GO_MS))) {
      const { measured } = this;
      measured.bytes += bytes; measured.ms += now - Math.max(before, given);
      const keep = Math.min(1, REMEMBERED_BYTES / measured.bytes);
      measured.bytes *= keep; measured.ms *= keep;
    }
    this.read = first.sent; this.lastAnswer = now; this.silent = false;
  }

  /** No more should be put on the way now. */
  get full(): boolean { return !this.silent && this.sent - this.read >= this.limit; }

  /** Everything written so far has been read. */
  get caughtUp(): boolean { return this.silent || this.read === this.sent; }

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
