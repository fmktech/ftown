import { lettersAdded } from '../pq/screen-state';

/** Letters as they stand in one cell: nothing that controls, joins the one before it or takes two columns. */
const PLAIN = /^[\x20-\x7e\u00a1-\u00ac\u00ae-\u024f\u0370-\u0482\u048a-\u052f]+$/;
export const isPlain = (data: string) => PLAIN.test(data);
/** The letters are forgotten after this time without another one: they can be a password. */
const FORGET_MS = 5 * 60_000;
/** So many letters that never appear are not for this screen. */
const MOST = 1_000;

/** `part`: only a beginning of what must stand there, or the computer has not said yet that it wrote it. */
export type OwnChange = 'other' | 'part' | 'whole';

/**
 * The letters this page typed one after the other into one line, and how many of them the person had seen on which screen. So a
 * screen that differs from an earlier one by nothing but these letters can be told from any other. A new line, or any screen that
 * differs by something else, begins anew: until a letter has appeared where it was typed, nobody can say that they do.
 */
export class TypedLine {
  /** `n`: its number at the computer. The first `gone` letters are not here any more. */
  private letters: Array<{ n: number; letter: string }> = [];
  private gone = 0;
  /** The last screen that was looked at, and how many of the letters it shows. */
  private last?: { screen: string; shown: number };
  /** The same for each input the computer has not written. */
  private marks: Array<{ n: number; screen: string; shown: number }> = [];
  /** The computer has written everything up to this number. */
  private upTo = 0;
  private timer?: ReturnType<typeof setTimeout>;

  /** Input goes out. `screen`: what the person sees. */
  typed(n: number, data: string, screen: string | null): void {
    if (screen === null || this.letters.length + data.length > MOST || !isPlain(data)) { this.end(); return; }
    this.look(screen);
    this.marks.push({ n, ...this.last! });
    for (const letter of data) this.letters.push({ n, letter });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.end(), FORGET_MS);
  }

  /** The computer has written everything up to `n`. */
  wrote(n: number): void {
    this.upTo = Math.max(this.upTo, n);
    this.marks = this.marks.filter(mark => mark.n > this.upTo);
    const least = this.marks.reduce((least, { shown }) => Math.min(least, shown), this.last?.shown ?? 0);
    this.letters.splice(0, least - this.gone); this.gone = least;
  }

  /** It has written nothing after `n`, and never will: those numbers are used again. */
  endsAt(n: number): void {
    this.upTo = n;
    this.letters = this.letters.filter(letter => letter.n <= n);
    if ((this.last?.shown ?? 0) > this.gone + this.letters.length) this.end();
  }

  /** Something else was typed, or nobody knows what became of the letters. */
  end(): void { clearTimeout(this.timer); this.letters = []; this.marks = []; this.gone = 0; this.last = undefined; }

  /** The letters have other numbers from here on. */
  renew(): void { this.end(); this.upTo = 0; }

  /** What `now` has that `seen` had not. */
  change(seen: string | null, now: string | null): OwnChange {
    if (seen === null || now === null) return 'other';
    const mark = this.marks.find(({ screen }) => screen === seen);
    if (!mark) this.look(seen);
    const { shown } = mark ?? this.last!, letters = this.letters.slice(shown - this.gone);
    if (!shown || !letters.length) return 'other';
    const added = lettersAdded(seen, now, letters.map(({ letter }) => letter));
    if (!added) return 'other';
    return added === letters.length && letters.at(-1)!.n <= this.upTo ? 'whole' : 'part';
  }

  private look(screen: string): void {
    if (screen === this.last?.screen) return;
    const added = this.last ? lettersAdded(this.last.screen, screen, this.letters.slice(this.last.shown - this.gone).map(({ letter }) => letter)) : 0;
    if (!added) this.end();
    this.last = { screen, shown: this.last ? this.last.shown + added : 0 };
  }
}
