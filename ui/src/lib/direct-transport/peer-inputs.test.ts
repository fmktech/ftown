// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { DirectMessage, TerminalInputEvent } from './contract';
import { InputWriter, MAX_KEPT_CHARS } from './input-writer';
import { PeerInputs } from './peer-inputs';

let sent: DirectMessage[], pings: number, alive: number, events: string[], inputs: PeerInputs;
beforeEach(() => {
  vi.useFakeTimers(); sent = []; pings = alive = 0; events = [];
  inputs = new PeerInputs(() => { pings++; }, message => { sent.push(message); }, () => { alive++; });
});
afterEach(() => { vi.useRealTimers(); });
const terminal = () => new InputWriter({ screen: () => null, place: () => 0, notWritten() {}, lost() {}, changed() {} });
const attach = (sessionId: string, writer?: InputWriter) => { inputs.attach(sessionId, { onScreen() {}, onOutput() {}, onInputEvent: (event: TerminalInputEvent) => { events.push(`${sessionId} ${event}`); }, writer }); return sent.at(-1) as Extract<DirectMessage, { kind: 'attach' }>; };
const written = (to: Extract<DirectMessage, { kind: 'attach' }>, n = 0) => { inputs.message({ kind: 'written', sessionId: to.sessionId, writer: to.writer!, a: to.a!, n }); };
const output = (sessionId: string, n?: number) => { inputs.message({ kind: 'output', sessionId, data: '', seq: 1, ...(n !== undefined && { n }) }); };
const can = (outputConfirms?: boolean) => { inputs.message({ kind: 'capabilities', commands: true, numberedInput: true, ...(outputConfirms && { outputConfirms }) }); };

it('output confirms what was typed up to its number, and says that the computer lives', () => {
  can(true); written(attach('a', terminal()));
  inputs.input('a', 'x'); inputs.input('a', 'y'); output('a', 1); expect(events).toEqual([]); expect(alive).toBe(1);
  output('a', 2); expect(events).toEqual(['a confirmed']); inputs.end(); expect(events).toEqual(['a confirmed']);
});

it('output from before the letter, without a number, or of another session confirms nothing', () => {
  can(true); written(attach('a', terminal())); written(attach('b', terminal()));
  inputs.input('a', 'x'); output('a', 0); output('a'); output('b', 1); output('c', 1);
  expect(events).toEqual([]); expect(alive).toBe(0);
});

it('output of the writer that was here before confirms nothing for the new one', () => {
  can(true); const first = terminal(); written(attach('a', first)); for (let i = 0; i < 57; i++) inputs.input('a', '\r'); output('a', 56);
  inputs.detach('a'); const second = attach('a', terminal()); inputs.input('a', 'y'); events = []; alive = 0;
  output('a', 57); expect(events).toEqual([]); expect(alive).toBe(0);
  written(second); output('a', 1); expect(events).toEqual(['a confirmed']);
});

it('after a refusal, output confirms nothing until the next attach is answered', () => {
  can(true); const first = attach('a', terminal()); written(first); inputs.input('a', 'x'); inputs.input('a', 'y'); written(first, 1);
  vi.advanceTimersByTime(1000); const again = sent.at(-1) as Extract<DirectMessage, { kind: 'attach' }>; expect(again).toMatchObject({ kind: 'attach', a: 2 });
  output('a', 1); expect(alive).toBe(0); written(again, 1); inputs.input('a', 'z'); output('a', 2); expect(alive).toBe(1);
});

it('a writer that begins anew takes no number from before', () => {
  can(true); const writer = terminal(), first = attach('a', writer); written(first); inputs.input('a', 'x'); output('a', 1); const again = attach('a', writer);
  inputs.message({ kind: 'written', sessionId: 'a', writer: again.writer!, a: again.a!, n: 0, unknown: true });
  const anew = sent.at(-1) as Extract<DirectMessage, { kind: 'attach' }>; expect(anew.writer).not.toBe(first.writer); inputs.input('a', 'y'); alive = 0;
  output('a', 1); expect(alive).toBe(0); written(anew); output('a', 1); expect(alive).toBe(1);
});

