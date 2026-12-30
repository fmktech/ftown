// @vitest-environment jsdom
/** Reloads of the page while typed input is on its way: the real router, notes and connection logic here, the computer's real numbering there. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InputWriters, WRITER_KEPT_MS } from '../../../../bridge/src/direct-transport/input-writers';
import type { DirectMessage, MissedInputView, TerminalDataHandlers, TerminalInputEvent, TerminalTransportApi } from '../direct-transport/contract';
import { KEEP_MS } from '../direct-transport/input-writer';
import { PeerInputs } from '../direct-transport/peer-inputs';
import { clearAccount } from '../account-storage';
import { KEPT_MS } from '../kept-for-a-day';
import { NOTE_AFTER_MS } from './typed-notes';
import { NOTICE_MIN_MS } from './input-notices';
import { WorkspaceTerminalTransport } from './workspace-terminal-transport';

const S = 's1', B = 'b1', W = 'w1';
/** One browser: its locks outlive a page only as long as the page does not let go. */
class Locks {
  readonly held = new Set<string>();
  /** Requests that would wait until another page ends. */
  waits = 0;
  request(name: string, options: LockOptions | ((lock: Lock | null) => unknown), then?: (lock: Lock | null) => unknown): Promise<unknown> {
    const run = then ?? options as (lock: Lock | null) => unknown;
    return Promise.resolve().then(async () => {
      if (this.held.has(name)) { if ((options as LockOptions).ifAvailable) return run(null); this.waits++; return undefined; }
      this.held.add(name);
      try { return await run({ name, mode: 'exclusive' }); } finally { this.held.delete(name); }
    });
  }
}
class Computer {
  typed: string[] = []; start = 1; numbers = true; confirms = true; clock = 0;
  writers = this.fresh();
  fresh() { return new InputWriters({ write: (_id, data) => { this.typed.push(data); return true; }, startOf: () => this.start, now: () => this.clock }); }
}
class Line {
  toComputer: DirectMessage[] = []; toPage: DirectMessage[] = []; closed = false; replies: Array<() => void> = []; attaches: Extract<DirectMessage, { kind: 'attach' }>[] = [];
  handlers?: TerminalDataHandlers;
  readonly inputs = new PeerInputs(reply => { this.replies.push(reply); this.put({ kind: 'ping' }); }, message => this.put(message));
  constructor(readonly computer: Computer) { this.toPage.push({ kind: 'capabilities', commands: true, ...(computer.numbers && { numberedInput: true, outputConfirms: computer.confirms }) }); }
  readonly api = { subscribeTerminal: (_s: string, _b: string, handlers: TerminalDataHandlers) => { this.handlers = handlers; this.inputs.attach(S, handlers); return () => this.inputs.detach(S); },
    sendInput: (id: string, data: string, typed?: boolean) => { if (!this.closed) this.inputs.input(id, data, typed); }, sendResize() {}, dispose: () => this.close(), getMode: () => 'local', getFallbackReason: () => null,
    inputSettled: () => this.inputs.settled(), onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {}, getDirectlyReachableBridgeIds: () => [B], onDirectCommandBridgesChange: () => () => {} } as unknown as TerminalTransportApi;
  put(message: DirectMessage) { if (!this.closed) { this.toComputer.push(message); if (message.kind === 'attach') this.attaches.push(message); } }
  close() { if (!this.closed) { this.closed = true; this.inputs.end(); } }
  up(count = Infinity) {
    const { computer } = this, answer = (reply?: DirectMessage) => { if (reply) this.toPage.push(reply); };
    for (const message of this.toComputer.splice(0, count)) {
      if (message.kind === 'ping') answer({ kind: 'pong' });
      else if (message.kind === 'detach') computer.writers.detach(this, S);
      else if (message.kind === 'attach') { if (computer.numbers) answer(computer.writers.attach(this, 'device', message)); answer({ kind: 'screen', sessionId: S, data: '$ ', seq: 0 }); }
      else if (message.kind === 'input') {
        if (computer.numbers) { answer(computer.writers.input(this, 'device', message)); answer({ kind: 'output', sessionId: S, data: message.data, seq: 1, ...computer.writers.writtenOn(this, S) }); } else computer.typed.push(message.data);
      }
    }
  }
  down(count = Infinity) {
    for (const message of this.toPage.splice(0, count)) {
      if (this.closed) return;
      this.inputs.received(); this.inputs.message(message);
      if (message.kind === 'pong') this.replies.shift()?.(); else if (message.kind === 'screen') this.handlers?.onScreen(message.data); else if (message.kind === 'output') this.handlers?.onOutput(message.data);
    }
  }
  both() { for (let i = 0; i < 6; i++) { this.up(); this.down(); } }
}
let computer: Computer, tabs: Tab[];
class Tab {
  readonly router = new WorkspaceTerminalTransport(W);
  line?: Line; missed: MissedInputView | null = null; events: TerminalInputEvent[] = []; shows: string | null = null; close = () => {};
  constructor() { tabs.push(this); this.open(); }
  open() {
    const hide = this.router.showTerminal(S, B, { screen: () => this.shows, drawn: done => done(), heldInput() {}, unsent() {}, missedInput: view => { this.missed = view; } });
    const cancel = this.router.subscribeTerminal(S, B, { onScreen: data => { this.shows = data; }, onOutput: data => { this.shows += data; }, onInputEvent: event => { this.events.push(event); } });
    this.close = () => { cancel(); hide(); };
  }
  connect() { this.line = new Line(computer); this.router.add(B, this.line.api); return this.line; }
  type(text: string) { for (const key of text) this.router.sendInput(S, key, true); }
  /** The browser ends the page: nothing of it runs any more, and its locks are free. `crash`: it is not even told. */
  async gone(crash = false) {
    tabs = tabs.filter(tab => tab !== this);
    if (!crash) window.dispatchEvent(new Event('pagehide'));
    const notes = (this.router as unknown as { notes: { held: Map<string, { free(): void }>; look(): void; timer: unknown; leave(): void; back(): void; hidden(): void } }).notes;
    clearTimeout(notes.timer as number); notes.look = () => {}; for (const { free } of notes.held.values()) free();
    window.removeEventListener('pagehide', notes.leave); window.removeEventListener('pageshow', notes.back); document.removeEventListener('visibilitychange', notes.hidden);
    (this.router as unknown as { earlier: Map<string, { end(): void }> }).earlier.get(S)?.end();
    if (this.line) computer.writers.end(this.line);
    await tick();
  }
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const notes = () => Object.keys(localStorage).filter(key => key.startsWith('ftown:typed-note'));
const opened = async () => { const tab = new Tab(); await tick(); return tab; };
/** A page with so many letters on their way, of which the computer has written some. */
async function typing(text: string, arrived: number) {
  const tab = new Tab(), line = tab.connect(); line.both(); await tick();
  tab.type(text); line.up(line.toComputer.findIndex((message, i, all) => all.slice(0, i + 1).filter(({ kind }) => kind === 'input').length === arrived) + 1);
  return tab;
}
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-28T14:02:00') }); localStorage.clear(); tabs = []; computer = new Computer();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: new Locks() });
});
afterEach(() => { for (const tab of tabs) tab.router.dispose(); vi.useRealTimers(); });

