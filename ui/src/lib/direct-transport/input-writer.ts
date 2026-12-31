import type { DirectMessage } from './contract';
import { TypedLine } from './typed-line';

/** A text that nobody confirmed is dropped after this time: it can be a password. */
export const KEEP_MS = 5 * 60_000;
/** More is sent, but not kept: then only the beginning can be offered again. */
export const MAX_KEPT_CHARS = 1_000_000;
/** Pause before asking again after a refusal: a session that has ended refuses every key. */
export const REFUSED_MS = 1_000;
/** Timers stand still while the computer sleeps, the clock does not: it is looked at this often. */
const LOOK_MS = 5_000;

type Written = Extract<DirectMessage, { kind: 'written' }>;

/** Typed input that was sent and not confirmed. */
interface Kept {
  n: number;
  /** The attach it was sent after. */
  a: number;
  /** Its number on the connection, for the answers to pings. */
  mark: number;
  /** Null: too much to keep. */
  data: string | null;
  characters: number;
  at: number;
  screen: string | null;
  place: number;
  /** The computer has said that it did not write it. */
  denied?: boolean;
}

/** Where input belongs among what waits: the earliest place of its parts, since a text sent later can have been typed before, and the place of the last one. */
export interface Span { from: number; to: number }

/** Input the computer has not written. `parts` begin with the first of it. */
export interface NotWritten {
  parts: string[];
  /** The screen the first of it was typed for, and when. */
  screen: string | null;
  at: number;
  /** The computer refused it, so it must not go by itself again. */
  refused: boolean;
  /** Characters behind it that were too much to keep: what was typed later does not follow on it. */
  cut: number;
  span: Span;
}

/**
 * Numbers what one terminal sends, and keeps typed input until the computer has it. When a connection ends, nobody knows how much of it
 * arrived. The next attach asks, and the answer (`written`) is final: the rest was not written and never will be, so it can be sent again.
 * Until then nothing of this terminal may leave. Lives as long as the terminal is on the page, across connections. In memory only.
 */
