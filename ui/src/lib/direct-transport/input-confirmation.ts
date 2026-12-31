import type { TerminalInputEvent } from './contract';

/** Input without any sign of life from the computer for this long: the connection is shown as not responding. */
export const INPUT_STALL_MS = 5_000;
/** The same for this long: nothing is shown yet, but the connection may be asked. */
export const INPUT_UNHEARD_MS = 2_500;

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

/** How long input waits for output that says it was written, before a ping asks: twice as long as the last confirmation took, within these. */
const OUTPUT_LEAST_MS = 200;
/** Not longer: the answer to the ping has to arrive before the connection is shown as not responding. */
export const OUTPUT_MOST_MS = 500;
/** On a connection this slow the ping goes at once, for the same reason. */
export const OUTPUT_SLOW_MS = 2_000;

/**
 * Finds out whether typed input arrived. The connection keeps order. So the answer to a ping sent after some input proves that this
 * input arrived, and output that says it was written proves the same for all input before it. When such output can be expected, the
 * ping waits a little and is mostly not needed. At most one ping is on its way; input typed meanwhile waits for the next.
 * Knows only which session has unconfirmed input and since when, never the input itself.
 */
export class InputConfirmation {
  /** Typed input that is not confirmed, in order, and when a ping has to ask for it. */
  private unconfirmed: Array<{ sessionId: string; mark: number; at: number; due: number }> = [];
  private latest = 0;
  private confirmed = 0;
  /** A ping is on its way. */
  private asking = false;
  private askedAt = -Infinity;
  private askTimer: ReturnType<typeof setTimeout> | null = null;
  /** How long the last confirmation took. */
  private took = Infinity;
  private stalled = false;
  private waiting: Array<(confirmed: boolean) => void> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** `notify` reaches one session, or every session on this connection without an id. */
  constructor(private readonly ping: (onReply: () => void) => void,
    private readonly notify: (event: TerminalInputEvent, sessionId?: string) => void,
    /** All input up to this number has arrived, typed or not. */
    private readonly arrived: (upTo: number) => void = () => {}) {}

  /** How long the last confirmation took; 0: nobody knows yet. */
  get answerMs(): number { return this.took === Infinity ? 0 : this.took; }

  /** How much typed input is not confirmed. */
  get open(): number { return this.unconfirmed.length; }

  /** The number the next input gets. */
  get next(): number { return this.latest + 1; }

  /** The number of the session's last typed input that is not confirmed; 0: all of it is. */
  last(sessionId: string): number { return this.unconfirmed.findLast(input => input.sessionId === sessionId)?.mark ?? 0; }

  /** Whether everything up to this number has arrived. */
  has(upTo: number): boolean { return this.confirmed >= upTo; }

  /**
   * Call right after the input was handed to the connection. Input nobody typed, such as scrolling, is only waited for in `settled`.
   * `output`: the computer's output will say when it is written.
   */
  sent(sessionId: string, typed = true, output = false): void {
    this.latest++;
    if (!typed) return;
    const at = performance.now();
    const pause = output && this.took <= OUTPUT_SLOW_MS ? Math.min(OUTPUT_MOST_MS, Math.max(OUTPUT_LEAST_MS, 2 * this.took)) : 0;
    this.unconfirmed.push({ sessionId, mark: this.latest, at, due: at + pause });
    this.ask();
    if (!this.timer && !this.stalled) this.watch();
  }

  /** No output will tell about this session's input any more. */
  hurry(sessionId: string): void {
    for (const input of this.unconfirmed) if (input.sessionId === sessionId) input.due = -Infinity;
    this.ask();
  }

  /** Sends the ping when the first input is due: at once, unless output can be expected and nobody waits for all input. */
  private ask(): void {
    if (this.asking) return;
    this.dontAsk();
    if (!this.unconfirmed.length && !this.waiting.length) return;
    const due = this.waiting.length ? -Infinity : this.unconfirmed.reduce((first, input) => Math.min(first, input.due), Infinity);
    const wait = Math.max(due, this.askedAt + INPUT_PING_GAP_MS) - performance.now();
    if (wait <= 0) this.askNow();
    else this.askTimer = setTimeout(() => { this.askTimer = null; this.askNow(); }, wait);
  }

  private dontAsk(): void {
    if (this.askTimer) clearTimeout(this.askTimer);
    this.askTimer = null;
  }

  private askNow(): void {
    this.dontAsk();
    this.asking = true;
    this.askedAt = performance.now();
    const upTo = this.latest;
    this.ping(() => { this.asking = false; this.confirm(upTo); });
  }

  /** Everything up to this number has arrived. */
  confirm(upTo: number): void {
    if (upTo > this.confirmed) {
      this.confirmed = upTo;
      this.arrived(upTo);
      const done = this.unconfirmed.filter(input => input.mark <= upTo);
      this.unconfirmed = this.unconfirmed.slice(done.length);
      if (done.length) this.took = performance.now() - done[0].at;
      const open = new Set(this.unconfirmed.map(input => input.sessionId));
      for (const sessionId of new Set(done.map(input => input.sessionId))) if (!open.has(sessionId)) this.notify('confirmed', sessionId);
      if (!this.unconfirmed.length) this.unwatch();
    }
    if (this.confirmed >= this.latest) this.settle(true);
    this.ask();
  }

  /** Anything that arrives proves that the connection is only slow, not dead. */
  received(): void {
    if (this.stalled) { this.stalled = false; this.notify('responding'); }
    if (this.unconfirmed.length) this.watch();
  }

  private watch(): void {
    this.unwatch();
    this.timer = setTimeout(() => {
      this.timer = setTimeout(() => { this.timer = null; this.stalled = true; this.notify('stalled'); }, INPUT_STALL_MS - INPUT_UNHEARD_MS);
      this.notify('unheard');
    }, INPUT_UNHEARD_MS);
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
    if (!this.asking) this.askNow();
    return settled;
  }

  private settle(confirmed: boolean): void { for (const done of this.waiting.splice(0)) done(confirmed); }

  /** The connection ended: nobody can say any more whether this input arrived. */
  end(): void {
    this.unwatch();
    this.dontAsk();
    if (this.stalled) { this.stalled = false; this.notify('responding'); }
    const lost = new Set(this.unconfirmed.map(input => input.sessionId));
    this.unconfirmed = [];
    for (const sessionId of lost) this.notify('lost', sessionId);
    this.settle(false);
  }
}