it.each([[0, 12], [5, 7], [11, 1]])('after a reload says how much did not arrive: %i of 12 arrived', async (arrived, characters) => {
  const old = await typing('rm -rf build', arrived), at = Date.now(); await tick(3_000); await old.gone();
  const page = await opened(); expect(page.missed).toEqual({ state: 'asking', characters: 12, at });
  page.connect().both(); expect(page.missed).toEqual({ state: 'missing', characters, at });
  // What the old connection still brings is written nowhere: the number stays true.
  old.line!.up(); expect(computer.typed.join('')).toBe('rm -rf build'.slice(0, arrived));
});

it('says nothing when all of it had arrived, and forgets the note', async () => {
  const old = await typing('ls', 2); await tick(3_000); await old.gone(); expect(notes()).toHaveLength(1);
  const page = await opened(); page.connect().both(); expect(page.missed).toBeNull(); expect(notes()).toEqual([]);
});

it('counts text that never left the page, without asking', async () => {
  const old = await typing('', 0); old.router.remove(B); old.type('make'); await tick(); await old.gone();
  const page = await opened(); expect(page.missed).toMatchObject({ state: 'missing', characters: 4 }); expect(page.connect().attaches).toHaveLength(1);
});

it('says at most, when the computer has forgotten or was started anew, or the session was', async () => {
  for (const forget of [() => { computer.clock += WRITER_KEPT_MS; }, () => { computer.writers = computer.fresh(); }, () => { computer.start++; }]) {
    const old = await typing('make', 2); await old.gone(); forget();
    const page = await opened(); page.connect().both(); expect(page.missed).toMatchObject({ state: 'unsure', characters: 4 });
    page.router.dismissMissedInput(S); await page.gone();
  }
});

