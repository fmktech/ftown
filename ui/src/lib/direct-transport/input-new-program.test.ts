import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InputWriters } from '../../../../bridge/src/direct-transport/input-writers';
import type { DirectMessage } from './contract';
import { InputWriter, REFUSED_MS } from './input-writer';
import { PeerInputs } from './peer-inputs';

/** The page and the computer together, each way with a delay, while a session's program is started again under the same id. */
const S = 'session';
let start: number, got: string[], back: { text: string; refused: boolean }[], lost: number, trip: number, computer: InputWriters, page: PeerInputs, writer: InputWriter, line: object;
beforeEach(() => {
  vi.useFakeTimers(); start = 1; got = []; back = []; lost = 0; trip = 1; line = {};
  computer = new InputWriters({ write: (_id, data) => { got.push(`${start}:${data}`); return true; }, startOf: () => start });
  writer = new InputWriter({ screen: () => 'screen', place: () => 0, notWritten: ({ parts, refused }) => { back.push({ text: parts.join(''), refused }); }, lost: () => { lost++; }, changed() {} });
  page = new PeerInputs(answer => { setTimeout(() => setTimeout(answer, trip), trip); }, up);
  page.message({ kind: 'capabilities', commands: false, numberedInput: true, outputConfirms: true });
  attach(); page.input(S, 'old\r', true);
});
afterEach(() => { writer.dispose(); vi.useRealTimers(); });
const attach = () => page.attach(S, { onScreen() {}, onOutput() {}, writer });
/** To the computer. */
function up(message: DirectMessage): void {
  setTimeout(() => {
    if (message.kind === 'attach') { const answer = computer.attach(line, 'device', message); if (answer) down(answer); }
    if (message.kind === 'input') refuse(computer.input(line, 'device', message));
  }, trip);
}
/** To the page. */
const down = (message: DirectMessage) => { setTimeout(() => page.message(message), trip); };
/** With the question behind it, which the page answers when it has read both. */
function refuse(refused: ReturnType<InputWriters['input']>): void {
  if (!refused) return;
  down(refused); setTimeout(() => setTimeout(() => computer.refusalRead(line, refused), trip), trip);
}
/** The new program prints something: the computer tells the page first. */
const prints = () => refuse(computer.startedAnew(line, S));
const settled = () => vi.advanceTimersByTimeAsync(REFUSED_MS + 6 * trip + 10);

it('text typed after the page was told of the new program is not lost and counts for the new one', async () => {
  await vi.advanceTimersByTimeAsync(5); start = 2; prints(); await vi.advanceTimersByTimeAsync(5); page.input(S, 'new', true); page.input(S, '\r', true);
  await settled(); expect({ back, lost }).toEqual({ back: [{ text: 'new\r', refused: false }], lost: 0 });
  page.input(S, 'later', true); await settled(); expect(got).toEqual(['1:old\r', '2:later']);
});

it('text that was on its way when the new program started never reaches it, and waits for the person', async () => {
  await vi.advanceTimersByTimeAsync(5); page.input(S, 'rm x\r', true); start = 2; prints(); await settled();
  expect(back).toEqual([{ text: 'rm x\r', refused: true }]); expect({ got, lost }).toEqual({ got: ['1:old\r'], lost: 0 });
});

it('text typed in the second after a refusal is not lost either', async () => {
  await vi.advanceTimersByTimeAsync(5); start = 2; page.input(S, 'a', true); await vi.advanceTimersByTimeAsync(5); page.input(S, 'b', true);
  await settled(); expect(back.map(({ text }) => text).join('')).toBe('ab'); expect({ got, lost }).toEqual({ got: ['1:old\r'], lost: 0 });
});

// A page that comes back to the front attaches again over the same connection and goes on sending.
it.each([50, 3000])('text sent behind an attach that crosses the news never reaches the new program, %i ms away', async ms => {
  await vi.advanceTimersByTimeAsync(5); trip = ms; start = 2; prints(); attach(); page.input(S, 'rm x\r', true);
  await settled(); await settled(); expect(got).toEqual(['1:old\r']); expect(lost + back.length).toBe(1); // the person hears of it
});
