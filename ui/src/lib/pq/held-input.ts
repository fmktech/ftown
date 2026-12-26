/** Longest time from the first held key until the terminal is back. After it nothing is sent by itself. */
export const HOLD_MS = 10_000;
/** Input that was not sent is forgotten after this time: it can be a password. */
export const FORGET_MS = 5 * 60_000;

/** Never carries the input itself, so that it can be kept in page state. */
export interface HeldInputView { state: 'holding' | 'waiting'; characters: number }

/**
 * Input typed for one session while its connection is gone. All of it is sent in its order, once, when the screen that comes
 * back is exactly the one the first key was typed for. Otherwise it waits for the person: a key can answer another question by then.
 * In memory only.
 */
export class HeldInput {
  private parts: string[] = [];
  private phase: 'idle' | 'holding' | 'waiting' = 'idle';
  private seen: string | null = null;
  private refused = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: {
    /** The screen as `screenState` tells it; null without a terminal on the page. */
    screen(): string | null;
    send(data: string): void;
    changed(view: HeldInputView | null): void;
  }) {}

  get view(): HeldInputView | null {
    return this.phase === 'idle' ? null : { state: this.phase, characters: this.parts.reduce((sum, part) => sum + [...part].length, 0) };
  }

  /** What the person asked to see or copy. */
  text(): string { return this.parts.join(''); }

  /** The connection ended with input on its way. More of the same line must not follow it, so nothing is held until `connected`. */
  refuse(): void { this.refused = true; if (this.phase === 'holding') this.wait(); }

  /** False: the input is not held and has to be reported as not sent. */
  add(data: string): boolean {
    if (this.refused || this.phase === 'waiting') return false;
    if (this.phase === 'idle') {
      const seen = this.deps.screen();
      if (seen === null) return false;
      this.seen = seen;
      this.phase = 'holding';
      this.timer = setTimeout(() => this.wait(), HOLD_MS);
    }
    this.parts.push(data);
    this.report();
    return true;
  }

  /** The terminal has drawn something. Any difference counts, also one that would be gone again later. */
  screenChanged(): void { if (this.phase === 'holding' && this.deps.screen() !== this.seen) this.wait(); }

  /** The terminal takes input again and has drawn the whole new screen. */
  connected(): void {
    this.refused = false;
    this.screenChanged();
    if (this.phase === 'holding') this.release();
  }

  /** The person sends what waited, after seeing the new screen. */
  sendNow(): void { if (this.phase === 'waiting') this.release(); }

  /** Discarded by the person, or the terminal, its session, the unlock or the computer's enrollment ended. */
  clear(): void {
    clearTimeout(this.timer);
    this.parts = []; this.seen = null;
    if (this.phase === 'idle') return;
    this.phase = 'idle';
    this.report();
  }

  private wait(): void {
    clearTimeout(this.timer);
    this.phase = 'waiting'; this.seen = null;
    this.timer = setTimeout(() => this.clear(), FORGET_MS);
    this.report();
  }

  private release(): void {
    const parts = this.parts;
    this.clear(); // first, so that nothing can send it twice
    for (const part of parts) this.deps.send(part);
  }

  private report(): void { this.deps.changed(this.view); }
}