it('says at most, when the computer of now does not number input', async () => {
  const old = await typing('make', 2); await old.gone(); computer.numbers = false;
  const page = await opened(); page.connect().both(); expect(page.missed).toMatchObject({ state: 'unsure', characters: 4 });
});

it('the number of the own input stays right after the question', async () => {
  const old = await typing('\r'.repeat(60), 50); await old.gone();
  const page = await opened(), line = page.connect(); line.both(); expect(page.missed).toMatchObject({ characters: 10 });
  expect(line.attaches.map(({ sent, question }) => [sent, question])).toEqual([[60, true], [0, undefined]]);
  page.type('a'); line.both(); page.type('bcd'); line.up(1); line.down(); page.router.remove(B); page.connect().both(); page.router.sendHeld(S); page.line!.both();
  expect(computer.typed.join('')).toBe('\r'.repeat(50) + 'abcd');
});

it('asks also when the old page attached again after its last note, and again when the connection ends before the answer', async () => {
  const old = await typing('make', 1); await tick(3_000); await old.gone(true);
  for (let a = 2; a < 9; a++) computer.writers.attach(old.line!, 'device', { sessionId: S, writer: old.line!.attaches[0].writer, a, sent: 4 });
  const page = await opened(), first = page.connect(); first.up(); page.router.remove(B); expect(page.missed?.state).toBe('asking');
  const second = page.connect(); second.both(); expect(page.missed).toMatchObject({ state: 'missing', characters: 3 });
  expect(second.attaches[0].a).toBeGreaterThan(first.attaches[0].a!);
});

it('ends the question when the computer answers only what was asked after it', async () => {
  const old = await typing('make', 1); await old.gone();
  const page = await opened(), line = page.connect(); line.toComputer.shift(); line.both(); expect(page.missed).toMatchObject({ state: 'unsure', characters: 4 });
});

it('asks before the own attach once more when the note could be taken only later', async () => {
  const old = await typing('make', 1), held = (navigator.locks as unknown as Locks).held; await tick(3_000);
  window.dispatchEvent(new Event('pagehide')); const [name] = held; await old.gone(); held.add(name);
  const page = await opened(), line = page.connect(); line.both(); page.type('a'); line.up(); expect(page.missed).toBeNull();
  held.delete(name); await tick(300); line.both(); expect(page.missed).toMatchObject({ state: 'missing', characters: 3 });
  expect(line.attaches.map(({ writer }) => writer === old.line!.attaches[0].writer)).toEqual([false, true, false]);
  page.type('b'); line.both(); expect(computer.typed.join('')).toBe('mab');
});

