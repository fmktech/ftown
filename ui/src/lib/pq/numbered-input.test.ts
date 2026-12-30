/**
 * Numbered input from the page's terminal to the computer's: the real router, writer and connection logic on this side, the computer's
 * real module on the other, and between them lines that the test cuts, delays and lets arrive late.
 */
import { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InputWriters } from '../../../../bridge/src/direct-transport/input-writers';
import type { DirectMessage, HeldInputView, TerminalDataHandlers, TerminalInputEvent, TerminalTransportApi } from '../direct-transport/contract';
import { KEEP_MS, MAX_KEPT_CHARS, REFUSED_MS } from '../direct-transport/input-writer';
import { PeerInputs } from '../direct-transport/peer-inputs';
import { FORGET_MS, HOLD_MS } from './held-input';
import { screenState } from './screen-state';
import { QUICK_MS, RUN_MS, SETTLE_MS, WorkspaceTerminalTransport } from './workspace-terminal-transport';

const S = 's1', B = 'b1';

class Computer {
  typed: string[] = [];
  accepts = true;
  start = 1;
  numbers = true;
  /** Very old ones do not even say what they can do. */
  silent = false;
  /** Its output says what is written. */
  confirms = false;
  /** What the terminal shows; null: the screen shows everything typed. */
  screen: string | null = '$ ';
  writers = this.fresh();
  fresh() { return new InputWriters({ write: (_id, data) => { if (this.accepts) this.typed.push(data); return this.accepts; }, startOf: () => this.start }); }
  get shows() { return this.screen ?? `$ ${this.typed.join('')}`; }
}

/** One connection. Nothing moves until `up` or `down` is called. */
class Line {
  toComputer: DirectMessage[] = [{ kind: 'hello' } as DirectMessage];
  toPage: DirectMessage[] = [];
  closed = false;
  handlers?: TerminalDataHandlers;
  replies: Array<() => void> = [];
  readonly inputs = new PeerInputs(reply => { this.replies.push(reply); this.put({ kind: 'ping' }); }, message => this.put(message));
  readonly api: TerminalTransportApi;
  setMode!: (mode: 'connecting' | 'local') => void;
  /** The connection under it can be replaced by a faster one, while the old one goes on for some time. */
  next: Line = this;
  constructor(readonly computer: Computer) {
    this.api = { subscribeTerminal: (_s: string, _b: string, handlers: TerminalDataHandlers) => { this.next.wake(handlers); return () => this.next.inputs.detach(S); },
      sendInput: (id: string, data: string, typed?: boolean) => { if (!this.next.closed) this.next.inputs.input(id, data, typed); }, sendResize() {}, dispose: () => { this.close(); this.next.close(); }, getMode: () => 'local', getFallbackReason: () => null,
      inputSettled: () => this.next.inputs.settled(), outputSettled: () => new Promise<boolean>(done => { this.next.replies.push(() => done(true)); this.next.put({ kind: 'ping' }); }), onModeChange: (cb: (id: string, mode: 'connecting' | 'local') => void) => { this.setMode = mode => cb(S, mode); return () => {}; }, onBridgeReachabilityChange: () => () => {}, getDirectlyReachableBridgeIds: () => [B], onDirectCommandBridgesChange: () => () => {} } as unknown as TerminalTransportApi;
  }
  /** Attaches again, as after the page was in the background. */
  wake(handlers = this.handlers!) { this.handlers = handlers; this.inputs.attach(S, handlers); }
  /** Another connection under the same transport. */
  replace() { const line = new Line(this.computer), top = this.top ?? this; line.top = top; top.next = line; line.wake(this.handlers); return line; }
  top?: Line;
  put(message: DirectMessage) { if (!this.closed) this.toComputer.push(message); }
  close() { if (this.closed) return; this.closed = true; this.inputs.end(); }
  /** The computer takes in some of what is on its way. */
  up(count = Infinity) {
    const { computer } = this;
    for (const message of this.toComputer.splice(0, count)) {
      const answer = (reply?: DirectMessage) => { if (reply) this.toPage.push(reply); };
      if (message.kind === 'hello') { if (!computer.silent) answer({ kind: 'capabilities', commands: true, ...(computer.numbers && { numberedInput: true, outputConfirms: computer.confirms }) }); }
      else if (message.kind === 'ping') answer({ kind: 'pong' });
      else if (message.kind === 'detach') { if (computer.numbers) computer.writers.detach(this, S); }
      else if (message.kind === 'attach') { if (computer.numbers) answer(computer.writers.attach(this, 'device', message)); answer({ kind: 'screen', sessionId: S, data: computer.shows, seq: 0 }); if (computer.confirms) answer(this.output('')); }
      else if (message.kind === 'input') {
        const before = computer.typed.length;
        if (computer.numbers) answer(computer.writers.input(this, 'device', message)); else computer.typed.push(message.data);
        if (computer.typed.length > before && computer.screen === null) answer(this.output(message.data));
      }
    }
  }
  output(data: string): DirectMessage { return { kind: 'output', sessionId: S, data, seq: 1, ...(this.computer.confirms && this.computer.writers.writtenOn(this, S)) }; }
  /** The page takes in some of the answers. */
  down(count = Infinity) {
    for (const message of this.toPage.splice(0, count)) {
      if (this.closed) return;
      this.inputs.received(); this.inputs.message(message);
      if (message.kind === 'pong') this.replies.shift()?.();
      else if (message.kind === 'screen') this.handlers?.onScreen(message.data);
      else if (message.kind === 'output') this.handlers?.onOutput(message.data);
    }
  }
  both() { for (let i = 0; i < 6; i++) { this.up(); this.down(); } }
}

let computer: Computer, router: WorkspaceTerminalTransport, view: HeldInputView | null, events: TerminalInputEvent[], shows: string | null, takes: boolean, hide: () => void;
const terminal = { screen: () => shows, drawn: (done: () => void) => done(), heldInput: (next: HeldInputView | null) => { view = next; }, takesInput: (next: boolean) => { takes = next; }, unsent() {} };
const connect = () => { const line = new Line(computer); router.add(B, line.api); return line; };
const type = (...keys: string[]) => { for (const key of keys) router.sendInput(S, key, true); };
beforeEach(() => {
  vi.useFakeTimers(); computer = new Computer(); router = new WorkspaceTerminalTransport(); view = null; events = []; shows = null; takes = false;
  hide = router.showTerminal(S, B, terminal);
  router.subscribeTerminal(S, B, { onScreen: data => { shows = data; }, onOutput: data => { shows += data; }, onInputEvent: event => { events.push(event); } });
});
afterEach(() => { router.dispose(); vi.useRealTimers(); });
const told = () => events.filter(event => event === 'lost' || event === 'unsent');

it('sends what the ended connection did not bring, by itself, to the same screen', () => {
  const one = connect(); one.both(); type('l', 's'); one.up(3); type(' ', '-', 'l'); router.remove(B); type('a', '\r');
  expect(computer.typed).toEqual(['l', 's']); expect(view).toMatchObject({ state: 'unconfirmed', characters: 7 });
  const two = connect(); two.both();
  expect(computer.typed.join('')).toBe('ls -la\r'); expect(view).toBeNull(); expect(told()).toEqual([]);
});

it('says nothing when all of it had arrived', () => {
  const one = connect(); one.both(); type('l', 's'); one.up(); router.remove(B); expect(view).toMatchObject({ state: 'unconfirmed', characters: 2 });
  connect().both(); expect(computer.typed).toEqual(['l', 's']); expect([view, told()]).toEqual([null, []]);
  type('\r'); expect(view).toBeNull();
});

it('offers it when the screen is another one', () => {
  const one = connect(); one.both(); type('y', '\r'); router.remove(B); type('n'); computer.screen = 'Delete all? ';
  const two = connect(); two.both(); expect(computer.typed).toEqual([]); expect(view).toMatchObject({ state: 'waiting', characters: 3, canSend: true });
  expect(router.heldText(S)).toBe('y\rn'); router.sendHeld(S); two.both(); expect(computer.typed).toEqual(['y', '\r', 'n']); expect(view).toBeNull();
});

