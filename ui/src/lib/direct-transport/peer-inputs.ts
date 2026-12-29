import type { DirectMessage, EarlierWriters, TerminalDataHandlers, TerminalInputEvent } from './contract';
import { InputConfirmation, isTypedInput } from './input-confirmation';
import type { InputWriter } from './input-writer';

/** While an answer takes longer than this, letters go together: each message costs far more than its letter. */
const SLOW_MS = 1_000;
/** So much input without an answer says the same, also on a new connection, where text that was held goes out at once. A letter held down in a program that shows nothing gets there too. */
const SLOW_INPUTS = 16;
/** They wait this part of that time for each other, and no longer than the other. */
const TOGETHER_PART = 10;
const TOGETHER_MOST_MS = 500;
/** More at once could look like a paste to a program. */
const TOGETHER_CHARS = 100;
/** Enter and all other keys go alone: with a letter in front of it a program can take Enter for a pasted line. */
// eslint-disable-next-line no-control-regex
const TEXT = /^[^\x00-\x1f\x7f-\x9f]+$/;
/** Only this waits. A word that comes in one piece, suggested, swiped or spoken, goes at once: nothing follows it soon. */
const isLetter = (text: string) => text.length <= 2 && [...text].length === 1;

/** All terminals of a computer are on one connection: a fault of one of them must not end it. */
export function ofOneTerminal(run: () => void): void {
  try { run(); } catch (error) { console.error('A terminal failed', error); }
}

/** Everything one connection does about input: it attaches terminals, sends what they type, and finds out what arrived. */
export class PeerInputs {
  /** Both outlive detach: input typed before the person looked at another session can still be confirmed or lost. */
  private readonly listeners = new Map<string, (event: TerminalInputEvent) => void>();
  private readonly writers = new Map<string, InputWriter>();
  /** Per session the last input that is not the present writer's: the person left the terminal and came back. Its writer is gone, so only this reports it. */
  private readonly earlier = new Map<string, number>();
  /** Per session what is asked about pages before this one. */
  private readonly before = new Map<string, EarlierWriters>();
  /** Whether the computer numbers input. It says so before anything else, so its first other message settles it. A ping comes in any case. */
  private numbered?: boolean;
  /** Whether its output says what it has written. */
  private outputConfirms = false;
  private readonly confirmation: InputConfirmation;

  /** Terminals whose letters wait for more, and when they go. */
  private readonly together = new Map<string, ReturnType<typeof setTimeout>>();

  /** `alive`: the computer has answered input, which proves as much as the answer to a ping. */
  constructor(ping: (onReply: () => void) => void, private readonly send: (message: DirectMessage) => void, private readonly alive: () => void = () => {}) {
    this.confirmation = new InputConfirmation(ping, (event, sessionId) => {
      if (event === 'lost' && sessionId !== undefined && this.numbered !== false && this.writers.get(sessionId)?.follows && this.confirmation.has(this.earlier.get(sessionId) ?? 0)) return;
      for (const [id, listener] of this.listeners) if (sessionId === undefined || id === sessionId) listener(event);
    }, mark => { for (const writer of this.writers.values()) writer.arrived(this, mark); });
  }

  attach(sessionId: string, handlers: TerminalDataHandlers): void {
    this.go(sessionId); // they are of the writer that is here now
    if (handlers.onInputEvent) this.listeners.set(sessionId, handlers.onInputEvent);
    if (this.writers.get(sessionId) !== handlers.writer && this.confirmation.last(sessionId)) this.earlier.set(sessionId, this.confirmation.last(sessionId));
    if (handlers.writer) this.writers.set(sessionId, handlers.writer); else this.writers.delete(sessionId);
    if (handlers.earlier) { this.before.set(sessionId, handlers.earlier); handlers.earlier.again = () => { if (this.before.get(sessionId) === handlers.earlier) this.ask(sessionId); }; }
    else this.before.delete(sessionId);
    if (this.confirmation.isStalled) handlers.onInputEvent?.('stalled');
    this.ask(sessionId);
  }

  /** The person left the terminal, so no more output will tell what arrived. */
  detach(sessionId: string): void {
    this.go(sessionId);
    this.confirmation.hurry(sessionId);
    this.before.delete(sessionId);
    this.send({ kind: 'detach', sessionId });
  }