it('a second reload says the same, x ends it, and so does a day', async () => {
  const old = await typing('make', 1); await old.gone();
  let page = await opened(); page.connect().both(); const said = page.missed; await page.gone(); computer.writers = computer.fresh();
  page = await opened(); expect(page.missed).toEqual(said); expect(page.connect().attaches).toHaveLength(1);
  page.line!.both(); page.type('ok'); page.line!.both(); await tick(60_000); expect(page.missed).toEqual(said);
  page.router.dismissMissedInput(S); expect(page.missed).toBeNull(); expect(notes()).toEqual([]);
  await page.gone(); await (await typing('make', 1)).gone(); page = await opened(); expect(page.missed).not.toBeNull(); await tick(KEPT_MS); expect(page.missed).toBeNull(); expect(notes()).toEqual([]);
});

it('a note that is too old, from far in the future or not readable is gone when a page opens', async () => {
  for (const at of [Date.now() - KEPT_MS, Date.now() + 5 * 60_000 + 1]) localStorage.setItem(`ftown:typed-note:v1:${W}:${at}`, JSON.stringify({ b: B, s: S, at, n: 0, runs: [], unsent: 3, maybe: 0 }));
  localStorage.setItem(`ftown:typed-note:v1:${W}:x`, '{'); const page = await opened(); expect([page.missed, notes()]).toEqual([null, []]);
});

it('another tab says nothing while the tab still lives, and only one tab tells it', async () => {
  const typist = await typing('make', 1); await tick(3_000); const other = await opened(); other.connect().both(); await tick(10_000);
  expect(other.missed).toBeNull(); expect(notes()).toHaveLength(1); typist.line!.both(); await tick(2_000); expect(notes()).toEqual([]); expect(computer.typed.join('')).toBe('make');
  typist.type('test'); await tick(3_000); await typist.gone(true);
  const first = await opened(), second = await opened(); expect([first.missed?.characters, second.missed]).toEqual([4, null]); expect((navigator.locks as unknown as Locks).waits).toBe(0);
  first.close(); await tick(); second.close(); await tick(); second.open(); await tick(); expect(second.missed?.characters).toBe(4);
});

it.each([80, 5 * 60_000])('a clock that is set back by %i ms between the note and the reload loses nothing', async back => {
  await (await typing('ls -la', 0)).gone(); vi.setSystemTime(Date.now() - back);
  const page = await opened(); expect(page.missed).toMatchObject({ characters: 6 }); await tick(1_000); expect(page.missed).toMatchObject({ characters: 6 });
});

it('a note is gone too when the clock was set back by more', async () => {
  await (await typing('make', 1)).gone(); const page = await opened(); expect(page.missed).not.toBeNull();
  vi.setSystemTime(Date.now() - 6 * 60_000); page.close(); page.open(); await tick(); expect([page.missed, notes()]).toEqual([null, []]);
});

it('sends an old computer no question, also when the note could be taken only later', async () => {
  computer.numbers = false; const { held } = navigator.locks as unknown as Locks, at = Date.now(), key = `${W}:0123456789abcdef`; held.add(`ftown.typed-note.${key}`);
  localStorage.setItem(`ftown:typed-note:v1:${key}`, JSON.stringify({ b: B, s: S, at, n: 4, runs: [[1, 4, 1]], unsent: 0, maybe: 0 }));
  const page = await opened(), line = page.connect(); line.both(); held.clear(); await tick(300);
  expect(page.missed).toMatchObject({ state: 'unsure', characters: 4 }); expect(line.attaches.every(({ sent }) => !sent)).toBe(true);
});

it('one line for several notes', async () => {
  const one = await typing('make', 1), at = Date.now(); await tick(3_000); const two = await typing('ls', 1); await one.gone(true); await two.gone();
  const page = await opened(); page.connect().both(); expect(page.missed).toEqual({ state: 'missing', characters: 4, at });
});

it('writes nothing on a quick line', async () => {
  const write = vi.spyOn(Storage.prototype, 'setItem'), page = await typing('', 0);
  for (let i = 0; i < 40; i++) { page.type('a'); await tick(100); page.line!.both(); } await tick(3_000); expect(write).not.toHaveBeenCalled(); write.mockRestore();
});

