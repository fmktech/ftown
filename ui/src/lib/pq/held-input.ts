import type { HeldInputView } from '../direct-transport/contract';

/** Longest time from the first held key until the terminal is back. After it nothing is sent by itself. */
export const HOLD_MS = 10_000;
/** Input that was not sent is forgotten after this time: it can be a password. */
export const FORGET_MS = 5 * 60_000;
/** All that waits together. A part that does not fit is not held, and nothing after it. */
export const MAX_HELD_CHARS = 1_000_000;
/** Timers stand still while the computer sleeps, the clock does not: it is looked at this often. */
const LOOK_MS = 5_000;

/**
 * Keys that stop or leave something. Only an input made of nothing else counts: arrow keys begin with Esc too, and a paste is text. After a gap
 * nobody can say what they would hit, and a command before one must not run without the key that was to stop it.
 */
const STOP_KEYS: ReadonlyMap<string, string> = new Map([['\x03', 'Ctrl-C'], ['\x04', 'Ctrl-D'], ['\x1a', 'Ctrl-Z'], ['\x1c', 'Ctrl-\\'], ['\x1b', 'Esc']]);

/** What was typed without a gap: nothing typed in between went to the terminal, was lost or did not fit. */
class Block {
  readonly parts: string[] = [];
  size = 0;
  characters = 0;
  /** The first key in it that stops something. With one, nothing goes by itself. */
  stopKey?: string;
  private breaks = 0;
  private last = '';

  /** This block, with input in front of it that was typed just before. */
  after(parts: string[]): Block {
    const block = new Block();
    for (const part of [...parts, ...this.parts]) block.add(part);
    return block;
  }

  add(data: string): void {
    if (!data) return;
    this.parts.push(data);
    this.size += data.length;
    if ([...data].every(key => STOP_KEYS.has(key))) this.stopKey ??= STOP_KEYS.get(data[0]);
    for (const key of data) {
      this.characters++;
      if (key === '\r' || (key === '\n' && this.last !== '\r')) this.breaks++;
      this.last = key;
    }
  }

  get lines(): number { return this.breaks + (this.last === '\r' || this.last === '\n' ? 0 : 1); }
}

/**
 * Input typed for one session while its connection is gone. All of it is sent in its order, once, when the screen that comes
 * back is exactly the one the first key was typed for, and no key in it stops something. Otherwise it waits for the person: a key can answer another question by then.
 * What is typed after a gap waits as a block of its own, so that nobody sends a line that was never typed. In memory only.
 */
export class HeldInput {
  /** While holding there is exactly one. */
  private blocks: Block[] = [];
  private phase: 'idle' | 'holding' | 'waiting' = 'idle';
  private seen: string | null = null;
  /** Earlier input was lost: what follows waits for the person. */
  private lost = false;
  private closed = false;
  private apart = false;
  private full = false;
  /** Where the block belongs that follows the last input sent directly. It may not exist yet. */
  private place = 0;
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

  /** The oldest block, which Send and Discard act on, and how much was typed after it. */
  get view(): HeldInputView | null {
    if (this.phase === 'idle') return null;
    const [first, ...others] = this.blocks, later = others.reduce((sum, block) => sum + block.characters, 0);
    return { state: this.phase, characters: first.characters, ...(first.lines > 1 && { lines: first.lines }), ...(first.stopKey && { key: first.stopKey }), ...(later && { later }), ...(this.full && { full: true }) };
  }

  /** What the person asked to see or copy. */
  text(): string { this.look(); return this.blocks[0]?.parts.join('') ?? ''; }

  /** Earlier input was lost, dropped or not sent. The rest of its line must not follow by itself: it waits, until `connected`. */
  refuse(): void { this.lost = true; this.gap(); if (this.phase === 'holding') this.wait(); }

  /** Nothing is held until `connected`: the person discarded it, or nothing typed before may reach this computer. */
  close(): void { this.closed = true; }

  /** Something typed took another way. */
  gap(): void { this.apart = true; }

  /** Typed input goes to the terminal directly. */
  direct(): void { this.gap(); this.place = this.blocks.length; }

  /** Whether the oldest block follows the last input sent directly, with nothing older waiting. */
  get follows(): boolean { return this.place === 0; }

