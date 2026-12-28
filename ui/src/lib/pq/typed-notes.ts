import type { EarlierWriters, MissedInputView } from '../direct-transport/contract';

/**
 * How much typed input has not arrived, kept in this browser for the time after a reload. Only counts of characters, never the text: it can be a
 * password. One note for each writer, written and removed only by the tab that holds the writer's lock. Browsers without locks: no notes.
 */
const PREFIX = 'ftown:typed-note:v1:';
const lockName = (key: string) => 'ftown.typed-note.' + key.slice(PREFIX.length);
/** Input that is confirmed sooner leaves no note. */
export const NOTE_AFTER_MS = 2_000;
const LOOK_MS = 1_000;
export const NOTE_KEPT_MS = 24 * 60 * 60_000;
/** Right after a reload the old page can still hold its lock. */
const CLAIM_AGAIN_MS = 250;
const CLAIM_TRIES = 20;

/** Typed input of one writer that is not known to have arrived. */
export interface OpenInput {
  writer: string;
  n: number;
  /** Sent: the number of each input and its characters. */
  sent: [n: number, characters: number][];
  /** Never sent, or known not to have arrived. */
  unsent: number;
  /** Nobody can find out any more. */
  maybe: number;
  /** When the first of it was typed. */
  at: number;
}
export interface OpenAt { bridgeId: string; sessionId: string; open: OpenInput }

/** `runs`: inputs of the same length one after another: first number, how many, characters of each. `asked`: the last question about it. */
interface Note { b: string; s: string; at: number; n: number; runs: [number, number, number][]; unsent: number; maybe: number; asked?: number; done?: boolean }

const locks = () => typeof navigator === 'undefined' ? undefined : navigator.locks as LockManager | undefined;
const storage = () => { try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; } };
const put = (key: string, value: string) => { try { storage()?.setItem(key, value); return true; } catch { return false; } };
const get = (key: string) => { try { return storage()?.getItem(key) ?? null; } catch { return null; } };
const remove = (key: string) => { try { storage()?.removeItem(key); } catch { /* It is too old after a day. */ } };
function keys(prefix: string): string[] {
  try { const all = storage(); return all ? Array.from({ length: all.length }, (_, i) => all.key(i)!).filter(key => key?.startsWith(prefix)) : []; } catch { return []; }
}

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
/** Null: not a note, or too old. A time in the future counts as old. */
function read(key: string): Note | null {
  try {
    const note = JSON.parse(get(key) ?? 'null') as Note | null;
    if (!note || typeof note.b !== 'string' || typeof note.s !== 'string' || ![note.at, note.n, note.unsent, note.maybe, note.asked ?? 0].every(count)) return null;
    if (!Array.isArray(note.runs) || !note.runs.every(run => Array.isArray(run) && run.length === 3 && run.every(count))) return null;
    return Date.now() < note.at || Date.now() - note.at >= NOTE_KEPT_MS ? null : note;
  } catch { return null; }
}

function runsOf(sent: OpenInput['sent']): Note['runs'] {
  const runs: Note['runs'] = [];
  for (const [n, characters] of sent) {
    const last = runs.at(-1);
    if (last && last[2] === characters && last[0] + last[1] === n) last[1]++; else runs.push([n, 1, characters]);
  }
  return runs;
}

/** This browser no longer belongs to the workspace. */
export function forgetTypedNotes(workspaceId: string): void { for (const key of keys(`${PREFIX}${workspaceId}:`)) remove(key); }