it('takes along what was dropped because of its age, until the person has read it', async () => {
  const old = await typing('make', 1); old.router.remove(B); await tick(KEEP_MS + 6_000); expect(old.events).toContain('lost'); expect(notes()).toHaveLength(1);
  computer.clock += KEEP_MS; await old.gone(); const page = await opened(); page.connect().both(); expect(page.missed).toMatchObject({ state: 'missing', characters: 3 });
  page.router.dismissMissedInput(S); await page.gone();
  const again = await typing('make', 1); again.router.remove(B); await tick(KEEP_MS + 6_000); again.router.dismissInputNotice(S); expect(notes()).toEqual([]);
});

it('keeps the count of what was dropped apart from what is typed after it', async () => {
  const old = await typing('make', 1); old.router.remove(B); while (!old.events.includes('lost')) await tick(1_000);
  computer.clock += KEEP_MS; old.connect().both(); old.type('ls -la'); await tick(500); old.line!.both(); expect(computer.typed.join('')).toBe('mls -la'); await old.gone();
  const page = await opened(); page.connect().both(); expect(page.missed).toMatchObject({ state: 'missing', characters: 3 });
});

it('counts held text that was forgotten, and what a lock took away', async () => {
  let old = await typing('', 0); old.router.remove(B); old.type('make'); while (!old.events.some(event => typeof event === 'object')) await tick(1_000); await old.gone();
  const page = await opened(); expect(page.missed).toMatchObject({ state: 'missing', characters: 4 }); page.router.dismissMissedInput(S); await page.gone();
  old = await typing('make', 1); old.router.remove(B); old.type('ls'); old.router.forgetHeld(B); await tick(); await old.gone();
  expect((await opened()).missed).toMatchObject({ state: 'unsure', characters: 6 });
});

it('counts what was typed during a change of the connection', async () => {
  const old = await typing('', 0); old.type('a'); const change = old.router.handover(B, () => { old.connect(); }); old.line!.up(2); old.line!.down(); await tick(); old.type('make'); await tick(); await old.gone(); void change;
  const page = await opened(); page.connect().both(); expect(page.missed).toMatchObject({ state: 'missing', characters: 4 });
});

it('counts once what was too old and then taken away by a lock', async () => {
  const old = await typing('make', 1); old.router.remove(B); while (!old.events.includes('lost')) await tick(1_000);
  old.router.forgetHeld(B); await tick(1_000); await old.gone(); expect((await opened()).missed).toMatchObject({ state: 'unsure', characters: 4 });
});

it('tells when it was typed, not when it was lost', async () => {
  const at = Date.now(), old = await typing('make', 1); old.router.remove(B); await tick(60_000); computer.writers = computer.fresh(); old.connect().both(); expect(old.events).toContain('lost');
  // At once, before the new name has its lock, and a little later.
  await old.gone(); let page = await opened(); page.connect().both(); expect(page.missed).toEqual({ state: 'unsure', characters: 4, at });
  page.router.dismissMissedInput(S); await page.gone(); const again = await typing('make', 1), then = Date.now(); again.router.remove(B); await tick(60_000); computer.writers = computer.fresh(); again.connect().both(); await tick(1_000);
  await again.gone(); page = await opened(); expect(page.missed).toEqual({ state: 'unsure', characters: 4, at: then });
});

it('asks also when the terminal subscribes before it shows itself', async () => {
  await (await typing('make', 1)).gone(); const page = await opened(); page.close(); await tick();
  page.router.subscribeTerminal(S, B, { onScreen() {}, onOutput() {} }); const line = page.connect(); line.both(); await tick();
  page.router.showTerminal(S, B, { screen: () => null, drawn: done => done(), heldInput() {}, unsent() {}, missedInput: view => { page.missed = view; } }); await tick(); line.both(); expect(page.missed).toMatchObject({ state: 'missing', characters: 3 });
});