it('asks at once when the person leaves the terminal or another writer comes', () => {
  for (const leave of [() => inputs.detach('a'), () => { attach('a', terminal()); }]) {
    pings = 0; inputs = new PeerInputs(reply => { pings++; if (pings === 1) reply(); }, message => { sent.push(message); });
    can(true); written(attach('a', terminal())); inputs.input('a', 'x'); vi.advanceTimersByTime(1000); inputs.input('a', 'y');
    expect(pings).toBe(1); leave(); expect(pings).toBe(2);
  }
});

it('a computer that only numbers input, and a terminal without a writer, get the ping behind each letter as before', () => {
  for (const [says, writer] of [[false, true], [true, false]]) {
    pings = 0; inputs = new PeerInputs(reply => { pings++; reply(); }, message => { sent.push(message); });
    can(says); const to = attach('a', writer ? terminal() : undefined); if (writer) written(to);
    for (let i = 1; i <= 3; i++) { inputs.input('a', 'x'); expect(pings).toBe(i); vi.advanceTimersByTime(1000); }
  }
});

it('after the first letter was refused, later letters wait for the next answer and keep their order', () => {
  const back: string[] = [], writer = new InputWriter({ screen: () => null, place: () => 0, notWritten: rest => { back.push(...rest.parts); }, lost() {}, changed() {} });
  can(); const first = attach('a', writer); written(first); inputs.input('a', '1'); written(first); // refused: nothing is written
  inputs.input('a', '2'); vi.advanceTimersByTime(1000);
  const again = sent.at(-1) as Extract<DirectMessage, { kind: 'attach' }>; expect(again).toMatchObject({ kind: 'attach', a: 2, sent: 0 });
  inputs.input('a', '3'); written(again);
  expect(sent.flatMap(message => message.kind === 'input' ? [message.data] : [])).toEqual(['1']); expect(back).toEqual(['1', '2', '3']);
  inputs.input('a', '4'); expect(sent.at(-1)).toMatchObject({ kind: 'input', data: '4', n: 1 });
});

// Letters go together while the last answer took longer than a second.
type Input = Extract<DirectMessage, { kind: 'input' }>;
const typed = () => sent.filter((message): message is Input => message.kind === 'input').map(({ data, n }) => [data, n]);
interface Back { parts: string[]; screen: string | null; at: number; span: { from: number; to: number } }
function slowLine(took = 2_000, numbers = true) {
  let screen = 'first', place = 1; const back: Back[] = [], lost: string[] = [];
  const writer = new InputWriter({ screen: () => screen, place: () => place, notWritten: rest => { back.push(rest); }, lost: () => { lost.push('lost'); }, changed() {} });
  const replies: Array<() => void> = []; inputs = new PeerInputs(reply => { pings++; replies.push(reply); }, message => { sent.push(message); });
  if (numbers) can(true); else inputs.message({ kind: 'capabilities', commands: true }); const to = attach('a', writer); if (to.writer && numbers) written(to);
  inputs.input('a', '0'); vi.advanceTimersByTime(took); output('a', 1); while (replies.length) replies.shift()!(); sent = []; events = [];
  return { writer, to, back, lost, replies, now(next: string, at: number) { screen = next; place = at; } };
}
const type = (text: string) => { for (const letter of text) inputs.input('a', letter); };

it('letters go together for a tenth of the time an answer takes, at most half a second', () => {
  for (const [took, wait] of [[1_100, 110], [2_000, 200], [4_900, 490], [9_000, 500]]) {
    slowLine(took); type('ab'); vi.advanceTimersByTime(wait - 1); type('c'); expect(typed()).toEqual([]);
    vi.advanceTimersByTime(1); expect(typed()).toEqual([['abc', 2]]);
    type('d'); vi.advanceTimersByTime(wait); expect(typed()).toEqual([['abc', 2], ['d', 3]]);
  }
});

