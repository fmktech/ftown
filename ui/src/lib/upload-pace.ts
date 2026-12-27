/** An answer should not take longer than this beyond the way there and back: everything else on the line waits behind a piece. */
export const GOAL_MS = 1_000;
const FIRST_BYTES = 16 * 1024;
const LEAST_MS = 1;

/**
 * How much of an upload may be under way to one computer at once. The time of an answer is the only measure: it holds the way, the speed of the
 * line and whatever else waits on it, such as a long paste. Uploads to the same computer share one, and a later one begins with what is known.
 */
export class UploadPace {
  /** Bytes that may be under way, in image bytes. */
  private allowed = FIRST_BYTES;
  private underWay = 0;
  /** The way there and back without the bytes, as far as answers with more and with less under way tell. */
  private way = 0;
  private smallest?: { bytes: number; ms: number };
  private waiting: Array<() => void> = [];

  constructor(private readonly most: number) {}

  /** Bytes for the next piece in whole units, or 0 when it has to wait for an answer. */
  next(unit: number, largest: number): number {
    if (this.underWay && this.underWay >= this.allowed) return 0;
    // Two pieces share what is allowed, so that the line does not stand still while an answer comes back.
    const bytes = Math.min(largest, Math.max(unit, Math.floor(this.allowed / 2 / unit) * unit));
    return !this.underWay || this.underWay + bytes <= Math.max(1.5 * this.allowed, 2 * unit) ? bytes : 0;
  }

  /** Call `done` with whether the piece was answered. */
  begin(bytes: number): (answered: boolean) => void {
    this.underWay += bytes;
    const at = Date.now(), before = this.underWay;
    let over = false;
    return answered => {
      if (over) return;
      over = true;
      this.underWay -= bytes;
      if (answered) this.learn(before, bytes, Math.max(LEAST_MS, Date.now() - at));
      else { this.allowed = Math.min(this.allowed / 2, FIRST_BYTES); this.smallest = undefined; this.way = 0; }
      for (const go of this.waiting.splice(0)) go();
    };
  }

  /** Until an answer has come, or something else says that it is worth looking again. */
  room(): Promise<void> { return new Promise(resolve => { this.waiting.push(resolve); }); }

  private learn(before: number, bytes: number, ms: number): void {
    const { smallest } = this, now = { bytes: before, ms };
    if (smallest && before !== smallest.bytes) {
      const [less, more] = before < smallest.bytes ? [now, smallest] : [smallest, now];
      const way = Math.min(less.ms, Math.max(0, less.ms - (more.ms - less.ms) * less.bytes / (more.bytes - less.bytes)));
      this.way = (this.way + way) / 2; // one answer alone can mislead
    }
    if (!smallest || before < smallest.bytes || (before === smallest.bytes && ms < smallest.ms)) this.smallest = now;
    const ratio = GOAL_MS / Math.max(LEAST_MS, ms - this.way);
    this.allowed = Math.min(this.most, ratio >= 2 ? this.allowed + bytes : Math.min(2 * this.allowed, Math.max(before * ratio, this.allowed / 4)));
  }
}