/** Writes the notes of this page's own writers. All is counted anew each time: input changes its state in many ways. */
export class OwnNotes {
  private readonly held = new Map<string, { got: boolean; free(): void }>();
  private readonly written = new Map<string, string>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly workspaceId: string, private readonly deps: {
    open(): OpenAt[];
    /** Whether the page still has this writer. */
    has(writer: string): boolean;
    /** The page came back from the browser's history, and another tab has told the person about this writer's input meanwhile. */
    taken(writer: string): void;
  }) {
    for (const key of keys(PREFIX)) if (!read(key)) remove(key);
    window.addEventListener('pagehide', this.leave); window.addEventListener('pageshow', this.back);
    document.addEventListener('visibilitychange', this.hidden);
  }

  private key(writer: string): string { return `${PREFIX}${this.workspaceId}:${writer}`; }

  /** Something was typed. */
  typed(writer: string): void {
    this.hold(writer);
    this.timer ??= setTimeout(() => this.look(), LOOK_MS);
  }

  /** `now`: also what was typed just now, because the page may not get another moment. */
  look(now = false): void {
    clearTimeout(this.timer); this.timer = undefined;
    const all = this.deps.open(), writers = new Set(all.map(({ open }) => open.writer));
    for (const { bridgeId, sessionId, open } of all) {
      const { writer } = open;
      this.hold(writer);
      if (!this.held.get(writer)?.got || (!now && !this.written.has(writer) && Date.now() - open.at < NOTE_AFTER_MS)) continue;
      const note = JSON.stringify({ b: bridgeId, s: sessionId, at: open.at, n: open.n, runs: runsOf(open.sent), unsent: open.unsent, maybe: open.maybe } satisfies Note);
      if (this.written.get(writer) !== note && put(this.key(writer), note)) this.written.set(writer, note);
    }
    // A writer that begins anew has another name: until its lock is there, the note under the old one stays.
    const complete = all.every(({ open }) => this.held.get(open.writer)?.got);
    if (complete) for (const writer of this.written.keys()) if (!writers.has(writer)) { remove(this.key(writer)); this.written.delete(writer); }
    for (const writer of this.held.keys()) if (!writers.has(writer) && !this.written.has(writer) && !this.deps.has(writer)) this.free(writer);
    if (all.length) this.timer = setTimeout(() => this.look(), LOOK_MS);
  }

  private hold(writer: string): void {
    if (this.held.has(writer)) return;
    let free!: () => void;
    const until = new Promise<void>(resolve => { free = resolve; }), lock = { got: false, free };
    this.held.set(writer, lock);
    locks()?.request(lockName(this.key(writer)), () => { lock.got = true; return until; }).catch(() => undefined);
  }

  private free(writer: string): void { this.held.get(writer)?.free(); this.held.delete(writer); }

  /** The lock of a writer with a note stays: a page that comes back must find it untouched. Without a note there is nothing to guard. */
  private readonly leave = (): void => { this.look(true); for (const writer of [...this.held.keys()]) if (!this.written.has(writer)) this.free(writer); };
  private readonly hidden = (): void => { if (document.visibilityState === 'hidden') this.look(true); };
  private readonly back = (event: PageTransitionEvent): void => {
    if (!event.persisted) return;
    for (const [writer, note] of [...this.written]) if (get(this.key(writer)) !== note) { this.written.delete(writer); this.free(writer); this.deps.taken(writer); }
  };

  /** The notes stay, for whoever opens these terminals next. */
  dispose(): void {
    this.look(true); clearTimeout(this.timer);
    window.removeEventListener('pagehide', this.leave); window.removeEventListener('pageshow', this.back);
    document.removeEventListener('visibilitychange', this.hidden);
    for (const writer of [...this.held.keys()]) this.free(writer);
  }
}

interface Claim { key: string; writer: string; note: Note; free(): void }

/** The notes that earlier pages have left for one terminal, and what the computer says about them. */
export class EarlierNotes implements EarlierWriters {
  private readonly claims = new Map<string, Claim>();
  private readonly trying = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private expiry?: ReturnType<typeof setTimeout>;
  private ended = false;
  /** Set by the connection: asks at once, together with the terminal's own attach. */
  again?: () => void;

  constructor(private readonly workspaceId: string, private readonly bridgeId: string, private readonly sessionId: string, private readonly changed: (view: MissedInputView | null) => void) {
    this.claim(CLAIM_TRIES);
  }