it('nothing is left of text that was discarded, or sent again', async () => {
  const page = await typing('', 0); page.router.remove(B); page.type('make'); await tick(3_000); expect(notes()).toHaveLength(1);
  page.router.discardHeld(S); await tick(1_000); expect(notes()).toEqual([]);
  page.connect().both(); page.type('ls'); page.line!.up(1); page.router.remove(B); await tick(3_000); expect(notes()).toHaveLength(1); page.connect().both(); page.router.sendHeld(S); page.line!.both(); await tick(1_000);
  expect(computer.typed.join('')).toBe('ls'); expect(notes()).toEqual([]);
});

it('takes along what the person left behind in another terminal', async () => {
  const old = await typing('make', 1); old.router.remove(B); old.close(); await tick(3_000); await old.gone();
  const page = await opened(); page.connect().both(); expect(page.missed).toMatchObject({ state: 'missing', characters: 3 });
});

it('a page that comes back after another tab has told it begins anew and still takes input', async () => {
  const old = await typing('make', 1); await tick(3_000); window.dispatchEvent(new Event('pagehide')); const { held } = navigator.locks as unknown as Locks; await tick(); expect(held.size).toBe(1);
  held.clear(); const other = await opened(); other.connect().both(); expect(other.missed).toMatchObject({ characters: 3 }); other.router.dismissMissedInput(S);
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); await tick(); old.line!.both(); old.type('ok'); await tick(500); old.line!.both();
  expect(computer.typed.join('')).toBe('mok'); await tick(3_000); expect(notes()).toEqual([]);
});

it('a page that comes back and finds its note untouched goes on', async () => {
  const old = await typing('make', 1); await tick(3_000); window.dispatchEvent(new Event('pagehide')); await tick();
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); old.line!.both(); await tick(2_000); expect(computer.typed.join('')).toBe('make'); expect(notes()).toEqual([]);
});

it('without locks or storage nothing is kept and typing goes on', async () => {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  const page = await typing('make', 1); await tick(3_000); expect(notes()).toEqual([]); page.line!.both(); expect(computer.typed.join('')).toBe('make'); await page.gone();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: new Locks() }); const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
  const other = await typing('make', 1); await tick(3_000); other.line!.both(); expect(computer.typed.join('')).toBe('makemake'); full.mockRestore();
});

it('never keeps the text', async () => {
  const old = await typing('Qz7!Kw', 2); old.router.remove(B); old.type('Vx9?Yj'); await tick(NOTE_AFTER_MS + 1_000); await old.gone();
  const kept = JSON.stringify(Object.entries(localStorage)), values = Object.values(JSON.parse(localStorage.getItem(notes()[0])!) as object).flat(3).filter(value => typeof value === 'string');
  expect(kept).not.toMatch(/Qz|Kw|Vx|Yj|[!?]/); expect(values).toEqual([B, S]);
});

it('goes with the workspace', async () => {
  await (await typing('make', 1)).gone(); expect(notes()).toHaveLength(1); clearAccount('w2'); expect(notes()).toHaveLength(1); clearAccount(W); expect(notes()).toEqual([]);
});

// What the notice on the open page counts: the same input as the line after a reload.
/** Each state the page is told about. */
function watch(tab: Tab) { const told: unknown[] = []; tab.router.onLostInputChange(id => { told.push(id === S ? tab.router.lostInput(S) : id); }); return told; }

it('tells what is lost while the page is open: never sent, unsure, and sure once the computer has answered', async () => {
  const at = Date.now(), tab = await typing('make', 1), told = watch(tab); expect(tab.router.lostInput(S)).toBeNull();
  tab.router.remove(B); tab.type('ls'); expect([tab.router.lostInput(S), told]).toEqual([null, []]); // still offered or being found out
  await tick(KEEP_MS + 30_000); expect(tab.router.lostInput(S)).toEqual({ unsent: 2, maybe: 4, answered: false, at });
  computer.clock += KEEP_MS; tab.connect().both(); expect(tab.router.lostInput(S)).toEqual({ unsent: 5, maybe: 0, answered: true, at }); expect(told.at(-1)).toEqual(tab.router.lostInput(S));
  const before = told.length; await tick(3_000); expect(told).toHaveLength(before);
  tab.router.dismissInputNotice(S); expect([told.at(-1), tab.router.lostInput(S)]).toEqual([null, null]);
});

