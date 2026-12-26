import type { HeldInputView } from '../direct-transport/contract';

/** Longest time from the first held key until the terminal is back. After it nothing is sent by itself. */
export const HOLD_MS = 10_000;
/** Input that was not sent is forgotten after this time: it can be a password. */
export const FORGET_MS = 5 * 60_000;
/** Timers stand still while the computer sleeps, the clock does not: it is looked at this often. */
const LOOK_MS = 5_000;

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
  /** By the clock: when holding ends, or when waiting input is forgotten. */
  private until = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: {
    /** The screen the person sees, as `screenState` tells it; null when none was drawn yet. */
    screen(): string | null;
    send(data: string): void;
    changed(view: HeldInputView | null): void;
    /** Waiting input was forgotten because of its age. */
    forgotten(): void;
  }) {}

  get view(): HeldInputView | null {
    return this.phase === 'idle' ? null : { state: this.phase, characters: this.parts.reduce((sum, part) => sum + [...part].length, 0) };
  }

  /** What the person asked to see or copy. */
  text(): string { this.look(); return this.parts.join(''); }

  /** Earlier input was lost, dropped or not sent. The rest of its line must not follow alone, so nothing is held until `connected`. */
  refuse(): void { this.refused = true; if (this.phase === 'holding') this.wait(); }

  /** False: the input is not held and has to be reported as not sent. */
  add(data: string): boolean {
    this.look();
    if (this.refused || this.phase === 'waiting') return false;
    if (this.phase === 'idle') {
      const seen = this.deps.screen();
      if (seen === null) return false;
      this.seen = seen;
      this.phase = 'holding';
      this.limit(Date.now() + HOLD_MS);
    }
    this.parts.push(data);
    this.report();
    return true;
  }

  /**
   * Takes input that was held elsewhere, with the screen its first key was typed for and that key's time. When something before it may
   * be lost, it waits for the person. False: it is not held and has to be reported as not sent.
   */
  takeOver(parts: string[], screen: string | null, since: number): boolean {
    if (this.phase !== 'idle' || screen === null) return false;
    this.parts = [...parts]; this.seen = screen; this.phase = 'holding';
    this.limit(since + HOLD_MS);
    if (this.refused) this.wait(since); else this.report();
    return true;
  }

  /** The terminal has drawn something. Any difference counts, also one that would be gone again later. */
  screenChanged(): void {
    this.look();
    if (this.phase === 'holding' && this.deps.screen() !== this.seen) this.wait();
  }

  /** The terminal takes input again and has drawn the whole new screen. */
  connected(): void {
    this.screenChanged();
    this.refused = false;
    if (this.phase === 'holding') this.release();
  }

  /** The person sends what waited, after seeing the new screen. */
  sendNow(): void { this.look(); if (this.phase === 'waiting') this.release(); }

  /** Discarded by the person, or the terminal, its session, the unlock or the computer's enrollment ended. */
  clear(): void {
    clearTimeout(this.timer);
    this.parts = []; this.seen = null;
    if (this.phase === 'idle') return;
    this.phase = 'idle';
    this.report();
  }

  private limit(until: number): void {
    this.until = until;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.look(); if (this.phase !== 'idle') this.limit(this.until); }, Math.max(0, Math.min(LOOK_MS, until - Date.now())));
  }

  /** Ends what is over by the clock. */
  private look(): void {
    if (this.phase === 'holding' && Date.now() >= this.until) this.wait(this.until);
    if (this.phase !== 'waiting' || Date.now() < this.until) return;
    this.clear();
    this.refuse();
    this.deps.forgotten();
  }

  private wait(since = Date.now()): void {
    this.phase = 'waiting'; this.seen = null;
    this.limit(since + FORGET_MS);
    this.report();
  }

  private release(): void {
    const parts = this.parts;
    this.clear(); // first, so that nothing can send it twice
    for (const part of parts) this.deps.send(part);
  }

  private report(): void { this.deps.changed(this.view); }
}