it('on a line that answers within a second every letter goes at once', () => { slowLine(1_000); type('ab'); expect(typed()).toEqual([['a', 2], ['b', 3]]); });

it('a computer that does not number input gets every letter at once', () => {
  const { replies } = slowLine(3_000, false); while (replies.length) replies.shift()!();
  type('ab'); expect(typed().map(([data]) => data)).toEqual(['a', 'b']);
});

it('all but letters goes alone, at once, behind the letters before it', () => {
  for (const key of ['\r', '\t', '\x7f', '\x1b[A', '\x1b', '\x03', '\x1b[200~pasted\x1b[201~', 'two\nlines', '\x1b[I']) {
    slowLine(); type('ab'); inputs.input('a', key); type('c');
    expect(typed()).toEqual([['ab', 2], [key, 3]]); vi.advanceTimersByTime(200); expect(typed().at(-1)).toEqual(['c', 4]);
  }
});

it('a word that comes in one piece goes at once and takes the waiting letters with it, in order', () => {
  for (const word of ['hello', 'hi', 'olá ', '👍🏽', 'two words, spoken']) {
    slowLine(); inputs.input('a', word); expect(typed()).toEqual([[word, 2]]);
    type('ab'); expect(typed()).toHaveLength(1); inputs.input('a', word); expect(typed()).toEqual([[word, 2], ['ab' + word, 3]]);
    type(' '); vi.advanceTimersByTime(199); expect(typed()).toHaveLength(2); vi.advanceTimersByTime(1); expect(typed().at(-1)).toEqual([' ', 4]); inputs.end();
  }
});

it('one character of two halves is a letter, and waits', () => { slowLine(); inputs.input('a', '👍'); inputs.input('a', 'é'); expect(typed()).toEqual([]); vi.advanceTimersByTime(200); expect(typed()).toEqual([['👍é', 2]]); });

it('text too long to take the letters with it goes alone, at once, behind them', () => {
  slowLine(); type('ab'); inputs.input('a', 'x'.repeat(99)); expect(typed()).toEqual([['ab', 2], ['x'.repeat(99), 3]]);
  type('c'); inputs.input('a', 'y'.repeat(5_000)); expect(typed().slice(2)).toEqual([['c', 4], ['y'.repeat(5_000), 5]]);
});

it('no more than 100 letters go together', () => { slowLine(); type('x'.repeat(250)); vi.advanceTimersByTime(200); expect(typed().map(([data]) => (data as string).length)).toEqual([100, 100, 50]); });

it('whoever asks whether all has arrived sends the letters first', async () => {
  const { replies } = slowLine(); type('ab'); let settled: boolean | undefined; void inputs.settled().then(done => { settled = done; });
  expect(typed()).toEqual([['ab', 2]]); await vi.advanceTimersByTimeAsync(0); expect(settled).toBeUndefined();
  replies.shift()!(); await vi.advanceTimersByTimeAsync(0); expect(settled).toBe(true);
});

it('the letters go before the terminal is left, attached again, or its writer ends', () => {
  for (const leave of [() => { inputs.detach('a'); }, (writer: InputWriter) => { attach('a', writer); }, () => { attach('a', terminal()); }, (writer: InputWriter) => { writer.dispose(); },
    (writer: InputWriter) => { new PeerInputs(() => {}, () => {}).attach('a', { onScreen() {}, onOutput() {}, writer }); }]) {
    const { writer } = slowLine(); type('ab'); leave(writer);
    expect(sent[0]).toMatchObject({ kind: 'input', data: 'ab', n: 2 }); vi.advanceTimersByTime(1_000); expect(typed()).toHaveLength(1);
  }
});

it('letters that had not gone when the connection ended are given back with the time, screen and place of the first', () => {
  const { writer, back, now } = slowLine(), at = Date.now(); now('seen first', 7); type('a'); vi.advanceTimersByTime(150); now('another', 9); type('b');
  inputs.end(); vi.advanceTimersByTime(1_000); expect(typed()).toEqual([]); expect(writer.unconfirmed).toBe(2);
  inputs = new PeerInputs(() => {}, message => { sent.push(message); }); can(true); written(attach('a', writer), 1);
  expect(back).toEqual([expect.objectContaining({ parts: ['ab'], screen: 'seen first', at, span: { from: 7, to: 7 } })]);
});

