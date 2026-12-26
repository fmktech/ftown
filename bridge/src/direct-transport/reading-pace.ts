/** A ping goes out behind about this much output. The page answers it when it has read everything before it. */
export const ASK_AFTER_BYTES = 32 * 1024;
/** Less than this on the way is never too much, whatever the line does. */
export const BEHIND_BYTES = 64 * 1024;
/** So much is on the way to a page at most, as on a normal relay line; more output waits here until the page has read. */
export const ON_THE_WAY_BYTES = 192 * 1024;
/** So much waits here at most. */
export const WAITING_BYTES = 2 * 1024 * 1024;
/** The page is behind when it reads this much later than the line's own delay explains. */
export const BEHIND_MS = 1_000;

/**
 * How far one page is behind with reading. What the relay or the operating system has taken is not read yet, so only the page's
 * own answers count. Pages of every version answer these pings, in the order they were asked.
 */
export class ReadingPace {
  private sent = 0;
  private read = 0;
  private unasked = 0;
  /** Shortest time an answer took: the way there and back. */
  private delay = Infinity;
  private readonly asked: { sent: number; at: number }[] = [];

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** True: a ping is due now. */
  wrote(bytes: number): boolean {
    this.sent += bytes; this.unasked += bytes;
    return this.unasked >= ASK_AFTER_BYTES;
  }

  /** A ping goes out, for whatever reason. */
  ask(): void { this.unasked = 0; this.asked.push({ sent: this.sent, at: this.now() }); }

  answered(): void {
    const first = this.asked.shift();
    if (!first) return; // nobody asked
    this.read = first.sent;
    this.delay = Math.min(this.delay, this.now() - first.at);
  }

  get behind(): boolean {
    const first = this.asked[0];
    return first !== undefined && this.sent - this.read >= BEHIND_BYTES && this.now() - first.at > this.delay + BEHIND_MS;
  }

  /** No more should be put on the way now. */
  get full(): boolean { return this.sent - this.read >= ON_THE_WAY_BYTES; }

  /** Everything written so far has been read. */
  get caughtUp(): boolean { return this.read === this.sent; }
}
