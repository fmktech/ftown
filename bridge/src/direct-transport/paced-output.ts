import { ENVELOPE_BYTES, LinePace, sealedBytes, WAITING_BYTES } from './line-pace.js';

const LOOK_AGAIN_MS = 100;
/** Not more than one question in this time, of all pages together. */
export const ASK_EVERY_MS = 60;
const ASKED_LATELY_MS = 1_000;
/** Longer than between two messages of a program that goes on printing. */
export const CARRIED_MS = 40;
/** Output that follows an input this soon is not held back: it may be the letter somebody has typed. */
const TYPED_MS = 300;
/** Nothing is held back longer on a slow line once an answer comes: other terminals can keep the page busy all the time. */
const HELD_MOST_MS = 1_000;
const JOINED_LEAST_BYTES = 4_000;
const JOINED_MOST_BYTES = 16_000;
const FLOOD_BYTES = 1.5 * 1024 * 1024;
/** Or, on a good line, what the page reads in this time: sooner than the whole page counts as behind. */
const FLOOD_S = 3;
/** On a good line a terminal with no more than this goes before those that print much. */
const LITTLE_BYTES = 8_000;

interface Page {
  /** Puts output on its way, and reports it with `wrote`. */
  write(sessionId: string, data: string): void;
  /** Sends a ping, and reports it with `asked`. */
  ping(): void;
  /** How many pages are being asked now. They share the questions. */
  asking?(): number;
  /** The page is too far behind: what waited for these sessions is gone. */
  skip(sessionIds: string[]): void;
  now?(): number;
  /** Test seam. */
  later?(ms: number, run: () => void): () => void;
}

/**
 * Terminal output on its way to one page. As much is under way as the page reads in two seconds; the rest waits here, in order for
 * each terminal. On a slow line small pieces of one terminal wait for the page's answer and go together, because each message costs
 * more than a line of text.
 */
export class PacedOutput {
  private readonly pace: LinePace;
  private readonly now: () => number;
  private waiting: { sessionId: string; data: string; bytes: number; at: number }[] = [];
  private waitingBytes = 0;
  private readonly typedUntil = new Map<string, number>();
  private stopLooking?: () => void;
  private askedAt = -Infinity;
  private stopAsking?: () => void;

  constructor(private readonly page: Page) {
    this.now = page.now ?? (() => performance.now());
    this.pace = new LinePace(this.now);
  }

  push(sessionId: string, data: string): void {
    const bytes = sealedBytes(data);
    this.waiting.push({ sessionId, data, bytes, at: this.now() });
    this.waitingBytes += bytes;
    this.goOn();
    if (this.waitingBytes > WAITING_BYTES) this.skip();
  }

  /**
   * Something with output is given to the line. `carries`: it can carry a question to the page, so call this before it goes.
   * True: it has to; that question is counted as asked. Otherwise call it when it has gone: a ping may follow at once.
   */
  wrote(data: string, carries = false): boolean {
    // On a slow line each question and its answer take room from the output: one at a time, unless much has been written since.
    if (!this.pace.wrote(sealedBytes(data) + ENVELOPE_BYTES) && !(this.pace.slow && !this.pace.open)) return false;
    if (!carries) { this.question(); return false; }
    if (this.askIn() <= 0) { this.asked(); return true; }
    this.question(CARRIED_MS);
    return false;
  }
  asked(): void {
    this.stopAsking?.(); this.stopAsking = undefined;
    this.askedAt = this.now(); this.pace.ask();
  }
  get askedLately(): boolean { return this.now() - this.askedAt < ASKED_LATELY_MS; }
  private askIn(): number { return this.askedAt + ASK_EVERY_MS * Math.max(1, this.page.asking?.() ?? 1) - this.now(); }
  /** `more`: so much longer the ping waits for output that can carry the question. */
  private question(more = 0): void {
    const wait = this.askIn();
    if (wait <= 0) this.page.ping(); else this.stopAsking ??= this.later(wait + more, () => this.page.ping());
  }
  private later(ms: number, run: () => void): () => void {
    if (this.page.later) return this.page.later(ms, run);
    const timer = setTimeout(run, ms); timer.unref?.();
    return () => clearTimeout(timer);
  }
  answered(): void { this.pace.answered(); }
  get caughtUp(): boolean { return this.pace.caughtUp; }

  typed(sessionId: string): void { this.typedUntil.set(sessionId, this.now() + TYPED_MS); }