it('nothing goes by itself when the way ended before a Ctrl-C, and Send sends all in order', () => {
  const one = connect(); one.both(); type('rm x', '\r'); type('\x03'); router.remove(B);
  const two = connect(); two.both(); expect(computer.typed).toEqual([]); expect(view).toMatchObject({ state: 'waiting', characters: 6, key: 'Ctrl-C' });
  router.sendHeld(S); two.both(); expect(computer.typed).toEqual(['rm x', '\r', '\x03']);
});

it('says whether what is typed goes out at once: not while a new program runs that the page has not signed on to', () => {
  expect(takes).toBe(false); const one = connect(); one.up(); expect(takes).toBe(false); one.down(); expect(takes).toBe(true);
  type('exit', '\r'); one.both(); expect(takes).toBe(true);
  computer.start++; one.toPage.push(computer.writers.startedAnew(one, S)!, one.output('$ ')); one.down(); expect(takes).toBe(false);
  vi.advanceTimersByTime(REFUSED_MS); one.up(); expect(takes).toBe(false); one.down(); expect(takes).toBe(true);
  type('ls'); one.both(); expect(computer.typed).toEqual(['exit', '\r', 'ls']); expect([view, told()]).toEqual([null, []]);
});

/** With a real terminal: a new program has written its prompt, and the page has not signed on to it yet. A notice comes in below, so the terminal gets two lines less. */
it.each<[string, { before?: string; keys: string[]; later: string; sent: string[] }]>([
  ['goes by itself, once, to the same prompt', { keys: ['ls', '\r'], later: '', sent: ['ls', '\r'] }],
  ['waits when a question came after it was typed', { keys: ['y'], later: '\r\nDelete all? ', sent: [] }],
  ['waits with a key in it that stops something', { keys: ['ls', '\x03'], later: '', sent: [] }],
  ['waits behind older text that waits', { before: 'old', keys: ['ls', '\r'], later: '', sent: [] }],
])('typed at the prompt of a new program, just before its terminal gets smaller: it %s', async (_, { before, keys, later, sent }) => {
  hide(); router.dispose(); router = new WorkspaceTerminalTransport();
  const term = new Terminal({ cols: 40, rows: 12, allowProposedApi: true }), pass = () => vi.advanceTimersByTimeAsync(50);
  hide = router.showTerminal(S, B, { ...terminal, screen: () => screenState(term), drawn: done => { term.write('', done); } });
  router.subscribeTerminal(S, B, { onScreen: data => { term.write('\x1bc' + data); }, onOutput: data => { term.write(data); }, onInputEvent: event => { events.push(event); } });
  const one = connect(); one.both(); await pass(); one.both(); await pass();
  type('exit', '\r'); one.both(); computer.typed = [];
  // On its way to the program that has ended: refused, so it waits for the person.
  if (before) { computer.start++; type(before); one.up(); } else { computer.start++; one.toPage.push(computer.writers.startedAnew(one, S)!); }
  computer.screen = 'new$ '; one.toPage.push(one.output('\x1bcnew$ ')); one.down(); await pass(); expect(takes).toBe(false);
  type(...keys); expect(computer.typed).toEqual([]);
  term.resize(40, 10); computer.screen += later; if (later) one.toPage.push(one.output(later)); one.down(); await pass();
  await vi.advanceTimersByTimeAsync(REFUSED_MS); for (let i = 0; i < 3; i++) { one.both(); await pass(); }
  expect(computer.typed).toEqual(sent); if (sent.length) expect([view, takes, told()]).toEqual([null, true, []]); else expect(view).toMatchObject({ state: 'waiting', canSend: true });
});

it('says so neither without a line, nor on a silent one, nor while text waits', async () => {
  const one = connect(); one.both(); expect(takes).toBe(true);
  router.setSilent(B, true); expect(takes).toBe(false); router.setSilent(B, false); one.both(); await vi.advanceTimersByTimeAsync(0); one.both(); await vi.advanceTimersByTimeAsync(0); expect(takes).toBe(true);
  router.remove(B); expect(takes).toBe(false); type('y'); computer.screen = 'Delete all? ';
  const two = connect(); two.both(); expect(view).toMatchObject({ state: 'waiting' }); expect(takes).toBe(false);
  router.sendHeld(S); two.both(); expect(takes).toBe(true);
});

it('what the old connection still delivers is written nowhere, also not after an attach that came late', () => {
  const one = connect(); one.both(); type('a', 'b'); router.remove(B);
  const two = connect(); two.both(); expect(computer.typed).toEqual(['a', 'b']); one.up(); type('c'); two.both(); one.up();
  expect(computer.typed).toEqual(['a', 'b', 'c']); expect(told()).toEqual([]);
});

it('a third connection asks anew when the second ended without an answer', () => {
  const one = connect(); one.both(); type('a'); router.remove(B); const two = connect(); type('b'); router.remove(B); type('c');
  const three = connect(); three.both(); two.up(); type('d'); three.both(); expect(computer.typed.join('')).toBe('abcd'); expect([view, told()]).toEqual([null, []]);
});

it('nothing leaves before the answer, and keys typed meanwhile keep their order', () => {
  const one = connect(); one.both(); type('a'); router.remove(B); const two = connect(); type('b'); two.up(); type('c');
  expect(computer.typed).toEqual([]); two.down(); two.both(); expect(computer.typed.join('')).toBe('abc');
});

it('keys typed right after opening go at once, and are followed too', () => {
  const one = connect(); type('a'); one.up(); expect(computer.typed).toEqual(['a']); one.down(); one.both(); expect([view, told()]).toEqual([null, []]);
  type('b'); router.remove(B); connect().both(); expect(computer.typed).toEqual(['a', 'b']);
});

it('refused input waits for the person, is not confirmed by the pong behind it, and does not go round in circles', () => {
  const one = connect(); one.both(); type('a'); one.both(); computer.accepts = false; type('b', 'c'); one.both();
  expect(view).toMatchObject({ state: 'waiting', characters: 2, canSend: false });
  for (let i = 0; i < 20; i++) { vi.advanceTimersByTime(REFUSED_MS); one.both(); }
  expect(view).toMatchObject({ state: 'waiting', characters: 2, canSend: true }); expect(computer.typed).toEqual(['a']);
  computer.accepts = true; type('x'); one.both(); router.sendHeld(S); one.both(); expect(computer.typed).toEqual(['a', 'x', 'b', 'c']); expect(told()).toEqual([]);
});

it('a pong asked before a refusal does not confirm the numbers used again', () => {
  const one = connect(); one.both(); computer.accepts = false; type('a', 'b'); one.up(); const late = one.toPage.splice(1); one.down();
  computer.accepts = true; vi.advanceTimersByTime(REFUSED_MS); one.toPage.push(...late.filter(message => message.kind !== 'pong')); one.up(); one.down();
  router.sendHeld(S); one.toPage.push(...late.filter(message => message.kind === 'pong')); one.down();
  router.remove(B); expect(view).toMatchObject({ state: 'unconfirmed', characters: 2 }); connect().both(); expect(computer.typed).toEqual(['a', 'b']);
});

it('a screen that was on its way does not send refused input or let new input out', () => {
  const one = connect(); one.both(); computer.accepts = false; type('a'); one.up(); computer.accepts = true;
  one.toPage.push({ kind: 'screen', sessionId: S, data: '$ ', seq: 0 }); one.down(); type('b'); one.both();
  expect(computer.typed).toEqual([]); expect(view).toMatchObject({ characters: 2, canSend: false });
  vi.advanceTimersByTime(REFUSED_MS); one.both(); expect(view).toMatchObject({ characters: 2, canSend: true }); expect(computer.typed).toEqual([]);
});

it('a computer that has forgotten the writer: nobody can say, the person decides about the rest, and typing goes on', () => {
  const one = connect(); one.both(); type('a'); router.remove(B); type('b'); computer.writers = computer.fresh();
  const two = connect(); two.both(); expect(told()).toEqual(['lost']); expect(view).toMatchObject({ state: 'waiting', characters: 1 });
  rest(); type('c', 'd'); two.both(); expect(computer.typed).toEqual(['c', 'd']); router.remove(B); type('e'); connect().both(); expect(told()).toEqual(['lost']); expect(computer.typed).toEqual(['c', 'd']);
});