it('what is sure stays sure when the computer has forgotten later input, and a second loss adds', async () => {
  const tab = await typing('make', 1); tab.router.remove(B); while (!tab.events.includes('lost')) await tick(1_000);
  computer.clock += KEEP_MS; tab.connect().both(); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 3, maybe: 0 });
  tab.type('ls'); tab.router.remove(B); computer.writers = computer.fresh(); tab.connect().both(); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 3, maybe: 2, answered: true });
});

it('tells what a lock took, and what was open when the person left the terminal, once it is lost', async () => {
  let tab = await typing('make', 1); tab.router.remove(B); tab.type('ls'); tab.router.forgetHeld(B); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 2, maybe: 4 }); await tab.gone(true);
  localStorage.clear(); tab = await typing('make', 1); const told = watch(tab); tab.close(); await tick(); expect(tab.router.lostInput(S)).toBeNull();
  tab.line!.close(); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 0, maybe: 4 }); expect(told.at(-1)).toMatchObject({ maybe: 4 });
  localStorage.clear(); await tab.gone(true); tab = await typing('make', 1); tab.router.remove(B); tab.close(); await tick(); expect(tab.router.lostInput(S)).toMatchObject({ maybe: 4 });
  localStorage.clear(); await tab.gone(true); tab = await typing('make', 1); tab.close(); await tick(); tab.line!.both(); expect(tab.router.lostInput(S)).toBeNull();
});

it('later input that arrives takes no count away, only the person does', async () => {
  const tab = await typing('make', 1); tab.router.remove(B); tab.type('ls'); await tick(KEEP_MS + 30_000); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 2, maybe: 4 });
  computer.clock += KEEP_MS; tab.connect().both(); const lost = tab.router.lostInput(S)!; expect(lost).toMatchObject({ unsent: 5, maybe: 0 });
  tab.type('x'); tab.line!.both(); await tick(NOTICE_MIN_MS + 1_000); tab.type('y'); tab.line!.both(); await tick(NOTICE_MIN_MS + 1_000);
  expect(tab.router.lostInput(S)).toEqual(lost); expect(notes()).toHaveLength(1);
  tab.router.dismissInputNotice(S); expect(tab.router.lostInput(S)).toBeNull(); expect(tab.router.getInputNotice(S)).toBeNull(); await tick(3_000); expect(notes()).toEqual([]);
});

it('when the computer had all of it after all, the line goes by itself', async () => {
  const tab = await typing('make', 4); tab.router.remove(B); await tick(KEEP_MS + 30_000); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 0, maybe: 4 }); expect(tab.router.getInputNotice(S)).toBe('lost');
  tab.connect().both(); expect(tab.router.lostInput(S)).toBeNull(); expect(tab.router.getInputNotice(S)).toBeNull(); expect(tab.events.at(-1)).toBe('confirmed');
});

it('what was open in a terminal the person left, and arrived, is not added to an earlier loss', async () => {
  const tab = await typing('make', 1); tab.router.remove(B); await tick(KEEP_MS + 30_000); computer.clock += KEEP_MS; tab.connect().both(); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 3 });
  const before = tab.router.lostInput(S); tab.type('ls'); tab.close(); await tick(); expect(tab.router.lostInput(S)).toEqual(before);
  tab.line!.both(); await tick(1_000); tab.line!.both(); tab.line!.close(); expect(tab.router.lostInput(S)).toEqual(before);
  tab.router.dismissInputNotice(S); expect(tab.router.lostInput(S)).toBeNull();
});