  has(sessionId: string): boolean { return this.waiting.some(item => item.sessionId === sessionId); }
  /** Far more is printed than the page reads. What waits would hold up the other terminals. */
  get floods(): boolean { return this.waitingBytes > (this.pace.slow ? FLOOD_BYTES : Math.min(FLOOD_BYTES, FLOOD_S * (this.pace.speed ?? Infinity))); }
  get empty(): boolean { return !this.waiting.length; }

  /** Nothing is owed to the page for this session any more. */
  forget(sessionId: string): void {
    this.waiting = this.waiting.filter(item => item.sessionId !== sessionId);
    this.waitingBytes = this.waiting.reduce((sum, item) => sum + item.bytes, 0);
  }
  detach(sessionId: string): void { this.forget(sessionId); this.typedUntil.delete(sessionId); }

  /** Puts waiting output on its way as the page reads. */
  goOn(): void {
    const answered = this.pace.caughtUp;
    while (this.waiting.length && !this.pace.full) {
      const { slow } = this.pace, now = this.now();
      const most = slow ? Math.min(JOINED_MOST_BYTES, Math.max(JOINED_LEAST_BYTES, this.pace.speed! / 2)) : 0;
      const next = !slow ? this.little() ?? this.waiting[0] : answered || this.waitingBytes >= most || now - this.waiting[0].at >= HELD_MOST_MS ? this.waiting[0]
        : this.waiting.find(({ sessionId }) => now <= (this.typedUntil.get(sessionId) ?? -Infinity));
      if (!next) {
        if (this.pace.unanswerable && !(slow && this.pace.open)) this.question(); // the answer brings us back here
        break;
      }
      this.send(next.sessionId, most);
    }
    if (this.pace.slow && this.pace.unanswerable && !this.pace.open) this.question(); // what was written behind the last one
    this.look();
  }

  /** The first piece of a terminal with little output, when others have much. */
  private little(): (typeof this.waiting)[number] | undefined {
    if (this.waitingBytes <= LITTLE_BYTES) return undefined;
    const bytes = new Map<string, number>();
    for (const item of this.waiting) bytes.set(item.sessionId, (bytes.get(item.sessionId) ?? 0) + item.bytes);
    return bytes.size > 1 ? this.waiting.find(({ sessionId }) => bytes.get(sessionId)! <= LITTLE_BYTES) : undefined;
  }

  /** One message: the next piece of this terminal, with those that wait behind it as long as it stays below `most` bytes. */
  private send(sessionId: string, most: number): void {
    if (!most && this.waiting.length > 1) most = JOINED_MOST_BYTES; // more is here than a good line takes
    if (!most) { // a good line: each piece as it came
      const [{ data, bytes }] = this.waiting.splice(this.waiting.findIndex(item => item.sessionId === sessionId), 1) as [(typeof this.waiting)[number]];
      this.waitingBytes -= bytes;
      this.page.write(sessionId, data);
      return;
    }
    const parts: string[] = [];
    let bytes = 0, open = true;
    this.waiting = this.waiting.filter(item => {
      if (!open || item.sessionId !== sessionId) return true;
      if (parts.length && bytes + item.bytes > most) { open = false; return true; }
      parts.push(item.data); bytes += item.bytes;
      return false;
    });
    this.waitingBytes -= bytes;
    this.page.write(sessionId, parts.join(''));
  }

  private look(): void {
    const { lateIn } = this.pace;
    if (this.stopLooking || lateIn === Infinity || !this.pace.tooFar(this.waitingBytes)) return;
    // Also when the page is late already: the answers may be here and only wait for this process, which was busy.
    this.stopLooking = this.later(lateIn + LOOK_AGAIN_MS, () => {
      this.stopLooking = undefined;
      if (this.pace.behind(this.waitingBytes)) this.skip(); else this.look();
    });
  }

  private skip(): void {
    this.stopLooking?.(); this.stopLooking = undefined;
    const sessions = [...new Set(this.waiting.map(item => item.sessionId))];
    this.waiting = []; this.waitingBytes = 0;
    this.page.skip(sessions);
  }

  stop(): void {
    this.stopAsking?.(); this.stopAsking = undefined;
    this.stopLooking?.(); this.stopLooking = undefined;
    this.waiting = []; this.waitingBytes = 0; this.typedUntil.clear();
  }
}
