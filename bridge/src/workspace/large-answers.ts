/** So much may be on the way: at first, at least, and at most. */
export const START_CHARS = 64_000;
const LEAST_CHARS = 8_000;
const MOST_CHARS = 1_024_000;
/** What is on the way should be read within this time, and so many ways there and back: a channel needs some to come up to speed. */
const READ_MS = 500;
const WAYS = 3;
/** A way that has become longer is known after this time. */
export const WAY_KEPT_MS = 30_000;
/** A question goes behind so much, or behind a quarter of what may be on the way. */
const ASK_CHARS = 16_000;
/** A page that does not answer gets the next part all the same. */
export const UNANSWERED_MS = 5_000;

export interface Line {
  write(message: string): void;
  /** Asks the page something that it answers when it has read everything written before. Returns how to forget the question. */
  ask(answered: () => void): () => void;
  now?(): number;
  /** Test seam. */
  later?(ms: number, run: () => void): () => void;
}

/**
 * Answers to commands on their way to one page, in order. Of a large one only as many parts are on the way at once as the page reads in
 * about half a second (more when it is far away), so what a terminal prints meanwhile goes in between and does not wait for the whole
 * answer. Small answers wait behind a large one.
 */
export class LargeAnswers {
  private waiting: { parts: string[]; next: number; written(): void }[] = [];
  /** The questions without an answer: how to stop waiting for it. */
  private readonly questions = new Set<{ stop(): void }>();
  private window = START_CHARS;
  private onTheWay = 0;
  private unasked = 0;
  /**
   * How long the way there and back took at the last large answers: the question before each, or a later one that was quicker. The quickest
   * counts: a single one can wait behind something that is not known here.
   */
  private ways: { at: number; took: number }[] = [];
  private closed = false;
  private readonly now: () => number;

  constructor(private readonly line: Line) { this.now = line.now ?? (() => performance.now()); }

  /** `written` is told right before the last part goes out, and never when the answer is dropped. */
  send(parts: string[], written: () => void): void {
    if (this.closed) return;
    if (parts.length === 1 && !this.waiting.length) { written(); this.line.write(parts[0]); return; }
    // Without anything on the way the answer to this tells how far away the page is.
    if (parts.length > 1 && !this.questions.size) this.question();
    this.waiting.push({ parts, next: 0, written });
    this.goOn();
  }

  private goOn(): void {
    while (this.waiting.length) {
      const answer = this.waiting[0], part = answer.parts[answer.next];
      if (this.onTheWay && this.onTheWay + part.length > this.window) { if (this.unasked && !this.questions.size) this.question(); return; }
      if (++answer.next === answer.parts.length) { this.waiting.shift(); answer.written(); }
      this.line.write(part);
      this.onTheWay += part.length; this.unasked += part.length;
      if (this.unasked >= Math.max(ASK_CHARS, this.window / 4) || !this.waiting.length) this.question();
    }
  }

  private question(): void {
    if (this.closed) return; // The line can end while something is written.
    const chars = this.unasked, ahead = this.onTheWay, at = this.now();
    this.unasked = 0;
    const end = (read: boolean) => {
      if (!this.questions.delete(question)) return;
      question.stop();
      this.onTheWay -= chars;
      const now = this.now(), took = now - at, last = this.ways.at(-1);
      if (read) { if (!ahead || !last) this.ways.push({ at: now, took }); else last.took = Math.min(last.took, took); }
      this.ways = this.ways.filter((way, i, all) => i === all.length - 1 || now - way.at < WAY_KEPT_MS);
      const most = READ_MS + (this.ways.length ? WAYS * Math.min(...this.ways.map(way => way.took)) : 0);
      if (chars) {
        // From what was ahead of the question, not from what may be on the way: that is often more, and the window would swing.
        const right = ahead * most / Math.max(1, took);
        const wanted = took > most ? Math.max(this.window / 2, right) : Math.max(this.window, Math.min(this.window * 2, right));
        this.window = Math.min(MOST_CHARS, Math.max(LEAST_CHARS, wanted));
      }
      this.goOn();
    };
    const stopWaiting = this.later(UNANSWERED_MS, () => end(false));
    let forget = () => {};
    const question = { stop: () => { stopWaiting(); forget(); } };
    this.questions.add(question);
    forget = this.line.ask(() => end(true));
  }

  private later(ms: number, run: () => void): () => void {
    if (this.line.later) return this.line.later(ms, run);
    const timer = setTimeout(run, ms); timer.unref?.();
    return () => clearTimeout(timer);
  }

  /** Takes back what has not been written; the caller tells the page. Nobody waits any more for the answers to the questions before. */
  drop(): void {
    this.waiting = [];
    for (const { stop } of this.questions) stop();
    this.questions.clear();
    this.onTheWay = this.unasked = 0;
  }

  close(): void {
    this.closed = true;
    this.drop();
  }
}