  /** Takes the notes nobody holds. */
  private claim(tries: number): void {
    if (this.ended || !locks()) return;
    const left = keys(`${PREFIX}${this.workspaceId}:`).filter(key => { const note = read(key); return !this.claims.has(key) && note?.s === this.sessionId && note.b === this.bridgeId; });
    for (const key of left) if (!this.trying.has(key)) {
      this.trying.add(key);
      locks()!.request(lockName(key), { ifAvailable: true }, lock => {
        this.trying.delete(key);
        const note = lock && !this.ended ? read(key) : null;
        if (!note) return undefined;
        return new Promise<void>(free => { this.take({ key, note, writer: key.slice(key.lastIndexOf(':') + 1), free }); });
      }).catch(() => { this.trying.delete(key); });
    }
    if (left.length && tries > 1) this.timer = setTimeout(() => this.claim(tries - 1), CLAIM_AGAIN_MS);
  }

  private take(claim: Claim): void {
    this.claims.set(claim.key, claim);
    if (!claim.note.done && !claim.note.runs.length) this.finish(claim, 0);
    else { this.tell(); if (!claim.note.done) this.again?.(); }
  }

  asks(): Array<{ writer: string; a: number; sent: number }> {
    return this.open().map(({ key, writer, note }) => {
      // Far above the count of the old page, which may have attached again after its last note, and above every question before.
      note.asked = Math.max(Date.now(), (note.asked ?? 0) + 1);
      put(key, JSON.stringify(note));
      return { writer, a: note.asked, sent: note.n };
    });
  }

  private open(): Claim[] { return [...this.claims.values()].filter(({ note }) => !note.done); }

  written({ writer, a, n, unknown }: { writer: string; a: number; n: number; unknown?: true }): void {
    const claim = this.open().find(claim => claim.writer === writer && claim.note.asked === a);
    if (claim) this.finish(claim, unknown ? null : n);
  }

  /** The computer has answered what was asked later, or does not number input. */
  unanswered(): void { for (const claim of this.open()) this.finish(claim, null); }

  /** `n`: the last input that was written; null: nobody can say. */
  private finish(claim: Claim, n: number | null): void {
    const { note } = claim;
    let missing = 0;
    for (const [first, inputs, characters] of note.runs) missing += characters * (n === null ? inputs : Math.min(inputs, Math.max(0, first + inputs - 1 - n)));
    if (n === null) note.maybe += missing; else note.unsent += missing;
    note.runs = []; note.done = true;
    if (note.unsent + note.maybe) put(claim.key, JSON.stringify(note)); else this.drop(claim);
    this.tell();
  }

  private drop(claim: Claim): void { this.claims.delete(claim.key); remove(claim.key); claim.free(); }

  /** Also what is too old by now goes. */
  tell(): void {
    clearTimeout(this.expiry);
    for (const claim of [...this.claims.values()]) if (Date.now() < claim.note.at || Date.now() - claim.note.at >= NOTE_KEPT_MS) this.drop(claim);
    const notes = [...this.claims.values()].map(({ note }) => note);
    if (!notes.length) { this.changed(null); return; }
    const at = Math.min(...notes.map(note => note.at));
    this.expiry = setTimeout(() => this.tell(), at + NOTE_KEPT_MS - Date.now());
    this.changed({
      state: notes.some(note => !note.done) ? 'asking' : notes.some(note => note.maybe) ? 'unsure' : 'missing', at,
      characters: notes.reduce((sum, note) => sum + note.unsent + note.maybe + note.runs.reduce((all, [, inputs, characters]) => all + inputs * characters, 0), 0),
    });
  }

  /** The person has read it. */
  dismiss(): void { for (const claim of [...this.claims.values()]) this.drop(claim); this.tell(); }

  /** The terminal is no longer on the page: another tab may tell it. */
  end(): void {
    this.ended = true; this.again = undefined;
    clearTimeout(this.timer); clearTimeout(this.expiry);
    for (const { free } of this.claims.values()) free();
    this.claims.clear();
  }
}