  /**
   * Takes back input that was sent directly and not written. It goes in front of what was typed after it. `person`: it must not go by
   * itself. `cut`: what was typed after it does not follow on it. False: it is not held and has to be reported as not sent.
   */
  takeBack(parts: string[], screen: string | null, since: number, person: boolean, cut: boolean): boolean {
    this.look();
    if (this.closed || !parts.length || !this.fits(parts.reduce((sum, part) => sum + part.length, 0))) return false;
    const next = this.blocks[this.place], block = (cut ? undefined : next ?? new Block())?.after(parts) ?? new Block().after(parts);
    this.blocks.splice(this.place, cut || !next ? 0 : 1, block);
    if (!next) this.apart = cut;
    if (this.phase === 'waiting') { this.limit(Date.now() + FORGET_MS); this.report(); return true; }
    this.phase = 'holding'; this.seen = screen; this.until = since + HOLD_MS;
    if (person || cut || this.lost || screen === null || block.stopKey) { this.wait(); return true; }
    this.limit(this.until); this.report();
    return true;
  }

  /** False: the input is not held and has to be reported as not sent. */
  add(data: string): boolean {
    this.look();
    if (this.closed || this.full) return false;
    if (this.phase === 'idle' && this.deps.screen() === null) return false;
    if (!this.fits(data.length)) return false;
    if (this.phase === 'idle') {
      this.seen = this.deps.screen();
      this.blocks = [new Block()]; this.apart = false;
      this.phase = this.lost ? 'waiting' : 'holding';
      if (this.phase === 'holding') this.limit(Date.now() + HOLD_MS);
    }
    this.append([data]);
    return true;
  }

  /**
   * Takes input that was held elsewhere, with the screen its first key was typed for and that key's time. When something before it may
   * be lost, or older input waits, it waits for the person. False: it is not held and has to be reported as not sent.
   */
  takeOver(parts: string[], screen: string | null, since: number): boolean {
    this.look();
    if (this.closed || this.full || this.phase === 'holding' || (this.phase === 'idle' && screen === null)) return false;
    if (!this.fits(parts.reduce((sum, part) => sum + part.length, 0))) return false;
    if (this.phase === 'waiting') this.apart = true;
    else {
      this.seen = screen; this.phase = this.lost ? 'waiting' : 'holding';
      this.blocks = [new Block()]; this.apart = false;
      if (this.phase === 'holding') this.limit(since + HOLD_MS);
    }
    this.append(parts);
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
    this.lost = this.closed = false;
    if (this.phase === 'holding') this.release();
  }

  /** The person sends the oldest block, after seeing the new screen. */
  sendNow(): void { this.look(); if (this.phase === 'waiting') this.release(); }

  /** The person drops the oldest block. */
  discard(): void { this.look(); this.next(); }

  /** The terminal, its session, the unlock or the computer's enrollment ended. */
  clear(): void {
    clearTimeout(this.timer);
    this.blocks = []; this.seen = null; this.full = false; this.place = 0;
    if (this.phase === 'idle') return;
    this.phase = 'idle';
    this.report();
  }

  /** Too much: what is held already must not go by itself without the rest. */
  private fits(more: number): boolean {
    if (this.blocks.reduce((sum, block) => sum + block.size, more) <= MAX_HELD_CHARS) return true;
    if (this.phase === 'idle') return false;
    this.full = this.apart = true;
    if (this.phase === 'holding') this.wait(); else this.report();
    return false;
  }

  private append(parts: string[]): void {
    if (this.apart) { this.blocks.push(new Block()); this.apart = false; }
    for (const part of parts) this.blocks.at(-1)!.add(part);
    if (this.phase === 'holding' && this.blocks[0].stopKey) { this.wait(); return; }
    if (this.phase === 'waiting') this.limit(Date.now() + FORGET_MS);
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
    const parts = this.blocks[0].parts;
    this.next(); // first, so that nothing can send it twice
    for (const part of parts) this.deps.send(part);
  }

  private next(): void {
    if (this.blocks.length < 2) { this.clear(); return; }
    this.blocks.shift(); this.full = false; this.place = Math.max(0, this.place - 1);
    this.report();
  }

  private report(): void { this.deps.changed(this.view); }
}
