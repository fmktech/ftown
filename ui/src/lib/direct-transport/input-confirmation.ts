import type { TerminalInputEvent } from './contract';

/** Input without any sign of life from the computer for this long: the connection is shown as not responding. */
export const INPUT_STALL_MS = 5_000;

/** Pause between two pings, so that a held key does not double the messages: both ends remember each one against replays, up to a limit. */
export const INPUT_PING_GAP_MS = 200;

/**
 * What xterm reports by itself while nobody types: focus changes, mouse reports, and answers to queries of the program in the
 * terminal (device attributes, cursor position, colours, settings). Also runs on pasted text, so no part may match in two ways.
 */
// eslint-disable-next-line no-control-regex
const AUTOMATIC_REPORT = /^(?:\x1b\[[IO]|\x1b\[<[\d;]+[Mm]|\x1b\[M[^]{3}|\x1b\[[?>][\d;]*c|\x1b\[\??[\d;]+(?:R|n|\$y)|\x1b[P\]][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

/** Whether losing this input means losing something the person did on the keyboard. */
export function isTypedInput(data: string): boolean { return data !== '' && !AUTOMATIC_REPORT.test(data); }

/**
 * Finds out whether typed input arrived. The connection keeps order and the computer answers every ping, so the answer to a ping
 * sent after some input proves that this input arrived. At most one such ping is on its way; input typed meanwhile waits for the next.
 * Knows only which session has unconfirmed input, never the input itself.
 */
export class InputConfirmation {
  /** Per session the number of its last input that is not confirmed yet. */
  private readonly unconfirmed = new Map<string, number>();
  private latest = 0;
  private confirmed = 0;
  private asking = false;
  private askedAt = -Infinity;
  private askTimer: ReturnType<typeof setTimeout> | null = null;
  private stalled = false;
  private waiting: Array<(confirmed: boolean) => void> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** `notify` reaches one session, or every session on this connection without an id. */
  constructor(private readonly ping: (onReply: () => void) => void,
    private readonly notify: (event: TerminalInputEvent, sessionId?: string) => void,
    /** All input up to this number has arrived, typed or not. */
    private readonly arrived: (upTo: number) => void = () => {}) {}

  /** The number the next input gets. */
  get next(): number { return this.latest + 1; }

  /** The number of the session's last typed input that is not confirmed; 0: all of it is. */
  last(sessionId: string): number { return this.unconfirmed.get(sessionId) ?? 0; }

  /** Whether everything up to this number has arrived. */
  has(upTo: number): boolean { return this.confirmed >= upTo; }

  /** Call right after the input was handed to the connection. Input nobody typed, such as scrolling, is only waited for in `settled`. */
  sent(sessionId: string, typed = true): void {
    this.latest++;
    if (!typed) return;
    this.unconfirmed.set(sessionId, this.latest);
    if (!this.asking) this.ask();
    if (!this.timer && !this.stalled) this.watch();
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
      this.arrived(upTo);
      for (const [sessionId, input] of [...this.unconfirmed]) {
        if (input > upTo) continue;
        this.unconfirmed.delete(sessionId);
        this.notify('confirmed', sessionId);
      }
      if (!this.unconfirmed.size) this.unwatch();
      if (this.unconfirmed.size || (this.waiting.length && this.confirmed < this.latest)) this.ask();
      else this.settle(true);
    });
  }

  /** Anything that arrives proves that the connection is only slow, not dead. */
  received(): void {
    if (this.stalled) { this.stalled = false; this.notify('responding'); }
    if (this.unconfirmed.size) this.watch();
  }

  private watch(): void {
    this.unwatch();
    this.timer = setTimeout(() => { this.timer = null; this.stalled = true; this.notify('stalled'); }, INPUT_STALL_MS);
  }

  private unwatch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  get isStalled(): boolean { return this.stalled; }

  /** True as soon as all input has arrived, typed or not; false when the connection ended before. */
  settled(): Promise<boolean> {
    if (this.confirmed >= this.latest) return Promise.resolve(true);
    const settled = new Promise<boolean>(resolve => { this.waiting.push(resolve); });
    if (this.askTimer) { clearTimeout(this.askTimer); this.askTimer = null; }
    else if (this.asking) return settled;
    this.asking = true;
    this.askNow();
    return settled;
  }

  private settle(confirmed: boolean): void { for (const done of this.waiting.splice(0)) done(confirmed); }

  /** The connection ended: nobody can say any more whether this input arrived. */
  end(): void {
    this.unwatch();
    if (this.askTimer) clearTimeout(this.askTimer);
    this.askTimer = null;
    if (this.stalled) { this.stalled = false; this.notify('responding'); }
    const lost = [...this.unconfirmed.keys()];
    this.unconfirmed.clear();
    for (const sessionId of lost) this.notify('lost', sessionId);
    this.settle(false);
  }
}