it('a terminal started anew under the same id gets nothing of the old one by itself', () => {
  const one = connect(); one.both(); type('a'); router.remove(B); computer.start++; connect().both(); expect(told()).toEqual(['lost']); expect(computer.typed).toEqual([]);
});

it('a computer that numbers nothing: as before, and no text is kept for it', () => {
  computer.numbers = false; const one = connect(); one.both(); type('a'); one.both(); type('b'); router.remove(B);
  expect(told()).toEqual(['lost']); expect(view).toBeNull(); type('c'); const two = connect(); two.both();
  expect(computer.typed).toEqual(['a']); expect(view).toMatchObject({ state: 'waiting', characters: 1 });
});

it('a computer that no longer numbers after an update backwards', () => {
  const one = connect(); one.both(); type('a'); router.remove(B); expect(told()).toEqual([]); computer.numbers = false; const two = connect(); two.both();
  expect(told()).toEqual(['lost']); expect(view).toBeNull(); type('b'); two.both(); expect(computer.typed).toEqual(['b']);
});

it('a computer with no room for another terminal takes its input without numbers', () => {
  const lines = Array.from({ length: 256 }, () => ({})); lines.forEach((line, i) => computer.writers.attach(line, 'device', { sessionId: S, writer: `writer-of-others-${i}`, a: 1, sent: 0 }));
  const one = connect(); one.both(); type('a'); one.both(); expect(computer.typed).toEqual(['a']); expect(view).toBeNull();
  type('b'); router.remove(B); expect(told()).toEqual(['lost']);
});

it('older text that waits stays in front, and what was not written goes before what was typed behind it', () => {
  const one = connect(); one.both(); router.remove(B); type('A'); computer.screen = 'other '; const two = connect(); two.both(); rest();
  type('x', 'y'); router.remove(B); expect(view).toMatchObject({ state: 'waiting', characters: 1, later: 2 }); type('z'); expect(view).toMatchObject({ later: 3 });
  const three = connect(); three.both(); expect(router.heldText(S)).toBe('A'); router.sendHeld(S); expect(router.heldText(S)).toBe('xyz'); router.sendHeld(S); three.both();
  expect(computer.typed.join('')).toBe('Axyz');
});

it('without anything typed behind it, it is a text of its own behind the older one, and the next keys join it', () => {
  const one = connect(); one.both(); router.remove(B); type('A'); computer.screen = 'other '; connect().both(); rest(); type('x'); router.remove(B);
  const line = connect(); line.up(); line.down(2); router.remove(B); type('y'); connect().both(); router.sendHeld(S); expect(router.heldText(S)).toBe('xy');
});

it('Discard while it is not known drops all of it, and typing goes on with the right numbers', () => {
  const one = connect(); one.both(); type('a', 'b'); one.up(2); router.remove(B); type('c'); router.discardHeld(S); expect(view).toBeNull();
  const two = connect(); two.both(); expect([view, told()]).toEqual([null, []]); const before = computer.typed.length; type('d'); two.both(); expect(computer.typed.slice(before)).toEqual(['d']);
});

it('mouse movement and answers of the terminal are never offered', () => {
  const one = connect(); one.both(); type('a'); router.sendInput(S, '\x1b[<35;1;1M'); type('b'); router.sendInput(S, '\x1b[I', false); router.remove(B);
  connect().both(); expect(computer.typed).toEqual(['a', 'b']);
});

it('it is too late to go by itself after ten seconds, counted from its first key', () => {
  const one = connect(); one.both(); type('a'); vi.advanceTimersByTime(HOLD_MS - 1000); router.remove(B); type('b'); vi.advanceTimersByTime(1000);
  connect().both(); expect(computer.typed).toEqual([]); expect(view).toMatchObject({ state: 'waiting', characters: 2 });
});

it('is compared with the screen its first key was typed for, not with a later one', () => {
  computer.screen = null; const one = connect(); one.both(); type('a'); one.both(); type('b'); one.toPage.push({ kind: 'output', sessionId: S, data: '!', seq: 9 }); one.down(); type('c');
  router.remove(B); connect().both(); expect(computer.typed.join('')).toBe('abc');
});

it('is forgotten after five minutes, with the note', () => {
  const one = connect(); one.both(); type('a'); router.remove(B); vi.advanceTimersByTime(KEEP_MS + 1); expect([view, told()]).toEqual([null, ['lost']]);
  connect().both(); expect(computer.typed).toEqual([]); type('b'); expect(FORGET_MS).toBe(KEEP_MS);
});

it('is dropped with the note when the computer is locked, and when the person leaves the terminal', () => {
  const one = connect(); one.both(); type('a'); router.forgetHeld(B); router.remove(B); expect([view, told()]).toEqual([null, ['lost']]); connect().both(); expect(computer.typed).toEqual([]);
  type('b'); router.remove(B); expect(told()).toEqual(['lost']); hide(); vi.advanceTimersByTime(0); expect(told()).toEqual(['lost', 'lost']);
});

it('input on its way when the person leaves the terminal is lost with the connection, as before', () => {
  const one = connect(); one.both(); type('a'); hide(); vi.advanceTimersByTime(0); one.close(); expect(told()).toEqual(['lost']);
});

it('offers the beginning of too much, and says that the rest was not sent', () => {
  const one = connect(); one.both(); type('a', 'x'.repeat(MAX_KEPT_CHARS), 'b'); router.remove(B); type('c'); connect().both();
  expect(computer.typed).toEqual([]); expect(told()).toEqual(['unsent']); expect(router.heldText(S)).toBe('a'); expect(view).toMatchObject({ later: 1 });
});

it('a planned change with keys typed meanwhile, whose first answer is slow', async () => {
  const one = connect(); one.both(); type('a'); one.both(); let two!: Line;
  const change = router.handover(B, () => { two = connect(); }); type('b'); one.both(); await vi.advanceTimersByTimeAsync(0); type('c'); one.both(); await vi.advanceTimersByTimeAsync(0); await change;
  type('d'); two.up(); expect(computer.typed.join('').length).toBeLessThan(4); two.down(); type('e'); two.both(); expect(computer.typed.join('')).toBe('abcde'); expect([view, told()]).toEqual([null, []]);
});

it('a planned change goes straight on, whatever the new screen shows', async () => {
  const one = connect(); one.both(); type('a'); one.both(); let two!: Line;
  const change = router.handover(B, () => { computer.screen = 'other '; two = connect(); }); type('b'); one.both(); await vi.advanceTimersByTimeAsync(0); type('c'); one.both(); await vi.advanceTimersByTimeAsync(0); await change;
  type('d'); two.both(); expect(computer.typed.join('')).toBe('abcd'); expect([view, told()]).toEqual([null, []]);
});

it('keys typed during a planned change are not put behind later ones when the new connection is silent', async () => {
  const one = connect(); one.both(); type('a'); one.both(); const change = router.handover(B, () => { connect(); }); type('b'); one.both(); await vi.advanceTimersByTimeAsync(0); type('c'); one.both(); await vi.advanceTimersByTimeAsync(0); await change;
  router.setSilent(B, true); type('d'); await vi.advanceTimersByTimeAsync(5000); router.remove(B); const last = connect(); last.both(); expect([computer.typed.join(''), router.heldText(S), view, told()]).toEqual(['ab', 'd', { state: 'waiting', characters: 1, canSend: true }, ['unsent']]);
});

it('keys typed during a planned change are not put behind later ones when older text waits too', async () => {
  const one = connect(); one.both(); type('a'); one.both(); router.remove(B); type('A'); computer.screen = 'other '; const two = connect(); two.both(); vi.advanceTimersByTime(300); two.both();
  const change = router.handover(B, () => { connect(); }); two.up(); two.down(); await vi.advanceTimersByTimeAsync(0); rest(); type('c'); two.both(); await vi.advanceTimersByTimeAsync(0); await change;
  router.setSilent(B, true); type('d'); await vi.advanceTimersByTimeAsync(5000); router.remove(B); connect().both(); expect(told()).toEqual(['unsent']);
  router.sendHeld(S); expect(router.heldText(S)).toBe('d');
});

it('an answer about another terminal changes nothing', () => {
  const one = connect(); one.both(); type('a'); one.toPage.push({ kind: 'written', sessionId: S, writer: 'somebody-elses-one', a: 1, n: 0 }); one.down(); expect(view).toBeNull(); type('b'); one.both(); expect(computer.typed).toEqual(['a', 'b']);
});