it('a later loss in the same session does not bring back what had arrived from the terminal the person left', async () => {
  const tab = await typing('make', 1); tab.router.remove(B); await tick(KEEP_MS + 30_000); computer.clock += KEEP_MS; tab.connect().both(); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 3 });
  tab.type('ls'); tab.close(); await tick(); tab.line!.both(); await tick(1_000); tab.line!.both();
  tab.open(); tab.line!.both(); await tick(1_000); tab.type('x'); tab.router.remove(B); await tick(KEEP_MS + 30_000); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 3, maybe: 1 });
});

it('input that could not be counted is still told when the rest has arrived after all', async () => {
  const tab = await typing('make', 4); tab.router.remove(B); await tick(KEEP_MS + 30_000); tab.router.noteUnsentInput(S); tab.connect().both();
  expect(tab.router.lostInput(S)).toBeNull(); expect(tab.router.getInputNotice(S)).toBe('unsent');
});

it('text given up because of its age stays counted when the person leaves the terminal and comes back', async () => {
  const tab = await typing('make', 1); tab.router.remove(B); tab.type('ls'); await tick(KEEP_MS + 30_000);
  const before = tab.router.lostInput(S); expect(before).toMatchObject({ unsent: 2, maybe: 4 });
  tab.close(); await tick(); expect(tab.router.lostInput(S)).toEqual(before); tab.open(); await tick(); expect(tab.router.lostInput(S)).toEqual(before);
  await tab.gone(); expect((await opened()).missed?.characters).toBe(6);
});

it('counts what is typed and dropped at once, also on top of an earlier loss', async () => {
  const tab = await typing('make', 1); tab.router.remove(B); tab.type('abc'); tab.router.forgetHeld(B); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 3, maybe: 4 });
  tab.type('0123456789'); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 13, maybe: 4 }); expect(tab.router.getInputNotice(S)).toBe('unsent');
  tab.close(); await tick(); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 13, maybe: 4 }); await tab.gone(); expect((await opened()).missed?.characters).toBe(17);
});

it('counts what is typed into a session without a connection and without a terminal on the page', async () => {
  const tab = new Tab(); tab.close(); await tick(); tab.router.subscribeTerminal(S, B, { onScreen() {}, onOutput() {} }); tab.type('ls'); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 2, maybe: 0 });
});

it('counts a key that the connection itself could not send', async () => {
  const tab = await typing('', 0), { api } = tab.line!; Object.assign(api, { sendInput: () => { tab.line!.handlers!.onInputEvent!('unsent'); } });
  tab.type('hé'); expect(tab.router.lostInput(S)).toMatchObject({ unsent: 2 }); expect(tab.router.lostInput(S)?.more).toBeUndefined();
});

it('says that there was more when a loss has no number', async () => {
  const tab = await typing('make', 1); tab.router.noteUnsentInput(S); expect(tab.router.lostInput(S)).toBeNull();
  tab.router.remove(B); await tick(KEEP_MS + 30_000); expect(tab.router.lostInput(S)).toMatchObject({ maybe: 4, more: true });
  tab.router.dismissInputNotice(S); expect(tab.router.lostInput(S)).toBeNull(); tab.type('x'); await tick(KEEP_MS + 30_000); expect(tab.router.lostInput(S)?.more).toBeUndefined();
});

it('a loss without a number is still told when the rest has arrived after all, whichever came first', async () => {
  const tab = await typing('make', 4); tab.router.noteUnsentInput(S); tab.router.remove(B); await tick(KEEP_MS + 30_000); expect(tab.router.getInputNotice(S)).toBe('lost'); tab.connect().both();
  expect(tab.router.lostInput(S)).toBeNull(); expect(tab.router.getInputNotice(S)).toBe('unsent'); expect(tab.events.at(-1)).toBe('unsent');
});

it('a loss without a number is told again when the line goes, also when its own notice has long gone', async () => {
  const tab = await typing('make', 4); tab.router.noteUnsentInput(S); tab.router.remove(B); await tick(KEEP_MS + 30_000); await tick(600_000); tab.connect().both();
  expect(tab.router.lostInput(S)).toBeNull(); expect(tab.router.getInputNotice(S)).toBe('unsent');
});