  private ask(sessionId: string): void {
    this.confirmation.hurry(sessionId);
    const writer = this.writers.get(sessionId);
    const before = this.before.get(sessionId);
    if (this.numbered === false) before?.unanswered();
    for (const asked of before?.asks() ?? []) this.send({ kind: 'attach', sessionId, ...asked, question: true });
    this.send({ kind: 'attach', sessionId, ...writer?.attach(this) });
    if (this.numbered === false) writer?.old(this);
  }

  input(sessionId: string, data: string, typed = isTypedInput(data)): void {
    const writer = this.writers.get(sessionId);
    if (writer && typed && TEXT.test(data)) {
      const letter = isLetter(data);
      if (writer.addTo(this, data, TOGETHER_CHARS)) { if (!letter) this.go(sessionId); return; }
      this.go(sessionId);
      const { answerMs, open } = this.confirmation;
      if (letter && (answerMs > SLOW_MS || open >= SLOW_INPUTS) && writer.collect(this, data, () => this.go(sessionId))) {
        if (!this.together.size) this.watchPage(true);
        this.together.set(sessionId, setTimeout(() => this.go(sessionId), Math.min(TOGETHER_MOST_MS, Math.max(SLOW_MS, answerMs) / TOGETHER_PART)));
        return;
      }
    }
    this.go(sessionId);
    const numbers = writer ? writer.send(this, data, typed, this.confirmation.next) : {};
    if (!numbers) return;
    this.send({ kind: 'input', sessionId, data, ...numbers });
    this.confirmation.sent(sessionId, typed, this.outputConfirms && numbers.n !== undefined);
  }

  /** The letters of all terminals go now: something else follows them, or the page is put away and its timers stand still. */
  readonly lettersFirst = (): void => { for (const sessionId of [...this.together.keys()]) this.go(sessionId); };
  private readonly pageHidden = (): void => { if (document.visibilityState === 'hidden') this.lettersFirst(); };

  private watchPage(on: boolean): void {
    if (typeof document === 'undefined') return;
    const [page, tab] = on ? [document.addEventListener, window.addEventListener] : [document.removeEventListener, window.removeEventListener];
    page.call(document, 'visibilitychange', this.pageHidden);
    tab.call(window, 'pagehide', this.lettersFirst);
  }

  /** Letters that waited for more go now. */
  private go(sessionId: string): void {
    const timer = this.together.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer); this.together.delete(sessionId);
    if (!this.together.size) this.watchPage(false);
    const letters = this.writers.get(sessionId)?.take(this, this.confirmation.next);
    if (!letters) return;
    this.send({ kind: 'input', sessionId, ...letters });
    this.confirmation.sent(sessionId, true, this.outputConfirms);
  }

  /** Call for every message, before it is handled. */
  message(message: DirectMessage): void {
    if (message.kind === 'capabilities') {
      if (message.numberedInput === true) this.numbered = true; else this.isOld();
      this.outputConfirms = message.outputConfirms === true;
    }
    else if (this.numbered === undefined) this.isOld();
    if (message.kind === 'written') {
      const writer = this.writers.get(message.sessionId), before = this.before.get(message.sessionId);
      before?.written(message);
      // The computer answers in the order it is asked, and says nothing to a question that is older than another one it had.
      if (writer?.isAnswer(this, message)) before?.unanswered();
      writer?.written(this, message, () => this.ask(message.sessionId));
    }
    if (message.kind === 'output' && message.n !== undefined) {
      const mark = this.writers.get(message.sessionId)?.wrote(this, message.n) ?? 0;
      if (mark) { this.alive(); this.confirmation.confirm(mark); }
    }
  }

  private isOld(): void {
    if (this.numbered !== undefined) return;
    this.numbered = false;
    for (const before of this.before.values()) before.unanswered();
    for (const writer of this.writers.values()) writer.old(this);
  }

  received(): void { this.confirmation.received(); }
  settled(): Promise<boolean> { this.lettersFirst(); return this.confirmation.settled(); }

  end(): void {
    for (const timer of this.together.values()) clearTimeout(timer);
    if (this.together.size) this.watchPage(false);
    this.together.clear();
    for (const writer of this.writers.values()) writer.ended(this);
    this.confirmation.end();
    this.listeners.clear(); this.writers.clear(); this.earlier.clear(); this.before.clear();
  }
}