it('keys typed during a planned change whose new connection ends at once are kept', async () => {
  const one = connect(); one.both(); let two!: Line; const change = router.handover(B, () => { two = connect(); }); type('a'); one.up(); one.down(); await vi.advanceTimersByTimeAsync(0); type('b'); one.both(); await vi.advanceTimersByTimeAsync(0); await change;
  two.close(); router.remove(B); connect().both(); expect(computer.typed.join('')).toBe('ab'); expect([view, told()]).toEqual([null, []]);
});

it('a key refused during a planned change takes the ones typed behind it along', async () => {
  const one = connect(); one.both(); type('a'); one.up(); const change = router.handover(B, () => { connect(); }); one.up(); computer.accepts = false; type('b'); one.down(); await vi.advanceTimersByTimeAsync(0);
  type('c'); one.up(); one.down(1); expect(view).toMatchObject({ state: 'waiting', characters: 2 }); expect(router.heldText(S)).toBe('bc'); one.both(); await vi.advanceTimersByTimeAsync(5000); await change; expect(told()).toEqual([]);
});

it('what is typed right after opening is followed even if the connection ends before the computer said anything', () => {
  const one = connect(); type('a'); one.up(); router.remove(B); expect(told()).toEqual([]); const two = connect(); type('b'); two.both();
  expect(computer.typed).toEqual(['a']); expect(view).toMatchObject({ state: 'waiting', characters: 1 }); expect(told()).toEqual([]);
});

it('a computer that does not say what it can do numbers nothing', () => {
  computer.numbers = false; computer.silent = true; const one = connect(); type('a'); one.both(); type('b'); router.remove(B); expect(told()).toEqual(['lost']); expect(view).toBeNull();
});

it('attaching again on the same connection does not hold anything up', () => {
  const one = connect(); one.both(); type('a'); one.wake(); type('b'); one.up(); expect(computer.typed).toEqual(['a', 'b']); one.both(); one.wake(); one.wake(); type('c'); one.both(); expect(computer.typed).toEqual(['a', 'b', 'c']);
  expect([view, told()]).toEqual([null, []]); type('d'); one.both(); expect(computer.typed).toHaveLength(4);
});

it('a refusal that crosses with another attach is still noticed, whatever the pong says', () => {
  const one = connect(); one.both(); computer.accepts = false; type('a'); one.up(); computer.accepts = true; one.wake(); one.down(); expect(view).toBeNull(); one.both();
  expect(view).toMatchObject({ state: 'waiting', characters: 1 }); expect(computer.typed).toEqual([]);
});

it('a connection replaced under the same transport: nothing is sent past the question, and the old one confirms and ends nothing', () => {
  const one = connect(); one.both(); type('a', 'b'); one.up(2); type('c', 'd', 'e', 'f'); const two = one.replace(); type('g'); expect(view).toMatchObject({ state: 'unconfirmed', characters: 7 });
  one.up(); two.both(); expect(computer.typed.join('')).toBe('abcdefg'); type('h'); one.down(); one.close(); expect(told()).toEqual([]); expect(view).toBeNull();
  router.remove(B); expect(view).toMatchObject({ state: 'unconfirmed', characters: 1 }); connect().both(); expect(computer.typed.join('')).toBe('abcdefgh');
});

it('a second terminal on a computer that numbers nothing is told at once', () => {
  computer.numbers = false; const one = connect(); one.both(); hide(); vi.advanceTimersByTime(0); router.showTerminal(S, B, terminal);
  router.subscribeTerminal(S, B, { onScreen: data => { shows = data; }, onOutput() {}, onInputEvent: event => { events.push(event); } }); one.up(); one.down(); type('a'); router.remove(B); expect(told()).toEqual(['lost']); expect(view).toBeNull();
});

it('a computer that was updated numbers from its first connection on', () => {
  computer.numbers = false; const one = connect(); one.both(); type('a'); vi.advanceTimersByTime(300); one.both(); router.remove(B); computer.numbers = true;
  const two = connect(); two.api.sendInput(S, 'b', true); two.both(); type('c', 'd'); two.up(1); router.remove(B); connect().both(); expect(computer.typed).toEqual(['a', 'b', 'c', 'd']); expect(told()).toEqual([]);
});

it('what an older connection says late about its computer does not count for the new one', () => {
  computer.silent = true; const one = connect(); type('a'); one.up(); computer.silent = false; const two = one.replace(); two.both(); type('b'); one.down(); router.remove(B);
  expect(view).toMatchObject({ state: 'unconfirmed', characters: 1 }); connect().both(); expect(computer.typed).toEqual(['a', 'b']); expect(told()).toEqual([]);
});

it('compares with what was drawn when the key was typed, though output is drawn some time after it came', () => {
  const drawing: Array<() => void> = []; let drawn = ''; hide(); const read = vi.fn(() => drawn);
  router.showTerminal(S, B, { ...terminal, screen: read, drawn: done => { const upTo = shows!; drawing.push(() => { drawn = upTo; done(); }); } }); const draw = () => { for (const step of drawing.splice(0)) step(); };
  const out = (data: string) => { one.toPage.push({ kind: 'output', sessionId: S, data, seq: 1 }); one.down(); };
  computer.screen = null; const one = connect(); one.both(); draw(); draw(); const before = read.mock.calls.length; type('a', 'b', 'c'); expect(read.mock.calls.length - before).toBeLessThanOrEqual(1);
  one.both(); vi.advanceTimersByTime(300); one.both(); out('1'); out('2'); drawing.splice(0, 1)[0](); type('d'); draw(); draw(); type('e'); one.up(1); router.remove(B); // `d` arrived; `e` was typed for `abc12`
  computer.screen = shows; const two = connect(); two.both(); draw(); draw(); two.both(); expect(computer.typed.join('')).toBe('abcde'); expect(view).toBeNull();
});

it('confirmed text no longer counts against what can be kept', () => {
  const one = connect(); one.both(); for (let i = 0; i < 3; i++) { type('x'.repeat(MAX_KEPT_CHARS / 2)); one.both(); vi.advanceTimersByTime(300); one.both(); } type('ab'); router.remove(B); connect().both();
  expect(told()).toEqual([]); expect(computer.typed.at(-1)).toBe('ab');
});

it('scrolling that is refused does not let the next key out with an old screen', () => {
  const one = connect(); one.both(); computer.accepts = false; router.sendInput(S, '\x1b[I', false); one.up(); computer.accepts = true; one.down(); expect(view).toBeNull(); type('b'); const { characters } = view!; vi.advanceTimersByTime(900);
  one.toPage.push({ kind: 'screen', sessionId: S, data: '$ ', seq: 0 }); one.down(); expect(computer.typed).toEqual([]); vi.advanceTimersByTime(100); one.both(); expect(characters).toBe(1); expect(computer.typed).toEqual(['b']); expect(view).toBeNull();
});

/** The person looks at another session; `back` when they return. */
let cancel: () => void;
const subscribe = () => { cancel = router.subscribeTerminal(S, B, { onScreen: data => { shows = data; }, onOutput: data => { shows += data; }, onInputEvent: event => { events.push(event); } }); };
const leave = () => { cancel(); hide(); vi.advanceTimersByTime(0); };
const back = () => { hide = router.showTerminal(S, B, terminal); subscribe(); };

it('reports what was typed before the person looked at another session and came back on a dead line', () => {
  subscribe(); const one = connect(); one.both(); type('x', 'y'); leave(); back(); router.remove(B); const two = connect(); two.both();
  expect(computer.typed).toEqual([]); expect(told()).toEqual(['lost']); expect(router.getInputNotice(S)).toBe('lost');
});

it('reports it also when the person goes on typing there, and offers only the later text', () => {
  subscribe(); const one = connect(); one.both(); type('x'); leave(); back(); type('y'); router.remove(B); expect(told()).toEqual(['lost']); connect().both();
  expect(computer.typed).toEqual([]); expect(view).toMatchObject({ state: 'waiting', characters: 1 }); expect(router.heldText(S)).toBe('y');
});

