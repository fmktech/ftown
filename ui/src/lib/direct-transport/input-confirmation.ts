/** Pause between two pings, so that a held key does not double the messages: both ends remember each one against replays, up to a limit. */
export const INPUT_PING_GAP_MS = 200;

/**
 * Finds out whether typed input arrived. The connection keeps order and the computer answers every ping, so the answer to a ping
 * sent after some input proves that this input arrived. At most one such ping is on its way; input typed meanwhile waits for the next.
 */
export class InputConfirmation {
  /** Number of the last input, and of the last one that is confirmed. */
  private latest = 0;
  private confirmed = 0;
  private asking = false;
  private askedAt = -Infinity;
  private askTimer: ReturnType<typeof setTimeout> | null = null;
  private waiting: Array<(confirmed: boolean) => void> = [];

  constructor(private readonly ping: (onReply: () => void) => void) {}

  /** Call right after the input was handed to the connection. */
  sent(): void {
    this.latest++;
    if (!this.asking) this.ask();
  }

  /** The first ping after a pause goes at once. */
  private ask(): void {
    this.asking = true;
    const wait = this.askedAt + INPUT_PING_GAP_MS - performance.now();
    if (wait <= 0) this.askNow();
    else this.askTimer = setTimeout(() => { this.askTimer = null; this.askNow(); }, wait);
  }

  private askNow(): void {
    this.askedAt = performance.now();
    const upTo = this.latest;
    this.ping(() => {
      this.asking = false;
      this.confirmed = upTo;
      if (this.confirmed < this.latest) this.ask();
      else this.settle(true);
    });
  }

  /** True as soon as no input waits for its confirmation; false when the connection ended before. */
  settled(): Promise<boolean> {
    if (this.askTimer) { clearTimeout(this.askTimer); this.askTimer = null; this.askNow(); }
    return this.confirmed < this.latest ? new Promise(resolve => { this.waiting.push(resolve); }) : Promise.resolve(true);
  }

  private settle(confirmed: boolean): void { for (const done of this.waiting.splice(0)) done(confirmed); }

  end(): void {
    if (this.askTimer) clearTimeout(this.askTimer);
    this.askTimer = null;
    this.settle(false);
  }
}
