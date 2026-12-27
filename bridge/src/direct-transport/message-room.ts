/** So many messages a second may go to one page in the long run, all terminals and questions together, and so many more at once. */
export const PER_SECOND = 34;
export const AT_MOST = 400;
/** A screen of now goes when there is room for it and for some output behind it. */
const SCREEN = 20;
/** More than this is not made up for. */
const OWED = 50;

/**
 * How many messages one page gets. A page can take only so many, however fast its line is. Programs that print more than that are shown
 * as they are now, about once a second; everything else goes on as it is.
 */
export class MessageRoom {
  private left = AT_MOST;
  private countedAt: number;

  constructor(private readonly now: () => number = () => performance.now()) { this.countedAt = this.now(); }

  /** One message has gone, of any kind. */
  sent(): void { this.count(); this.left = Math.max(-OWED, this.left - 1); }
  /** There is no room for another full message. */
  get used(): boolean { this.count(); return this.left < 1; }
  /** Milliseconds until a screen can go: 0 if it can now. */
  get screenIn(): number { this.count(); return Math.max(0, Math.ceil((SCREEN - this.left) / PER_SECOND * 1000)); }

  private count(): void {
    const now = this.now();
    this.left = Math.min(AT_MOST, this.left + (now - this.countedAt) / 1000 * PER_SECOND);
    this.countedAt = now;
  }
}