it('reports nothing when all of it had arrived before', () => {
  subscribe(); const one = connect(); one.both(); type('x'); leave(); back(); vi.advanceTimersByTime(300); one.both(); vi.advanceTimersByTime(300); one.both(); type('y'); router.remove(B); connect().both();
  expect(told()).toEqual([]); expect(computer.typed).toEqual(['x', 'y']);
});

/** `A` waits, `B` was typed later and waits as well, and the line is good. */
const twoTexts = () => {
  const one = connect(); one.both(); router.remove(B); type('A'); computer.screen = 'other '; const two = connect(); two.both(); rest(); type('x'); two.both(); router.remove(B); type('B'); const three = connect(); three.both();
  expect(router.heldText(S)).toBe('A'); expect(view).toMatchObject({ characters: 1, later: 1 }); rest(); return three;
};
const texts = () => { const all: string[] = []; while (router.heldText(S)) { all.push(router.heldText(S)); router.discardHeld(S); } return all; };

it('a text sent on a dead line comes back in front of the one typed after it', () => {
  twoTexts(); router.sendHeld(S); router.remove(B); expect(view).toMatchObject({ state: 'unconfirmed', characters: 1, later: 1 }); const four = connect(); four.both();
  router.sendHeld(S); router.sendHeld(S); four.both(); expect(computer.typed).toEqual(['x', 'A', 'B']);
});

it('with it what was typed directly after it, and what was typed last stays last', () => {
  twoTexts(); router.sendHeld(S); type('c'); router.remove(B); type('d'); connect().both(); expect(texts()).toEqual(['Ac', 'B', 'd']);
});

it('typed text of which the text before arrived stays behind the one that waits', () => {
  const three = twoTexts(); router.sendHeld(S); type('c'); three.up(1); three.toComputer = []; router.remove(B); type('d'); connect().both(); expect(computer.typed).toEqual(['x', 'A']); expect(texts()).toEqual(['B', 'cd']);
});

it('two texts sent on a dead line go again as they were sent, to the same screen', () => {
  twoTexts(); router.sendHeld(S); router.sendHeld(S); type('c'); router.remove(B); type('d'); connect().both(); expect(computer.typed).toEqual(['x', 'A', 'B', 'c', 'd']);
});

it('discards only the text that is not confirmed, not the one behind it', () => {
  twoTexts(); router.sendHeld(S); router.remove(B); router.discardHeld(S); connect().both(); expect(computer.typed).toEqual(['x']); expect(texts()).toEqual(['B']);
});

it('what was typed past two texts comes back with the first of them, once that was sent', () => {
  twoTexts(); type('c'); router.sendHeld(S); type('d'); router.remove(B); connect().both(); expect(texts()).toEqual(['cAd', 'B']);
});

it('what is typed after a single sent text goes with it', () => {
  const one = connect(); one.both(); router.remove(B); type('A'); computer.screen = 'other '; connect().both(); router.sendHeld(S); router.remove(B); type('d'); connect().both(); expect(computer.typed).toEqual(['A', 'd']); expect(view).toBeNull();
});

it('input of another session that is not confirmed is no loss here', () => {
  subscribe(); const one = connect(); one.both(); type('x'); one.inputs.input('s2', 'q', true); leave(); back(); one.up(5); one.down(); type('y'); router.remove(B); expect(told()).toEqual([]);
});

it.each([true, false])('keeps the order when Send is pressed while a planned change waits for the last keys, written %s', async written => {
  const three = twoTexts(); let four!: Line; const change = router.handover(B, () => { four = connect(); }); three.up(); three.down(); type('c'); await vi.advanceTimersByTimeAsync(0);
  router.sendHeld(S); expect(three.toComputer.map(message => message.kind)).not.toContain('detach'); expect(three.toComputer.filter(message => message.kind === 'input')).toHaveLength(1); // `A` is held
  for (let i = 0; i < 3; i++) { three.both(); await vi.advanceTimersByTimeAsync(200); } await change; if (written) four.both(); else { four.up(2); four.down(); } router.remove(B); connect().both();
  expect([...computer.typed, ...texts()]).toEqual(['x', 'c', 'A', 'B']);
});

it('a text sent during a planned change comes back in front of the later one, with the key that was refused before it', async () => {
  const three = twoTexts(); const change = router.handover(B, () => { connect(); }); three.up(); three.down(); computer.accepts = false; type('c'); await vi.advanceTimersByTimeAsync(0);
  router.sendHeld(S); three.up(); three.down(); await vi.advanceTimersByTimeAsync(5000); await change; expect(texts()).toEqual(['cA', 'B']);
});

it.each([false, true])('holds the rest of a line behind its beginning when a planned change begins before the terminal has answered, %s', async planned => {
  const one = connect(); one.both(); router.remove(B); type('A'); computer.screen = 'other '; connect().both(); router.remove(B); let last = connect(); type('l');
  if (planned) void router.handover(B, () => { last = connect(); }); await vi.advanceTimersByTimeAsync(0); type('s', '\r');
  for (let i = 0; i < 5; i++) { last.both(); await vi.advanceTimersByTimeAsync(300); } expect(computer.typed).toEqual([]); expect(texts()).toEqual(['Als\r']);
});

it('text sent during a planned change that ends without its line comes back in front of the later one', async () => {
  const three = twoTexts(); void router.handover(B, () => { connect(); }); three.up(); three.down(); type('c'); await vi.advanceTimersByTimeAsync(0); router.sendHeld(S); three.up(1); three.toComputer = [];
  router.remove(B); const four = connect(); four.both(); await vi.advanceTimersByTimeAsync(3000); four.both(); expect(computer.typed).toEqual(['x', 'c']); expect(texts()).toEqual(['A', 'B']);
});

it('what is typed during a planned change does not go on behind text that was too long to keep', async () => {
  const one = connect(); one.both(); type('a'); const change = router.handover(B, () => { connect(); }); one.up(); one.down(); computer.accepts = false; type('x'.repeat(MAX_KEPT_CHARS - 5), 'y'.repeat(10)); await vi.advanceTimersByTimeAsync(0); type('m');
  one.up(); one.down(); expect(told()).toContain('unsent'); expect(router.heldText(S)).toBe('x'.repeat(MAX_KEPT_CHARS - 5)); expect(view?.later).toBe(1); await vi.advanceTimersByTimeAsync(5000); await change;
});

it('keeps the order when Send is pressed during a planned change', async () => {
  const three = twoTexts(); let four!: Line; const change = router.handover(B, () => { four = connect(); }); three.up(); three.down(); await vi.advanceTimersByTimeAsync(0);
  router.sendHeld(S); three.both(); await vi.advanceTimersByTimeAsync(0); await change; four.up(2); four.down(); router.remove(B); connect().both();
  const left = texts(); expect([...computer.typed, ...left]).toEqual(['x', 'A', 'B']);
});

/** Small and fast; the same numbers on every run. */
function random(seed: number) { return (below: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * below); }; }

