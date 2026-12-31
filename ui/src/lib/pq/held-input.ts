import type { HeldInputView } from '../direct-transport/contract';
import type { Span } from '../direct-transport/input-writer';
import { isPlain, type OwnChange } from '../direct-transport/typed-line';

/** Longest time from the first held key until the terminal is back. After it nothing is sent by itself. */
export const HOLD_MS = 10_000;
/** Input that was not sent is forgotten after this time: it can be a password. */
export const FORGET_MS = 5 * 60_000;
/** All that waits together. A part that does not fit is not held, and nothing after it. */
export const MAX_HELD_CHARS = 1_000_000;
/** Timers stand still while the computer sleeps, the clock does not: it is looked at this often. */
const LOOK_MS = 5_000;
/** The screen has to stay as it is for this long when it differs, by letters of the person alone, from the one the input was typed for. */
export const QUIET_MS = 300;

/**
 * Keys that stop or leave something. Only an input made of nothing else counts: arrow keys begin with Esc too, and a paste is text. After a gap
 * nobody can say what they would hit, and a command before one must not run without the key that was to stop it.
 */
const STOP_KEYS: ReadonlyMap<string, string> = new Map([['\x03', 'Ctrl-C'], ['\x04', 'Ctrl-D'], ['\x1a', 'Ctrl-Z'], ['\x1c', 'Ctrl-\\'], ['\x1b', 'Esc']]);
export const isStopKey = (data: string) => !!data && [...data].every(key => STOP_KEYS.has(key));