it('nothing confirms letters that have not gone', () => { slowLine(); type('ab'); output('a', 99); expect(events).toEqual([]); vi.advanceTimersByTime(200); expect(typed()).toEqual([['ab', 2]]); expect(events).toEqual([]); output('a', 2); expect(events).toEqual(['a confirmed']); });

it('letters that went together count in full against what is kept', () => {
  const { writer, back } = slowLine(); type('x'.repeat(100)); inputs.input('a', 'y'.repeat(MAX_KEPT_CHARS - 50)); inputs.end();
  inputs = new PeerInputs(() => {}, message => { sent.push(message); }); can(true); written(attach('a', writer), 1);
  expect(back.map(rest => rest.parts.map(part => part.length))).toEqual([[100]]);
});

it('the letters go before the page is put away', () => {
  for (const away of [() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); }, () => { window.dispatchEvent(new Event('pagehide')); }]) {
    slowLine(); type('ab'); document.dispatchEvent(new Event('visibilitychange')); expect(typed()).toEqual([]);
    away(); expect(typed()).toEqual([['ab', 2]]); Reflect.deleteProperty(document, 'visibilityState');
    type('c'); vi.advanceTimersByTime(200); away(); expect(typed()).toHaveLength(2); Reflect.deleteProperty(document, 'visibilityState'); inputs.end();
  }
});

it('leaves no listener behind', () => {
  const count = () => [document, window].flatMap(target => vi.mocked(target.addEventListener).mock.calls.length - vi.mocked(target.removeEventListener).mock.calls.length);
  for (const target of [document, window]) { vi.spyOn(target, 'addEventListener'); vi.spyOn(target, 'removeEventListener'); }
  try {
    slowLine(); type('ab'); expect(count()).toEqual([1, 1]); vi.advanceTimersByTime(200); expect(count()).toEqual([0, 0]);
    type('c'); expect(count()).toEqual([1, 1]); inputs.end(); expect(count()).toEqual([0, 0]);
  } finally { vi.restoreAllMocks(); }
});

it('letters dropped by a lock never go', () => { const { writer } = slowLine(); type('ab'); expect(writer.drop()).toBe(true); type('c'); vi.advanceTimersByTime(1_000); expect(typed()).toEqual([['c', 2]]); });

it('letters behind a refused input are given back with it, in order and once', () => {
  const { to, back } = slowLine(); inputs.input('a', '\r'); type('ab'); written(to, 1); vi.advanceTimersByTime(900);
  expect(typed()).toEqual([['\r', 2]]); expect(back.map(rest => rest.parts)).toEqual([['\r', 'ab']]);
});

it('letters are confirmed only by an answer from after they went', () => {
  const { replies } = slowLine(); inputs.input('a', '\r'); vi.advanceTimersByTime(600); type('ab'); expect(replies).toHaveLength(1); replies.shift()!();
  inputs.input('b', 'x'); vi.advanceTimersByTime(600); output('a', 2); expect(typed()).toContainEqual(['ab', 3]);
  inputs.detach('a'); expect(events.filter(event => event === 'a confirmed')).toHaveLength(1); output('a', 3); expect(events.filter(event => event === 'a confirmed')).toHaveLength(2);
});

it('much text at once goes together as soon as many letters have no answer, also on a new connection', () => {
  can(true); written(attach('a', terminal())); const text = Array.from({ length: 300 }, (_, i) => String.fromCharCode(97 + i % 26)).join('');
  type(text); inputs.input('a', '\r'); const parts = typed().map(([data]) => data as string);
  expect(parts.join('')).toBe(`${text}\r`); expect(parts.map(part => part.length)).toEqual([...Array<number>(16).fill(1), 100, 100, 84, 1]);
  expect(typed().map(([, n]) => n)).toEqual(parts.map((_, i) => i + 1));
});