it('whatever the lines do, the terminal gets the text once and in order, and the offer begins where it stopped', async () => {
  const count = { cuts: 0, planned: 0, replaced: 0, woken: 0, silences: 0, offered: 0, refusals: 0, late: 0 };
  for (let seed = 1; seed <= 1000; seed++) {
    const pick = random(seed); computer = new Computer(); computer.confirms = seed % 2 === 0; computer.screen = pick(2) ? '$ ' : null;
    router.dispose(); router = new WorkspaceTerminalTransport(); shows = null; view = null; events = [];
    router.showTerminal(S, B, terminal); router.subscribeTerminal(S, B, { onScreen: data => { shows = data; }, onOutput: data => { shows += data; }, onInputEvent: event => { events.push(event); } });
    let line = connect(), n = 0, all = '', changing: Promise<void> | undefined; const old: Line[] = [];
    line.both();
    const waits = () => { const now = view as HeldInputView | null; return now?.state === 'waiting' ? now : null; };
    const send = () => { while (waits()?.canSend) { count.offered++; router.sendHeld(S); } };
    for (let step = 0; step < 60; step++) switch (pick(13)) {
      // The person sends what waits before typing on: otherwise the order would be the person's own.
      case 0: case 1: case 2: { send(); if (waits()) break; const key = String.fromCodePoint(0x4e00 + n++); all += key; type(key); break; }
      case 3: line.up(1 + pick(3)); break;
      case 4: line.down(1 + pick(3)); break;
      case 5: line.both(); break;
      case 6: if (pick(2)) { count.cuts++; old.push(line); router.remove(B); line = connect(); } break;
      case 7: { const before = old[pick(old.length || 1)]; if (before?.toComputer.length) { count.late++; before.up(1 + pick(4)); if (pick(2)) before.down(1 + pick(4)); if (!pick(3)) before.close(); } break; }
      case 8: if (pick(3)) vi.advanceTimersByTime(pick(1500)); else { computer.accepts = !computer.accepts; if (!computer.accepts) count.refusals++; } break;
      case 9: count.woken++; line.wake(); break;
      case 10: if (!pick(3)) { count.replaced++; old.push(line); line = line.replace(); } else router.sendInput(S, '\x1b[I', false); break;
      // Not during a planned change: then keys are dropped with a note, see above.
      case 12: if ((router as unknown as { handovers: Map<string, unknown> }).handovers.size) break; count.silences++; router.setSilent(B, true, !!pick(2)); line.both(); router.setSilent(B, false); line.both(); await vi.advanceTimersByTimeAsync(0); break;
      case 11: if (!changing) { changing = router.handover(B, () => { count.planned++; old.push(line); line = connect(); }).finally(() => { changing = undefined; }); } await vi.advanceTimersByTimeAsync(0); break;
    }
    const got = computer.typed.join('').replaceAll('\x1b[I', ''); expect(all.startsWith(got), `seed ${seed}: ${got} of ${all}`).toBe(true);
    computer.accepts = true;
    for (let i = 0; i < 25; i++) { for (const before of old) before.both(); line.both(); await vi.advanceTimersByTimeAsync(REFUSED_MS); line.both(); send(); }
    expect(computer.typed.join('').replaceAll('\x1b[I', ''), `seed ${seed}`).toBe(all); expect(view, `seed ${seed}`).toBeNull(); expect(told(), `seed ${seed}`).toEqual([]);
  }
  expect(Math.min(...Object.values(count)), JSON.stringify(count)).toBeGreaterThan(300);
}, 60_000);

const size = (now: HeldInputView | null) => (now?.characters ?? 0) + (now?.later ?? 0);

/** The person pauses: what is typed next does not belong to what was typed before. */
function rest() { vi.setSystemTime(Date.now() + RUN_MS + 1); }

/**
 * Here the person does not wait: types on while something waits, sends when they like, and looks at other sessions. Nothing may vanish without a word
 * or come twice. What was not confirmed when they left can still come later, with its note. A key typed past a waiting text overtakes it, as the person saw; all others keep their order.
 */
it('whatever the person does, nothing is lost without a word or written twice', async () => {
  const count = { left: 0, sent: 0, two: 0, lost: 0, none: 0, planned: 0, joined: 0, past: 0 };
  for (let seed = 1; seed <= 4000; seed++) {
    const pick = random(seed + 500_000); computer = new Computer(); computer.confirms = seed % 2 === 0; computer.screen = pick(2) ? '$ ' : null;
    router.dispose(); router = new WorkspaceTerminalTransport(); shows = null; view = null; events = []; back();
    // Also what is kept as a note for the time when they come back.
    const notes: string[] = [], inner = router as unknown as { inputNotices: { set(id: string, event: string): void } }, set = inner.inputNotices.set.bind(inner.inputNotices); inner.inputNotices.set = (id, event) => { notes.push(event); set(id, event); };
    let line = connect(), n = 0, all = ''; const past = new Set<string>(); let changing = false, last = '', at = 0; const old: Line[] = []; line.both();
    for (let step = 0; step < 60; step++) switch (pick(15)) {
      case 0: case 1: case 2: { const key = String.fromCodePoint(0x4e00 + n++); all += key; if (!pick(3)) rest();
        const before = view as HeldInputView | null, follows = !!last && Date.now() - at <= RUN_MS && !before?.later && router.heldText(S).endsWith(last); type(key); last = key; at = Date.now();
        if (before?.state === 'waiting' && size(view) === size(before)) { past.add(key); count.past++; expect(follows, `seed ${seed}: ${key} cut off`).toBe(false); } else if (before?.state === 'waiting' && before.canSend) count.joined++; break; }
      case 3: line.up(1 + pick(3)); break;
      case 4: line.down(1 + pick(3)); break;
      case 5: line.both(); break;
      case 6: if (pick(2)) { router.remove(B); if (!pick(3)) computer.screen = computer.screen === null ? null : `${pick(3)} $ `; line = connect(); } break;
      case 7: vi.advanceTimersByTime(pick(1500)); break;
      case 8: case 10: case 13: case 14: { const now = view as HeldInputView | null; if (now?.canSend) { count.sent++; if (now.later) count.two++; router.sendHeld(S); last = ''; } break; }
      case 11: if (!changing) { changing = true; count.planned++; void router.handover(B, () => { old.push(line); line = connect(); }).finally(() => { changing = false; }); } await vi.advanceTimersByTimeAsync(0); break;
      case 12: { const before = old.at(-1); if (before) { before.up(1 + pick(3)); before.down(1 + pick(3)); } break; }
      case 9: if (!pick(3)) { count.left++; for (const key of all) if (!computer.typed.includes(key)) past.add(key); leave(); if (pick(2)) line.both(); if (!pick(4)) { router.remove(B); line = connect(); } back(); } break;
    }
    for (let i = 0; i < 25; i++) { for (const before of old) before.both(); line.both(); await vi.advanceTimersByTimeAsync(300); line.both(); if ((view as HeldInputView | null)?.canSend) router.sendHeld(S); }
    const got = computer.typed.join(''); expect(new Set(got).size, `seed ${seed}: twice in ${got}`).toBe(got.length); expect(view, `seed ${seed}`).toBeNull();
    const kept = [...got].filter(key => !past.has(key)); expect(kept.join(''), `seed ${seed}: order of ${got}`).toBe([...kept].sort().join(''));
    if (got.length < all.length) { count.lost++; expect(notes.length, `seed ${seed}: ${got} of ${all}, and nobody was told`).toBeGreaterThan(0); } else if (!notes.length) count.none++;
  }
  expect(Math.min(...Object.values(count)), JSON.stringify(count)).toBeGreaterThan(50);
}, 60_000);

it.each([['Esc', '\x1b'], ['Ctrl-C', '\x03'], ['text while the screen moves', 'ls']])('after a return to the page over a good line nothing waits: %s', async (_name, keys) => {
  const one = connect(); one.both(); type('a'); one.both(); router.setSilent(B, true, true); type(keys);
  one.toPage.push({ kind: 'output', sessionId: S, data: '.', seq: 2 } as DirectMessage); one.both(); expect(computer.typed).toEqual(['a', keys]);
  router.setSilent(B, false); await vi.advanceTimersByTimeAsync(300); one.both(); expect(computer.typed).toEqual(['a', keys]); expect([view, told()]).toEqual([null, []]);
});

it('after a return over a dead line all of it goes by itself over the next one', () => {
  const one = connect(); one.both(); type('a'); one.both(); router.setSilent(B, true, true); type('l', 's'); vi.advanceTimersByTime(5000);
  router.remove(B); type('\r'); connect().both(); expect(computer.typed.join('')).toBe('als\r'); expect([view, told()]).toEqual([null, []]);
});

it('the same over a line that opened after the return and has not answered yet', () => {
  const one = connect(); one.both(); type('a'); one.both(); router.remove(B); const two = connect(); router.setSilent(B, true, true); type('l');
  router.remove(B); type('s'); expect(two.toComputer.some(message => message.kind === 'input')).toBe(false); connect().both(); expect(computer.typed.join('')).toBe('als'); expect(told()).toEqual([]);
});

it('a computer that does not number input gets text after a return as soon as it has answered, whatever its screen shows', async () => {
  computer.numbers = false; computer.screen = null; const one = connect(); one.both();
  for (let i = 1; i <= 5; i++) {
    computer.typed = []; router.setSilent(B, true, true); type('l', 's'); one.up(); expect(computer.typed).toEqual([]); expect(view).toBeNull();
    one.handlers!.onOutput(`an agent works ${i}\r\n`); type('\r');
    router.setSilent(B, false); one.up(); expect(computer.typed.join('')).toBe('ls\r'); one.both(); type('x'); one.up(); expect(computer.typed.join('')).toBe('ls\rx');
    await vi.advanceTimersByTimeAsync(0); one.both(); await vi.advanceTimersByTimeAsync(0);
  }
  expect(router.heldText(S)).toBe(''); expect(told()).toEqual([]);
});

