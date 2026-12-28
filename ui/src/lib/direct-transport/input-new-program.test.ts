import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InputWriters } from '../../../../bridge/src/direct-transport/input-writers';
import type { DirectMessage } from './contract';
import { InputWriter, REFUSED_MS } from './input-writer';
import { PeerInputs } from './peer-inputs';

/** The page and the computer together, while a session's program is started again under the same id. */
const S = 'session';
let start: number, got: string[], back: { text: string; refused: boolean }[], lost: number, held: DirectMessage[] | null, computer: InputWriters, page: PeerInputs, writer: InputWriter, line: object;
beforeEach(() => {
  vi.useFakeTimers(); start = 1; got = []; back = []; lost = 0; held = null; line = {};
  computer = new InputWriters({ write: (_id, data) => { got.push(`${start}:${data}`); return true; }, startOf: () => start });
  writer = new InputWriter({ screen: () => 'screen', place: () => 0, notWritten: ({ parts, refused }) => { back.push({ text: parts.join(''), refused }); }, lost: () => { lost++; }, changed() {} });
  page = new PeerInputs(answer => { setTimeout(answer, 1); }, message => { if (held) held.push(message); else arrives(message); });
  page.message({ kind: 'capabilities', commands: false, numberedInput: true, outputConfirms: true });
  page.attach(S, { onScreen() {}, onOutput() {}, writer });
  page.input(S, 'old\r', true);
});
afterEach(() => { writer.dispose(); vi.useRealTimers(); });
function arrives(message: DirectMessage): void {
  const answer = message.kind === 'attach' ? computer.attach(line, 'device', message) : message.kind === 'input' ? computer.input(line, 'device', message) : undefined;
  if (answer) queueMicrotask(() => page.message(answer));
}
/** The new program prints something: the computer tells the page first. */
const prints = () => { const told = computer.startedAnew(line, S); if (told) page.message(told); };

it('text typed after the page was told of the new program is not lost and counts for the new one', async () => {
  await vi.advanceTimersByTimeAsync(5); start = 2; prints(); page.input(S, 'new', true); page.input(S, '\r', true);
  await vi.advanceTimersByTimeAsync(REFUSED_MS + 10); expect({ back, lost }).toEqual({ back: [{ text: 'new\r', refused: false }], lost: 0 });
  page.input(S, 'later', true); await vi.advanceTimersByTimeAsync(5); expect(got).toEqual(['1:old\r', '2:later']);
});

it('text that was on its way when the new program started never reaches it, and waits for the person', async () => {
  await vi.advanceTimersByTimeAsync(5); held = []; page.input(S, 'rm x\r', true); start = 2; prints();
  const late = held; held = null; late.forEach(arrives); await vi.advanceTimersByTimeAsync(REFUSED_MS + 10);
  expect(back).toEqual([{ text: 'rm x\r', refused: true }]); expect({ got, lost }).toEqual({ got: ['1:old\r'], lost: 0 });
});

it('text typed in the second after a refusal is not lost either', async () => {
  await vi.advanceTimersByTimeAsync(5); start = 2; page.input(S, 'a', true); await vi.advanceTimersByTimeAsync(5); page.input(S, 'b', true);
  await vi.advanceTimersByTimeAsync(REFUSED_MS + 10); expect(back.map(({ text }) => text).join('')).toBe('ab'); expect({ got, lost }).toEqual({ got: ['1:old\r'], lost: 0 });
});