/** Whole key sequences (arrows, function keys, Alt with a key) and the marks around a paste: letters in them are not text. */
// eslint-disable-next-line no-control-regex
const KEY_SEQUENCES = /\x1b(?:\[\[?[0-?]*[ -/]*[@-~]|O.|[^])/g;
// eslint-disable-next-line no-control-regex
const hasText = (data: string) => /[^\x00-\x1f\x7f-\x9f]/.test(data.replace(KEY_SEQUENCES, ''));

/** What was typed without a gap: nothing typed in between went to the terminal, was lost or did not fit. */
class Block {
  readonly parts: string[] = [];
  size = 0;
  characters = 0;
  /** The first key in it that stops something. With one, nothing goes by itself. */
  stopKey?: string;
  private breaks = 0;
  private last = '';

  constructor(readonly place: number) {}

  /** This block, with input in front of it that was typed just before. */
  after(parts: string[], place: number): Block {
    const block = new Block(place);
    for (const part of [...parts, ...this.parts]) block.add(part);
    return block;
  }

  add(data: string): void {
    if (!data) return;
    this.parts.push(data);
    this.size += data.length;
    if (isStopKey(data)) this.stopKey ??= STOP_KEYS.get(data[0]);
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
 * back is exactly the one the first key was typed for, and no key in it stops something. Letters go also when all that is new on it are
 * the letters typed just before them. Otherwise it waits for the person: a key can answer another question by then.
 * What is typed after a gap waits as a block of its own, so that nobody sends a line that was never typed. In memory only.
 */
export class HeldInput {
  /** While holding there is exactly one. */
  private blocks: Block[] = [];
  private phase: 'idle' | 'holding' | 'waiting' = 'idle';
  private seen: string | null = null;
  /** Held only until a line answers that probably never was away. Then neither the screen nor a stop key matters: the keys would have arrived anyway. */
  private trusting = false;
  /** The screen changed during that time. */
  private moved = false;
  /** Earlier input was lost: what follows waits for the person. */
  private lost = false;
  private closed = false;
  /** What is typed next begins a block of its own. `passed`: because something typed went to the terminal since. */
  private apart = false;
  private passed = false;
  private full = false;
  /** The place of the next block. Places only grow, so they tell the typed order of blocks and of what was sent. */
  private nextPlace = 1;
  /** The place of the held input that is being sent. */
  private sending?: number;
  /** By the clock: when holding ends, or when waiting input is forgotten. */
  private until = 0;
  /** When the first of it was typed. */
  private since = Infinity;
  private timer?: ReturnType<typeof setTimeout>;
  /** The terminal takes input, and what is held waits only until the screen shows the letters typed before it, and is quiet. */
  private settling?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: {
    /** The screen the person sees, as `screenState` tells it; null when none was drawn yet. */
    screen(): string | null;
    /** What `now` has that `seen` had not, as far as the person typed it. */
    own?(seen: string | null, now: string | null): OwnChange;
    /** Whether the terminal still takes input. */
    open?(): boolean;
    send(data: string): void;
    changed(view: HeldInputView | null): void;
    /** Waiting input, so many characters, was forgotten because of its age. */
    forgotten(characters: number, at: number): void;
  }) {}

  /** The oldest block, which Send and Discard act on, and how much was typed after it. */
  get view(): HeldInputView | null {
    if (this.phase === 'idle') return null;
    const [first, ...others] = this.blocks, later = others.reduce((sum, block) => sum + block.characters, 0);
    return { state: this.phase, characters: first.characters, ...(first.lines > 1 && { lines: first.lines }), ...(first.stopKey && { key: first.stopKey }), ...(later && { later }), ...(this.full && { full: true }) };
  }

  /** Nothing to tell the person yet. */
  get quiet(): boolean { return this.phase === 'holding' && this.trusting; }

  /** All that is held, in numbers only. */
  get counts(): { characters: number; at: number } { return { characters: this.blocks.reduce((sum, block) => sum + block.characters, 0), at: this.since }; }

  /** What the person asked to see or copy. */
  text(): string { this.look(); return this.blocks[0]?.parts.join('') ?? ''; }

  /** Earlier input was lost, dropped or not sent. The rest of its line must not follow by itself: it waits, until `connected`. */
  refuse(): void { this.lost = this.apart = true; if (this.phase === 'holding') this.wait(); }

  /** Nothing is held until `connected`: the person discarded it, or nothing typed before may reach this computer. */
  close(): void { this.closed = true; }

  /** Something typed took another way. */
  gap(): void { this.apart = this.passed = true; }

  /** Whether text waits and nothing typed went past it since. */
  get goesOn(): boolean { this.look(); return this.phase === 'waiting' && !this.isSending && !this.passed; }

  /** What is typed now belongs behind what is held, although the terminal takes input. */
  get isSettling(): boolean { this.look(); return this.settling !== undefined; }

  /** The person does something else first: what is held waits. */
  giveWay(): void { if (this.settling !== undefined) this.wait(); }

  get isSending(): boolean { return this.sending !== undefined; }

  /** Where input that is sent now belongs if it comes back: in front of the block typed next, or where it was held. */
  get place(): number { return this.sending ?? this.nextPlace; }

  /** Sends what was held at that place. */
  sendFrom(place: number, send: () => void): void {
    const before = this.sending;
    this.sending = place;
    try { send(); } finally { this.sending = before; }
  }

  /** Whether sent input belongs in front of everything that waits, and whether the oldest block goes on where it ends. */
  isFirst({ from }: Span): boolean { return this.index(from) === 0; }
  isBeforeFirst(span: Span): boolean { return this.isFirst(span) && this.blocks[0]?.place === span.to; }

  private index(place: number): number { const at = this.blocks.findIndex(block => block.place >= place); return at < 0 ? this.blocks.length : at; }

  private create(place = this.nextPlace): Block { this.nextPlace = Math.max(this.nextPlace, place + 1); return new Block(place); }

  /**
   * Takes back input that was sent directly and not written. It goes in front of what was typed after it. `person`: it must not go by
   * itself. `cut`: what was typed after it does not follow on it. False: it is not held and has to be reported as not sent.
   */
  takeBack(parts: string[], screen: string | null, since: number, person: boolean, cut: boolean, span: Span): boolean {
    this.look();
    if (this.closed || !parts.length || !this.fits(parts.reduce((sum, part) => sum + part.length, 0))) return false;
    const at = this.index(span.from), next = this.blocks[at], joins = !cut && next?.place === span.to;
    const block = (joins ? next : this.create(span.from)).after(parts, span.from);
    this.blocks.splice(at, joins ? 1 : 0, block);
    this.since = Math.min(this.since, since);
    if (!next) { this.apart = cut; this.passed = false; }
    if (this.phase === 'waiting') { this.limit(Date.now() + FORGET_MS); this.report(); return true; }
    const trusting = this.quiet;
    this.phase = 'holding'; this.seen = screen; this.until = since + HOLD_MS;
    if (trusting && !cut && this.blocks.length === 1) { this.moved ||= person || screen === null; this.limit(this.until); this.report(); return true; }
    if (person || cut || this.blocks.length > 1 || this.lost || screen === null || block.stopKey) { this.wait(); return true; }
    this.limit(this.until); this.report();
    return true;
  }

  /**
   * `trusting`: see there. `away`: the terminal is not connected; text for a screen that nobody has seen yet then waits for the person.
   * A key alone does not: nobody can say what it would hit. False: the input is not held and has to be reported as not sent.
   */
  add(data: string, trusting = false, away = false): boolean {
    this.look();
    if (this.closed || this.full) return false;
    const unseen = this.phase === 'idle' && this.deps.screen() === null;
    if (unseen && !(away && hasText(data))) return false;
    if (!this.fits(data.length)) return false;
    this.since = Math.min(this.since, Date.now());
    if (this.phase === 'waiting' && this.sending !== undefined) {
      // The rest of a block whose sending stopped half way: not behind what was typed after it.
      const at = this.index(this.sending);
      if (this.blocks[at]?.place !== this.sending) this.blocks.splice(at, 0, this.create(this.sending));
      this.blocks[at].add(data);
      this.limit(Date.now() + FORGET_MS); this.report();
      return true;
    }
    if (this.phase === 'idle') {
      this.seen = this.deps.screen();
      this.blocks = [this.create()]; this.apart = this.passed = false;
      this.phase = this.lost || unseen ? 'waiting' : 'holding';
      this.trusting = trusting; this.moved = false;
      if (this.phase === 'holding') this.limit(Date.now() + HOLD_MS);
    }
    this.append([data]);
    return true;
  }

  /**
   * Takes input that was held elsewhere, with the screen its first key was typed for and that key's time. When something before it may
   * be lost, or older input waits, it waits for the person. False: it is not held and has to be reported as not sent.
   */
  takeOver(parts: string[], screen: string | null, since: number, place = this.nextPlace): boolean {
    this.look();
    if (this.closed || this.full || this.phase === 'holding' || (this.phase === 'idle' && screen === null)) return false;
    if (!this.fits(parts.reduce((sum, part) => sum + part.length, 0))) return false;
    this.since = Math.min(this.since, since);
    if (this.phase === 'waiting') {
      const at = this.index(place);
      if (at < this.blocks.length) { this.blocks.splice(at, 0, this.create(place).after(parts, place)); this.limit(Date.now() + FORGET_MS); this.report(); return true; }
      this.apart = true;
    } else {
      this.seen = screen; this.phase = this.lost ? 'waiting' : 'holding'; this.trusting = false;
      this.blocks = [this.create()]; this.apart = this.passed = false;
      if (this.phase === 'holding') this.limit(since + HOLD_MS);
    }
    this.append(parts);
    return true;
  }

  /**
   * The terminal has drawn something. Any difference counts, also one that would be gone again later. Only not the letters typed just
   * before: they may have been on their way.
   */
  screenChanged(): void {
    this.look();
    const now = this.deps.screen();
    if (this.phase !== 'holding' || now === this.seen) return;
    if (this.trusting) this.moved = true;
    else if (this.own(now) === 'other') this.wait();
    else if (this.settling !== undefined) this.settle();
  }

  private own(now: string | null): OwnChange { return this.deps.own?.(this.seen, now) ?? 'other'; }

  /** Looks again when the screen was quiet for a time: more of the letters, or what the program makes of them, may follow. */
  private settle(): void {
    clearTimeout(this.settling);
    this.settling = setTimeout(() => {
      this.settling = undefined;
      this.look();
      if (this.phase !== 'holding' || this.deps.open?.() === false) return; // `connected` comes again
      const change = this.own(this.deps.screen());
      if (change === 'part') { this.settle(); return; }
      // The person did not see these letters when typing on, and may have typed one twice: a key that does something with them must wait.
      if (change === 'whole' && this.blocks[0].parts.every(isPlain)) this.release(); else this.wait();
    }, QUIET_MS);
  }

  /** Something speaks against the line: from here on it counts as one that was away. */
  distrust(): void {
    this.look();
    if (!this.quiet) return;
    this.screenChanged();
    this.trusting = false;
    if (this.moved || this.blocks[0].stopKey) this.wait(); else this.report();
  }

  /** The line has answered and was never away. */
  answered(): void {
    this.look();
    this.lost = this.closed = false;
    if (this.quiet) this.release();
  }

  /** The terminal takes input again and has drawn the whole new screen. */
  connected(): void {
    this.screenChanged();
    this.lost = this.closed = false;
    if (this.phase !== 'holding') return;
    if (this.deps.screen() === this.seen) this.release(); else this.settle();
  }

  /** The person sends the oldest block, after seeing the new screen. */
  sendNow(): void { this.look(); if (this.phase === 'waiting') this.release(); }

  /** The person drops the oldest block. */
  discard(): void { this.look(); this.next(); }

  /** The terminal, its session, the unlock or the computer's enrollment ended. */
  clear(): void {
    clearTimeout(this.timer); this.stopSettling();
    this.blocks = []; this.since = Infinity; this.seen = null; this.full = false; this.trusting = this.moved = false;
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
    if (this.apart) { this.blocks.push(this.create()); this.apart = this.passed = false; }
    for (const part of parts) this.blocks.at(-1)!.add(part);
    if (this.phase === 'holding' && !this.trusting && this.blocks[0].stopKey) { this.wait(); return; }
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
    const { characters, at } = this.counts;
    this.clear();
    this.refuse();
    this.deps.forgotten(characters, at);
  }

  private stopSettling(): void { clearTimeout(this.settling); this.settling = undefined; }

  private wait(since = Date.now()): void {
    this.stopSettling();
    this.phase = 'waiting'; this.seen = null; this.trusting = this.moved = false;
    this.limit(since + FORGET_MS);
    this.report();
  }

  private release(): void {
    const [{ parts, place }] = this.blocks;
    this.next(); // first, so that nothing can send it twice
    // With nothing behind it, what is typed next follows on it.
    this.sendFrom(this.blocks.length ? place : this.nextPlace, () => { for (const part of parts) this.deps.send(part); });
  }

  private next(): void {
    if (this.blocks.length < 2) { this.clear(); return; }
    this.blocks.shift(); this.full = false;
    this.report();
  }

  private report(): void { this.deps.changed(this.view); }
}
