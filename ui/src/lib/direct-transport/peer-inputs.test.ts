import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { DirectMessage, TerminalInputEvent } from './contract';
import { InputWriter } from './input-writer';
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
  can(true); const first = terminal(); written(attach('a', first)); for (let i = 0; i < 57; i++) inputs.input('a', 'x'); output('a', 56);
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