it.each([['Esc', '\x1b'], ['Ctrl-C', '\x03'], ['Ctrl-D', '\x04'], ['Ctrl-Z', '\x1a'], ['Ctrl-\\', '\x1c']])('a computer that does not number input gets a stop key at once after a return, each time: %s', async (_name, key) => {
  computer.numbers = false; const one = connect(); one.both();
  for (let i = 1; i <= 5; i++) {
    router.setSilent(B, true, true); type(key); one.up(); expect(computer.typed).toHaveLength(i); expect(view).toBeNull();
    if (i % 2) { router.setSilent(B, true, true); type(key); one.up(); expect(computer.typed.splice(i)).toEqual([key]); } // back once more before the answer
    one.both(); router.setSilent(B, false); one.both(); await vi.advanceTimersByTimeAsync(0); one.both();
  }
  expect(computer.typed).toEqual(Array(5).fill(key)); expect([view, told()]).toEqual([null, []]);
});

it('a stop key does not pass text that is held, it goes with it', () => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); type('\x1b'); type('l', 's'); type('\x03'); one.up();
  expect(computer.typed).toEqual(['\x1b']); router.setSilent(B, false); one.up(); expect(computer.typed.join('')).toBe('\x1bls\x03'); expect([view, told()]).toEqual([null, []]);
});

it('a stop key and text wait behind text that waited before the return', async () => {
  computer.numbers = false; const one = connect(); one.both(); router.remove(B); type('l'); computer.screen = 'another'; const two = connect(); two.both(); expect(view).toMatchObject({ state: 'waiting', characters: 1 });
  router.setSilent(B, true, true); type('\x03'); type('s'); two.up(); expect(computer.typed).toEqual([]);
  router.setSilent(B, false); two.both(); await vi.advanceTimersByTimeAsync(0); two.both(); expect(computer.typed).toEqual([]);
  while (view) router.sendHeld(S); two.up(); expect(computer.typed.join('')).toBe('l\x03s');
});

/** What ends the trust in a line on which text was typed after a return. */
const against: Array<[string, () => void]> = [
  ['it is known to be silent', () => { router.setSilent(B, true); }],
  ['it ended', () => { router.remove(B); }],
];
it.each(against)('text typed after a return is told once %s, and goes by itself only to the same screen', async (_name, end) => {
  for (const other of [false, true]) {
    computer = new Computer(); computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); type('l', 's'); expect(view).toBeNull();
    end(); expect(view).toMatchObject({ state: 'holding', characters: 2 });
    if (other) computer.screen = 'another'; const two = connect(); two.both(); await vi.advanceTimersByTimeAsync(0); two.both();
    expect(computer.typed.join('')).toBe(other ? '' : 'ls'); expect(view?.state).toBe(other ? 'waiting' : undefined); router.discardHeld(S); router.remove(B);
  }
});
it.each(against)('text with a stop key in it, or typed before the screen changed, waits once %s', async (_name, end) => {
  for (const kind of ['stop key', 'screen']) {
    computer = new Computer(); computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); type('l');
    if (kind === 'stop key') type('\x03'); else { one.handlers!.onOutput('more'); one.handlers!.onScreen('$ '); }
    end(); expect(view).toMatchObject({ state: 'waiting' }); const two = connect(); two.both(); expect(computer.typed).toEqual([]); router.discardHeld(S); router.remove(B);
  }
});

it('an answer after the longest time of holding does not send text by itself any more', async () => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); type('l'); await vi.advanceTimersByTimeAsync(HOLD_MS - 1); expect(view).toBeNull();
  vi.setSystemTime(Date.now() + 1); router.setSilent(B, false); one.both(); await vi.advanceTimersByTimeAsync(0); one.both(); expect(computer.typed).toEqual([]); expect(view).toMatchObject({ state: 'waiting', characters: 1 });
});

it('a line that was known to be silent before the return is compared as before', async () => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true); type('l'); router.setSilent(B, true, true); type('s'); expect(view).toMatchObject({ state: 'holding', characters: 2 });
  one.handlers!.onOutput('more'); router.setSilent(B, false); one.both(); await vi.advanceTimersByTimeAsync(0); one.both(); expect(computer.typed).toEqual([]); expect(view).toMatchObject({ state: 'waiting' });
});

it('another terminal on the page, or one whose own connection ended, does not send what was typed after a return', () => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); type('l'); one.setMode('connecting');
  expect(view).toMatchObject({ state: 'holding' }); router.setSilent(B, false); one.up(); expect(computer.typed).toEqual([]);
});

it('text typed after a return while the connection changes as planned goes by itself, once and in order', async () => {
  computer.numbers = false; computer.screen = null; const one = connect(); one.both(); let two: Line | undefined;
  const change = router.handover(B, () => { two = connect(); }); one.both(); await vi.advanceTimersByTimeAsync(0); type('l'); router.setSilent(B, true, true); type('s'); router.setSilent(B, false); type('\r');
  for (let i = 0; i < 4; i++) { one.both(); two?.both(); await vi.advanceTimersByTimeAsync(0); }
  await change; two!.both(); expect(computer.typed.join('')).toBe('ls\r'); expect([view, told()]).toEqual([null, []]);
});

it.each([['an arrow key', '\x1b[A'], ['Alt and a letter', '\x1bb'], ['a paste with Esc in it', 'a\x1b']])('only a stop key alone goes at once after a return: %s', (_name, keys) => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); type(keys); one.up(); expect(computer.typed).toEqual([]); expect(router.heldText(S)).toBe(keys);
});

it('a stop key that went into a dead line after a return is told, and the text after it waits for the person', () => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); type('\x1b'); type('l', 's'); expect(told()).toEqual([]);
  router.remove(B); expect(told()).toEqual(['lost']); const two = connect(); two.both(); expect(computer.typed).toEqual([]); expect(view).toMatchObject({ state: 'waiting', characters: 2 });
});

it('a stop key is held when the line is known to be silent, or was so before the return, or was not ready yet', () => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); router.setSilent(B, true); type('\x1b'); one.up(); expect(computer.typed).toEqual([]);
  router.discardHeld(S); router.setSilent(B, true, true); type('\x1b'); one.up(); expect(computer.typed).toEqual([]);
  router.discardHeld(S); router.remove(B); const two = connect(); two.up(); router.setSilent(B, true, true); type('\x1b'); two.up(); expect(computer.typed).toEqual([]);
});

it('a stop key is held on a line that fell silent while the person looked at it', () => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true); type('\x1b'); one.up(); expect(computer.typed).toEqual([]); expect(view).toMatchObject({ key: 'Esc' });
});

it('a stop key pressed after a return while the connection changes as planned goes by itself, once', async () => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); let two: Line | undefined;
  const change = router.handover(B, () => { two = connect(); }); type('\x1b');
  for (let i = 0; i < 4; i++) { one.both(); two?.both(); await vi.advanceTimersByTimeAsync(0); }
  await change; two!.both(); expect(computer.typed).toEqual(['\x1b']); expect([view, told()]).toEqual([null, []]);
});

it('holds after a return as soon as the browser itself reports the line as silent', () => {
  const one = connect(); one.both(); router.setSilent(B, true, true); type('l'); router.setSilent(B, true); type('s'); one.both(); expect(computer.typed).toEqual(['l']); expect(view).toMatchObject({ characters: 1 });
});

