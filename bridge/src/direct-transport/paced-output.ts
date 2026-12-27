import { ENVELOPE_BYTES, LinePace, sealedBytes, WAITING_BYTES } from './line-pace.js';

const LOOK_AGAIN_MS = 100;
/** Not more than one question in this time. Each answer is a message that the computer remembers for a minute, and it remembers a limited number. */
const ASK_EVERY_MS = 40;
/** A page that has not answered at all for so long gets everything. */
const SILENT_MS = 20_000;
/** Output that follows an input this soon is not held back: it may be the letter somebody has typed. */
const TYPED_MS = 300;
const JOINED_LEAST_BYTES = 4_000;
const JOINED_MOST_BYTES = 16_000;

interface Page {
  /** Puts output on its way, and reports it with `wrote`. */
  write(sessionId: string, data: string): void;
  /** Sends a ping, and reports it with `asked`. */
  ping(): void;
  /** Without an answer for a long time nothing is held back any more: the same is to be done as after an answer. */
  moved(): void;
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
  private waiting: { sessionId: string; data: string; bytes: number }[] = [];
  private waitingBytes = 0;
  private readonly typedUntil = new Map<string, number>();
  private stopLooking?: () => void;
  private askedAt = -Infinity;
  private stopAsking?: () => void;
  /** Until the first answer: the timer, afterwards null. */
  private stopWaiting?: (() => void) | null;

  constructor(private readonly page: Page) {
    this.now = page.now ?? (() => performance.now());
    this.pace = new LinePace(this.now);
  }

  push(sessionId: string, data: string): void {
    const bytes = sealedBytes(data);
    this.waiting.push({ sessionId, data, bytes });
    this.waitingBytes += bytes;
    this.goOn();
    if (this.waitingBytes > WAITING_BYTES) this.skip();
  }

  /** Something with output has been given to the line. */
  wrote(data: string): void {
    if (this.pace.wrote(sealedBytes(data) + ENVELOPE_BYTES) || this.pace.slow) this.question();
  }
  asked(): void {
    this.stopAsking?.(); this.stopAsking = undefined;
    this.askedAt = this.now(); this.pace.ask();
    if (this.stopWaiting === undefined) this.stopWaiting = this.later(SILENT_MS, () => { this.pace.giveUp(); this.page.moved(); });
  }
  private question(): void {
    const wait = this.askedAt + ASK_EVERY_MS - this.now();
    if (wait <= 0) this.page.ping(); else this.stopAsking ??= this.later(wait, () => this.page.ping());
  }
  private later(ms: number, run: () => void): () => void {
    if (this.page.later) return this.page.later(ms, run);
    const timer = setTimeout(run, ms); timer.unref?.();
    return () => clearTimeout(timer);
  }
  answered(): void { this.stopWaiting?.(); this.stopWaiting = null; this.pace.answered(); }
  get caughtUp(): boolean { return this.pace.caughtUp; }

  typed(sessionId: string): void { this.typedUntil.set(sessionId, this.now() + TYPED_MS); }

  has(sessionId: string): boolean { return this.waiting.some(item => item.sessionId === sessionId); }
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
      const next = !slow || answered || this.waitingBytes >= most ? this.waiting[0]
        : this.waiting.find(({ sessionId }) => now <= (this.typedUntil.get(sessionId) ?? -Infinity));
      if (!next) {
        if (this.pace.unanswerable) this.question(); // the answer brings us back here
        break;
      }
      this.send(next.sessionId, most);
    }
    this.look();
  }

  /** One message: the next piece of this terminal, with those that wait behind it as long as it stays below `most` bytes. */
  private send(sessionId: string, most: number): void {
    if (!most) { // a good line: each piece as it came
      const { data, bytes } = this.waiting.shift()!;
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
    this.stopWaiting?.(); this.stopWaiting = null;
    this.stopAsking?.(); this.stopAsking = undefined;
    this.stopLooking?.(); this.stopLooking = undefined;
    this.waiting = []; this.waitingBytes = 0; this.typedUntil.clear();
  }
}