export class InputWriter {
  private id = newId();
  private a = 0;
  private n = 0;
  /** `open`: input can go. `unconfirmed`: the connection ended. `asked`: an attach is not answered. `refused`: the computer takes nothing until the next attach. */
  private state: 'open' | 'unconfirmed' | 'asked' | 'refused' = 'open';
  /** What the computer on this connection does. `plain`: it takes no further writer, so nothing is numbered. */
  private mode: 'unknown' | 'numbered' | 'old' | 'plain' = 'unknown';
  /** Whether the computer numbered input when it last said so. */
  private numbered = false;
  private line?: object;
  private answered = false;
  private sentBefore = 0;
  private kept: Kept[] = [];
  private size = 0;
  /** Dropped because of its age, while the person has not been told or has not read it. Only its counts: the text is gone. */
  private aged: Kept[] = [];
  private disposed = false;
  /** The letters of the line that is being typed. */
  readonly typedLine = new TypedLine();
  /** Letters that go together and have not gone: the last input, with its number. */
  private open?: { input: Kept; go: () => void };
  private timer?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: {
    /** What the person sees now. */
    screen(): string | null;
    /** Where what is sent now belongs if it comes back. */
    place(): number;
    notWritten(rest: NotWritten): void;
    /** Nobody can say any more whether typed input arrived. `gone`: what `counts` does not tell any more, and when the first of it was typed. */
    lost(gone?: { characters: number; at: number }): void;
    /** `free` or `unconfirmed` may have changed. */
    changed(): void;
  }) {}

  /** Whether input may be sent, as far as this terminal is concerned. */
  get free(): boolean { return this.state === 'open'; }

  /** Whether input sent on a dead connection can be found out and sent again. */
  get numbers(): boolean { return this.numbered; }

  /** Characters that may or may not have arrived, while this is being found out. */
  get unconfirmed(): number { return this.free ? 0 : sum(this.kept); }

  /** Where the input belongs that `unconfirmed` counts. */
  get span(): Span | null { return this.free || !this.kept.length ? null : spanOf(this.kept); }

  /** Whether this finds out, or has found out, what became of numbered input on a connection that ended. */
  get follows(): boolean { return !this.disposed && this.mode !== 'plain'; }

  /** Typed input that is not confirmed, in numbers only. */
  get counts(): { writer: string; n: number; sent: [number, number][]; unsent: number; at: number } {
    const all = [...this.aged, ...this.kept], sent = all.filter(input => input.n !== Infinity);
    return { writer: this.id, n: this.n, sent: sent.map(input => [input.n, input.characters]), unsent: sum(all) - sum(sent), at: lostOf(all).at };
  }

  get name(): string { return this.id; }

  /** What was given up because of its age. */
  get givenUp(): { unsent: number; maybe: number; answered: boolean; at: number } {
    const { characters, at } = lostOf(this.aged), maybe = sum(this.aged.filter(input => input.n !== Infinity));
    return { unsent: characters - maybe, maybe, answered: this.aged.some(input => input.denied), at };
  }

  /** The person has read that input was lost. */
  told(): void { this.aged = []; }

  /** Another tab has told the person about all this input, and the computer takes no more under this name. The next attach begins anew. */
  renew(): void {
    clearTimeout(this.retry);
    this.open = undefined; this.aged = []; this.clear();
    this.id = newId(); this.a = this.n = 0; this.state = 'refused'; this.typedLine.renew();
  }

  /** Whether this answers the last attach. */
  isAnswer(line: object, { writer, a }: Written): boolean { return line === this.line && writer === this.id && a === this.a; }

  /** What the attach on this connection carries. */
  attach(line: object): { writer?: string; a?: number; sent?: number } {
    clearTimeout(this.retry);
    const same = line === this.line;
    if (!same) this.open?.go();
    this.line = line;
    if (this.mode === 'plain') { this.state = 'open'; return {}; }
    if (!same) this.mode = 'unknown';
    // On the same connection, and before anything was sent, input can follow at once: the connection keeps the order.
    if (this.n === 0 && !this.kept.length) this.state = 'open';
    else if (!same || !this.free) this.state = 'asked';
    this.a++; this.answered = false; this.sentBefore = this.n;
    if (!this.free) this.deps.changed();
    return { writer: this.id, a: this.a, sent: this.n };
  }

  /** What the input carries; null when it must not be sent. `mark`: its number on the connection. */
  send(line: object, data: string, typed: boolean, mark: number): { writer?: string; n?: number } | null {
    if (this.mode === 'old' || this.mode === 'plain' || line !== this.line) { this.typedLine.end(); return {}; }
    if (!this.free) { if (typed) this.keep(data, { n: Infinity, a: 0, mark: Infinity }); return null; }
    this.n++;
    if (typed) this.note(this.keep(data, { n: this.n, a: this.a, mark })); else this.typedLine.end();
    return { writer: this.id, n: this.n };
  }

  /** Letters that may wait for more of them, as one input. `go` is called when they must not wait any longer. False: they go as any other input. */
  collect(line: object, data: string, go: () => void): boolean {
    if (this.mode !== 'numbered' || line !== this.line || !this.free || this.size + data.length > MAX_KEPT_CHARS) return false;
    this.n++;
    this.note(this.keep(data, { n: this.n, a: this.a, mark: Infinity }));
    this.open = { input: this.kept.at(-1)!, go };
    return true;
  }

  /** Puts these letters behind those that wait. Time, screen and place stay those of the first. */
  addTo(line: object, data: string, most: number): boolean {
    const input = this.collected(line);
    if (!input || input.data!.length + data.length > most || this.size + data.length > MAX_KEPT_CHARS) return false;
    this.typedLine.typed(input.n, data, this.deps.screen());
    input.data += data; input.characters += [...data].length; this.size += data.length;
    return true;
  }

  /** The letters that waited, now that they go. `mark`: their number on the connection. Null: they were given back or dropped. */
  take(line: object, mark: number): { data: string; writer: string; n: number } | null {
    const input = this.collected(line);
    this.open = undefined;
    if (!input) return null;
    input.mark = mark;
    return { data: input.data!, writer: this.id, n: input.n };
  }

  private collected(line: object): Kept | undefined {
    return line === this.line && this.free && this.open && this.kept.includes(this.open.input) ? this.open.input : undefined;
  }

  private note({ n, data, screen }: Kept): void { this.typedLine.typed(n, data ?? '', screen); }

  private keep(data: string, where: Pick<Kept, 'n' | 'a' | 'mark'>): Kept {
    const fits = this.size + data.length <= MAX_KEPT_CHARS;
    if (fits) this.size += data.length;
    const input = { ...where, data: fits ? data : null, characters: [...data].length, at: Date.now(), screen: this.deps.screen(), place: this.deps.place() };
    this.kept.push(input);
    return input;
  }

  /**
   * The answer to a ping: everything on this connection up to `mark` has arrived. Of input sent before the last attach only the answer
   * to that attach tells: it may have been refused.
   */
  arrived(line: object, mark: number): void {
    if (line === this.line) this.settle(input => input.a === this.a && input.mark <= mark);
  }

  /**
   * The computer has written everything up to `n`. Returns the number of the last of it on the connection, 0 when this says nothing:
   * until the present attach is answered, `n` can be of the writer that was here before.
   */
  wrote(line: object, n: number): number {
    if (line !== this.line || !this.answered || this.mode !== 'numbered') return 0;
    this.typedLine.wrote(n);
    return this.kept.reduce((last, input) => input.n <= n && input.mark !== Infinity ? Math.max(last, input.mark) : last, 0);
  }

  /** `again` sends another attach on this connection. */
  written(line: object, { writer, a, n, unknown }: Written, again: () => void): void {
    // One refusal is enough: the page may have noticed it before the computer's report comes.
    if (line !== this.line || writer !== this.id || a !== this.a || this.state === 'refused') return;
    this.mode = 'numbered'; this.numbered = true;
    const first = !this.answered;
    this.answered = true;
    if (unknown) { this.start(this.sentBefore === 0, again); return; }
    this.settle(input => input.n <= n);
    // The numbers after `n` are used again.
    this.aged = this.aged.map(input => input.n === Infinity ? input : { ...input, n: Infinity, mark: Infinity, denied: true });
    if (first && !this.kept.some(input => input.a < a)) {
      if (!this.free) { this.n = n; this.typedLine.endsAt(n); this.state = 'open'; this.deps.changed(); }
      else this.typedLine.wrote(n);
      return;
    }
    // Asked after a connection ended: the rest goes on from here. Otherwise the computer has refused something.
    const refused = !first || this.free;
    this.n = n; this.typedLine.endsAt(n);
    this.state = refused ? 'refused' : 'open';
    if (refused) this.retry = setTimeout(again, REFUSED_MS);
    this.giveBack(refused);
    this.deps.changed();
  }

  /** The computer does not know this writer any more, or takes no new one. */
  private start(full: boolean, again: () => void): void {
    this.typedLine.renew();
    if (full) { this.mode = 'plain'; this.numbered = false; this.state = 'refused'; this.giveBack(true); }
    else {
      this.id = newId(); this.a = this.n = 0; this.state = 'refused';
      const gone = lostOf([...this.aged.filter(input => input.n !== Infinity), ...this.kept]);
      this.aged = this.aged.filter(input => input.n === Infinity);
      this.drop();
      if (gone.characters) this.deps.lost(gone);
    }
    again();
    this.deps.changed();
  }

  /** The computer on this connection cannot number input. */
  old(line: object): void {
    if (line !== this.line) return;
    this.mode = 'old'; this.numbered = false; this.state = 'open'; this.typedLine.renew();
    const gone = lostOf([...this.aged.filter(input => input.n !== Infinity), ...this.kept.filter(input => input.a < this.a)]);
    this.aged = this.aged.filter(input => input.n === Infinity); this.clear();
    if (gone.characters) this.deps.lost(gone);
    this.deps.changed();
  }

  /** The connection ended. */
  ended(line: object): void {
    if (line !== this.line) return;
    clearTimeout(this.retry);
    if (!this.kept.length) return;
    this.state = 'unconfirmed';
    this.look();
    this.deps.changed();
  }

  /** Forgets the text, and says whether there was any. */
  drop(): boolean {
    const typed = this.kept.length > 0;
    if (this.open && this.collected(this.line!)) this.n--; // they never go: the computer expects the next input with their number
    this.typedLine.end(); this.clear();
    return typed;
  }

  dispose(): void { this.open?.go(); this.disposed = true; clearTimeout(this.retry); this.typedLine.end(); this.clear(); }

  private clear(): void { clearTimeout(this.timer); this.kept = []; this.size = 0; }

  private settle(done: (input: Kept) => boolean): void {
    this.aged = this.aged.filter(input => !done(input));
    this.kept = this.kept.filter(input => {
      if (!done(input)) return true;
      this.size -= input.data?.length ?? 0;
      return false;
    });
  }

  private giveBack(refused: boolean): void {
    const rest = this.kept;
    this.clear();
    if (!rest.length) return;
    const end = rest.findIndex(input => input.data === null);
    const parts = (end < 0 ? rest : rest.slice(0, end)).map(input => input.data!);
    this.deps.notWritten({ parts, screen: rest[0].screen, at: rest[0].at, refused, cut: end < 0 ? 0 : sum(rest.slice(end)), span: spanOf(rest) });
  }

  private look(): void {
    clearTimeout(this.timer);
    if (this.free || !this.kept.length) return;
    const left = this.kept.at(-1)!.at + KEEP_MS - Date.now();
    if (left <= 0) {
      this.aged = [...this.aged, ...this.kept.map(input => ({ ...input, data: null, screen: null }))];
      this.drop(); this.deps.lost(); this.deps.changed();
    }
    else this.timer = setTimeout(() => this.look(), Math.min(LOOK_MS, left));
  }
}

function spanOf(inputs: Kept[]): Span { return { from: inputs.reduce((least, input) => Math.min(least, input.place), Infinity), to: inputs.at(-1)!.place }; }
function sum(inputs: Kept[]): number { return inputs.reduce((all, input) => all + input.characters, 0); }
function lostOf(inputs: Kept[]) { return { characters: sum(inputs), at: inputs.reduce((first, input) => Math.min(first, input.at), Infinity) }; }
function newId(): string { return crypto.randomUUID(); }