it('knows after each attach whether the computer numbers input: an older one, or one without room, gets nothing before its answer', () => {
  const one = connect(); one.both(); router.remove(B); computer.numbers = false; const two = connect(); two.both(); router.setSilent(B, true, true); type('a'); two.both(); expect(computer.typed).toEqual([]);
  router.remove(B); router.discardHeld(S); computer.numbers = true; const other = {};
  for (let i = 0; i < 256; i++) computer.writers.attach(other, 'device', { sessionId: 'x', writer: `writer-number-${i}-x`, a: 1, sent: 0 });
  hide(); vi.advanceTimersByTime(0); hide = router.showTerminal(S, B, terminal); router.subscribeTerminal(S, B, { onScreen: data => { shows = data; }, onOutput() {} }); const three = connect(); three.both(); type('b'); three.both(); expect(computer.typed).toEqual(['b']);
  router.setSilent(B, true, true); type('c'); three.both(); expect(computer.typed).toEqual(['b']);
});

it('a terminal of another computer does not decide it', () => {
  router.showTerminal('other', 'b2', { ...terminal, heldInput() {} }); const one = connect(); one.both(); router.setSilent(B, true, true); type('\x03'); one.both(); expect(computer.typed).toEqual(['\x03']);
});

it('the trust of an earlier return does not last: input a lost line gives back waits before another question', async () => {
  computer.numbers = false; const one = connect(); one.both(); router.setSilent(B, true, true); type('a'); router.setSilent(B, false); one.both(); await vi.advanceTimersByTimeAsync(0); one.both();
  router.remove(B); computer = new Computer(); const two = connect(); two.both(); // updated meanwhile: now it numbers
  type('y', '\r'); router.remove(B); computer.screen = 'Delete all? '; const three = connect(); three.both(); await vi.advanceTimersByTimeAsync(0); three.both();
  expect(computer.typed).toEqual([]); expect(view).toMatchObject({ state: 'waiting', characters: 2 });
});

it('text that went by itself and came back is as old as when it was typed', () => {
  const one = connect(); one.both(); type('a'); one.both(); router.remove(B); type('l'); rest(); const two = connect(); two.up(); two.down(); router.remove(B); computer.screen = 'other '; const three = connect(); three.both();
  expect(view).toMatchObject({ state: 'waiting', characters: 1 }); type('y'); three.both(); expect(computer.typed).toEqual(['a', 'y']);
});

it('text sent with Send that comes back at once is still joined by the next key', () => {
  const one = connect(); one.both(); router.remove(B); type('l'); computer.screen = 'other '; const two = connect(); two.both(); router.sendHeld(S); router.remove(B); computer.screen = 'third '; const three = connect(); three.both();
  expect(view).toMatchObject({ state: 'waiting', characters: 1 }); type('s'); three.both(); expect(computer.typed).toEqual([]); expect(router.heldText(S)).toBe('ls');
});

it('says that input waits while it is being found out whether it arrived, and no longer after the answer', () => {
  const one = connect(); one.both(); type('l'); router.remove(B);
  const two = connect(), waits = () => two.handlers!.inputPending!();
  expect(view).toMatchObject({ state: 'unconfirmed', characters: 1 }); expect(waits()).toBe(true);
  two.both(); expect(computer.typed).toEqual(['l']); expect(waits()).toBe(false);
});

it.each(['never', 'before the change', 'after the change'])('a line that is silent for seconds: another one takes over soon, and what was typed counts once when it arrives %s', async when => {
  const old = connect(); old.both(); type('a'); old.both(); type('b', 'c');
  if (when === 'before the change') old.up(); // only the answers are missing
  let next: Line | undefined;
  const done = router.handover(B, () => { next = connect(); }, () => true, () => true);
  await vi.advanceTimersByTimeAsync(QUICK_MS); await done;
  const late = old.toComputer.splice(0);
  next!.both(); rest(); next!.both();
  if (when === 'after the change') { old.closed = false; old.toComputer.push(...late); old.up(); }
  type('d'); next!.both();
  expect(computer.typed.join('')).toBe('abcd'); expect(told()).toEqual([]);
});

it('a silent line without numbers keeps its full time: what is on its way could not go out again', async () => {
  computer.numbers = false; const old = connect(); old.both(); type('a');
  const change = vi.fn(), done = router.handover(B, change, () => true, () => true);
  await vi.advanceTimersByTimeAsync(SETTLE_MS - 1); expect(change).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); await done; expect(change).toHaveBeenCalledOnce();
});

it.each([['numbers', true], ['does not number', false]])('a new line takes over from a dead one, without a time between them: a computer that %s input', (_name, numbers) => {
  computer.numbers = numbers; const dead = connect(); dead.both(); type('a'); dead.both(); expect(computer.typed).toEqual(['a']);
  // One letter arrives and its answer does not, two get lost.
  type('b'); dead.up(); type('c', 'd'); const next = connect();
  next.both();
  // Without numbers nobody knows which of them arrived: the person is told, and nothing goes out a second time.
  expect(computer.typed.join('')).toBe(numbers ? 'abcd' : 'ab'); expect(told()).toEqual(numbers ? [] : ['lost']);
  type('e'); next.both(); expect(computer.typed.join('')).toBe(numbers ? 'abcde' : 'abe');
});

it('a line that falls silent while the change already waits for it: the change follows soon, not after the full time', async () => {
  const old = connect(); old.both(); type('a'); let silent = false;
  const change = vi.fn(), done = router.handover(B, change, () => true, () => silent);
  await vi.advanceTimersByTimeAsync(4_000); expect(change).not.toHaveBeenCalled();
  silent = true; await vi.advanceTimersByTimeAsync(QUICK_MS + 250); await done; expect(change).toHaveBeenCalledOnce();
});

it('names no number of lines while sent input is counted with it', () => {
  const one = connect(); one.both(); type('a', '\r', 'b', '\r'); one.up(1); router.remove(B); type('c', '\r', 'd');
  expect(view).toMatchObject({ state: 'unconfirmed' }); expect(view!.lines).toBeUndefined();
});

const lost = () => { const all = router.lostInput(S); return all && [all.unsent, all.maybe, !!all.more]; };

it('counts what the computer refused when no terminal is there to offer it', async () => {
  const one = connect(); one.both(); hide(); await vi.advanceTimersByTimeAsync(1); computer.accepts = false; type('ab', 'c'); one.both(); await vi.advanceTimersByTimeAsync(REFUSED_MS); one.both(); expect(lost()).toEqual([3, 0, false]); expect(told()).toContain('unsent');
});

it('counts the rest of too much, and what was typed during a planned change and no longer fits', async () => {
  const one = connect(); one.both(); type('a'); one.up(); const change = router.handover(B, () => { connect(); }); one.up(); computer.accepts = false; type('b', 'x'.repeat(MAX_KEPT_CHARS), 'y'); one.down(); await vi.advanceTimersByTimeAsync(0);
  type('c'.repeat(1_000_000)); one.up(); one.down(1); one.both(); await vi.advanceTimersByTimeAsync(5000); await change;
  const all = router.lostInput(S)!; expect(all.unsent + all.maybe + [...router.heldText(S)].length + ((view as { later?: number } | null)?.later ?? 0)).toBe(1 + MAX_KEPT_CHARS + 1 + 1_000_000);
});

it('counts what was typed during a planned change that came to nothing, once, also when the person leaves the terminal', async () => {
  const one = connect(); one.both(); type('a'); one.up(); const change = router.handover(B, () => { router.remove(B); }); one.up(); type('b'); one.down(); await vi.advanceTimersByTimeAsync(0);
  type('cd'); expect(one.toComputer.some(message => message.kind === 'input' && message.data === 'cd')).toBe(false); hide(); await vi.advanceTimersByTimeAsync(1);
  type('e'); one.both(); await vi.advanceTimersByTimeAsync(5000); await change; expect(computer.typed).toEqual(['a', 'b']); expect(lost()).toEqual([3, 0, false]);
});

it('counts the rest of a paste that was too much, while its beginning is offered', () => {
  const one = connect(); one.both(); computer.accepts = false; type('b', 'x'.repeat(MAX_KEPT_CHARS), 'y'); one.both(); expect(router.heldText(S)).toBe('b'); expect(lost()).toEqual([MAX_KEPT_CHARS + 1, 0, false]);
});

it('says that there was more when the connection itself reports a loss', () => {
  const one = connect(); one.both(); one.handlers!.onInputEvent!('unsent'); expect(lost()).toBeNull(); expect(router.getInputNotice(S)).toBe('unsent');
  type('x'); router.remove(B); router.forgetHeld(B); expect(lost()).toEqual([0, 1, true]);
});
