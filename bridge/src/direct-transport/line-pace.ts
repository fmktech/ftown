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
const SLOW_BYTES_PER_SECOND = 100_000;
/** With less ahead of a question its answer tells more about the way than about the speed. */
const TELLING_BYTES = 20 * 1024;
const LITTLE_BYTES = 8 * 1024;
/** A longer way is not believed: the question has waited behind something that is not counted here, like the lists of an opening page. */
const LONGEST_WAY_MS = 1_000;
/** One answer makes a line faster by so much at most: a slow line taken for a fast one is the worse mistake. */
const FASTER = 1.5;
/** Answers this close came together. */
const TOGETHER_MS = 5;
const LATELY_MS = 30_000;

/**
 * How fast one page reads, and how much is on its way there. What the relay or the operating system has taken is not read yet, so
 * only the page's own answers count. Pages of every version answer these pings, in the order they were asked.
 *
 * The time between two answers says nothing: they arrive late and in bunches. How much was ahead of a question and how long its
 * answer took says two things, and the speed is changed only when it contradicts one of them:
 * - All of it has been carried since it was written: the line is at least so fast.
 * - It was not carried sooner than the answer came: the line is at most so fast.
 */
export class LinePace {
  private sent = 0;
  private read = 0;
  private unasked = 0;
  /** When the first byte since the last question was written. */
  private from?: number;
  /** `ahead`: what had not been read when it was asked, itself included; `since`: from when on that can have been carried. */
  private readonly asked: { at: number; from: number; sent: number; ahead: number; since: { written: number; answered: number } }[] = [];
  private lastAnswer = -Infinity;
  /** The one before it that did not come together with it. */
  private answerBefore = -Infinity;
  /** The way there and back: the shortest time an answer took lately. */
  private way = Infinity;
  private ways: { at: number; ms: number }[] = [];
  /** The answer that had most ahead of it lately. */
  private largest = { at: -Infinity, ahead: 0, took: 0 };
  /** Bytes per second, once known. */
  private known?: number;

  constructor(private readonly now: () => number = () => performance.now()) {}

  private get believedWay(): number { return Math.min(this.way, LONGEST_WAY_MS); }
  get speed(): number | undefined { return this.known; }
  get slow(): boolean { return this.known !== undefined && this.known < SLOW_BYTES_PER_SECOND; }
  get limit(): number {
    return this.known === undefined ? START_BYTES : Math.min(MOST_BYTES, Math.max(LEAST_BYTES, AHEAD_S * this.known));
  }

  /** True: a ping is due now. */
  wrote(bytes: number): boolean {
    this.from ??= this.now(); this.sent += bytes; this.unasked += bytes;
    return this.unasked >= Math.min(32 * 1024, this.limit / 4);
  }

  /** A ping goes out, for whatever reason. It is on the line like everything else. */
  ask(): void {
    const at = this.now(), from = this.from ?? at;
    this.sent += ENVELOPE_BYTES; this.unasked = 0; this.from = undefined;
    // What came in one packet behind the last answered question counts as unread, but has been carried: so not since the last answer.
    this.asked.push({ at, from, sent: this.sent, ahead: this.sent - this.read, since: { written: this.asked[0]?.from ?? from, answered: this.answerBefore } });
  }

  /** A question is on its way. */
  get open(): boolean { return this.asked.length > 0; }

  /** Something has been written behind the last ping. */
  get unanswerable(): boolean { return this.unasked > 0; }

  answered(): void {
    const first = this.asked.shift();
    if (!first) return; // nobody asked
    const now = this.now(), took = now - first.at;
    if (now - this.lastAnswer > TOGETHER_MS) this.answerBefore = this.lastAnswer;
    this.read = first.sent; this.lastAnswer = now;
    // The way can become longer. Only questions with little ahead of them can say so: on a slow line all others have waited.
    if (first.ahead < LITTLE_BYTES) {
      const ms = Math.max(0, took - first.ahead / (this.known ?? Infinity) * 1000);
      this.ways = this.ways.filter(one => one.at > now - LATELY_MS && one.ms < ms); this.ways.push({ at: now, ms });
      this.way = this.ways[0]!.ms;
    }
    if (took < this.way) this.way = took; // tells the way, not the speed
    else if (first.ahead >= TELLING_BYTES) this.measured(first, took, now);
  }

  private measured({ ahead, since }: { ahead: number; since: { written: number; answered: number } }, took: number, now: number): void {
    const perSecond = (ms: number) => ahead / Math.max(1, ms) * 1000;
    const least = perSecond(now - Math.max(since.answered, since.written + this.believedWay)), most = Math.max(least, perSecond(took - this.believedWay));
    // Far more came just as fast lately: the way has become longer, not the line slower.
    const { largest, known } = this, lately = largest.at > now - LATELY_MS;
    const longer = lately && largest.ahead >= 2 * ahead && took <= largest.took * 1.1;
    if (!longer && (!lately || ahead >= largest.ahead)) this.largest = { at: now, ahead, took };
    if (known !== undefined) this.known = Math.max(Math.min(least, FASTER * known), longer ? known : Math.min(most, known));
    else if (least >= SLOW_BYTES_PER_SECOND) this.known = least;
    // The first guess is in the middle, when both say about the same: little output says nothing about a good line. No more than
    // before goes on the way for a guess.
    else if (most <= 2 * least) this.known = Math.min(START_BYTES / AHEAD_S, Math.sqrt(least * most));
  }

  /** No more should be put on the way now. */
  get full(): boolean { return this.sent - this.read >= this.limit; }

  /** Everything written so far has been read. */
  get caughtUp(): boolean { return this.read === this.sent; }

  /** What is printed now would be seen too late. `waiting`: bytes that have not been sent. */
  tooFar(waiting: number): boolean {
    return this.known !== undefined && (this.sent - this.read + waiting) / this.known > BEHIND_S;
  }
  /** Milliseconds until the oldest question is late: 0 when it is, Infinity when none is open. */
  get lateIn(): number {
    const first = this.asked[0];
    return first ? Math.max(0, first.at + this.believedWay + LATE_MS - this.now()) : Infinity;
  }
  /** A low speed from before counts only while the page is late now, too. */
  behind(waiting: number): boolean { return this.tooFar(waiting) && this.lateIn === 0; }
}
