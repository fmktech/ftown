import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LargeAnswers, START_CHARS, UNANSWERED_MS, WAY_KEPT_MS } from './large-answers.js';

/** A line that carries `rate` characters a second, on a clock of its own. The page answers when it has read everything before the question. */
function lineOf(rate: number, wayMs: number, { answers = true } = {}) {
  let now = 0, busy = 0, most = 0, waiting = 0;
  const events: { at: number; run: () => void }[] = [];
  const at = (time: number, run: () => void) => { const event = { at: time, run }; events.push(event); return () => { const i = events.indexOf(event); if (i >= 0) events.splice(i, 1); }; };
  const arrived: { message: string; at: number }[] = [];
  const put = (length: number, read: () => void) => { busy = Math.max(now, busy) + length / rate * 1000; at(busy + wayMs / 2, read); };
  const write = (message: string) => {
    waiting += message.length; most = Math.max(most, waiting);
    put(message.length, () => { waiting -= message.length; arrived.push({ message, at: now }); });
  };
  let open = 0;
  const line = { write, now: () => now, later: (ms: number, run: () => void) => at(now + ms, run),
    ask: (answered: () => void) => { open++; put(60, () => { if (answers) at(now + wayMs / 2, answered); }); return () => { open--; }; } };
  /** Runs until nothing is left, or up to a time. */
  const run = (until = Infinity) => {
    for (;;) {
      events.sort((a, b) => a.at - b.at);
      if (!events.length || events[0].at > until) { if (until !== Infinity) now = Math.max(now, until); return; }
      const event = events.shift()!; now = event.at; event.run();
    }
  };
  return { line, sender: new LargeAnswers(line), write, run, arrived, at, get now() { return now; }, get most() { return most; }, /** Questions that are not forgotten. */ get open() { return open; } };
}
const nothing = () => {};
const answer = (name: string, chars = 175_000) => Array.from({ length: Math.ceil(chars / 8_000) }, (_, i) => `${name}.${i}:`.padEnd(8_000, 'x'));
const type = (line: ReturnType<typeof lineOf>, time: number) => line.at(time, () => line.write(`letter ${time}`));
const waits = (arrived: { message: string; at: number }[]) => arrived.filter(({ message }) => message.startsWith('letter')).map(({ message, at }) => at - Number(message.slice(7)));

test('beside a large answer a letter waits for little more than half a second on a slow line, not for the whole answer', () => {
  const line = lineOf(50_000, 50), large = answer('large', 600_000);
  line.sender.send(large, nothing);
  for (let i = 1; i <= 20; i++) type(line, i * 500);
  line.run();
  const waited = waits(line.arrived);
  // The first part finds out how slow the line is.
  assert.ok(Math.max(...waited.slice(3)) <= 800, `waited ${waited.map(Math.round).join(' ')}`);
  assert.ok(Math.max(...waited) <= 1500, `waited ${waited.map(Math.round).join(' ')}`);
  assert.deepEqual(line.arrived.map(({ message }) => message).filter(message => !message.startsWith('letter')), large);
});

test('large and small answers arrive whole and in the order in which they were sent; each is told when its last part goes out', () => {
  const line = lineOf(50_000, 50), sent = [answer('first'), ['small 1'], answer('second', 635_000), ['small 2']], told: string[] = [];
  const write = line.line.write; let written = 0;
  line.line.write = message => { written++; write(message); };
  let before = 0;
  sent.forEach((parts, i) => { const last = before += parts.length; line.sender.send(parts, () => told.push(`${i} after ${last - 1 - written}`)); });
  line.run();
  assert.deepEqual(line.arrived.map(({ message }) => message), sent.flat());
  assert.deepEqual(told, ['0 after 0', '1 after 0', '2 after 0', '3 after 0']);
});

test('a small answer goes at once when nothing waits, without a question', () => {
  const line = lineOf(50_000, 50); let asked = 0;
  line.line.ask = () => { asked++; return () => {}; };
  line.sender.send(['small'], nothing); line.run();
  assert.equal(line.arrived.length, 1); assert.equal(asked, 0);
});

for (const [name, rate, way] of [['near', 5_000_000, 5], ['far', 5_000_000, 300], ['slow', 50_000, 50], ['slow and far', 50_000, 800]] as const) {
  test(`ten large answers one after another take little longer than at once: a line that is ${name}`, () => {
    const line = lineOf(rate, way), chars = 10 * answer('').length * 8_000;
    for (let i = 0; i < 10; i++) line.sender.send(answer(String(i)), nothing);
    line.run();
    const atOnce = chars / rate * 1000 + way / 2, took = line.arrived.at(-1)!.at;
    // What it costs to find out how much the line takes, once, and a tenth for the questions.
    assert.ok(took <= atOnce * 1.1 + 8 * way + 100, `took ${Math.round(took)} ms, at once ${Math.round(atOnce)} ms`);
  });
}

test('on a very slow line a part goes out even when it is larger than what may be on the way', () => {
  const line = lineOf(1_000, 50), large = Array.from({ length: 12 }, () => 'x'.repeat(12_000)); // The least that may be on the way is less.
  line.sender.send(large, nothing);
  line.run();
  assert.equal(line.arrived.length, large.length);
});

test('a first question that waited behind something else is put right by the next ones of the same answer', () => {
  const line = lineOf(200_000, 50);
  line.write('f'.repeat(200_000)); line.sender.send(answer('large', 3_000_000), nothing);
  for (let ms = 3_000; ms < 13_000; ms += 400) type(line, ms);
  line.run();
  const waited = waits(line.arrived);
  assert.ok(Math.max(...waited) <= 2_000, `waited ${waited.map(Math.round).join(' ')}`);
});

test('a page that reads slowly never has more on its way than it reads in about a second', () => {
  const line = lineOf(50_000, 50);
  for (let i = 0; i < 10; i++) line.sender.send(answer(String(i)), nothing);
  line.run();
  assert.ok(line.most <= START_CHARS + 8_000, `${line.most} on the way`);
});

test('a program that prints without end does not stop a large answer', () => {
  const line = lineOf(50_000, 50); let done = 0;
  // Output takes four fifths of the line.
  for (let ms = 0; ms < 120_000; ms += 100) line.at(ms, () => line.write('o'.repeat(4_000)));
  line.sender.send(answer('large'), () => { done = line.now; });
  line.run();
  assert.ok(done > 0 && done <= 60_000, `the last part left after ${Math.round(done)} ms`); // 17.5 s if it had the last fifth for itself
});

test('a question that once waited behind something else does not make the page look far away', () => {
  const line = lineOf(50_000, 50), waited: number[] = [];
  // One piece after the other, as a preview is loaded; before the third one 60,000 characters that the sender knows nothing of.
  for (let piece = 0; piece < 8; piece++) {
    if (piece === 2) line.write('f'.repeat(60_000));
    const from = line.now, before = line.arrived.length;
    line.sender.send(answer(String(piece)), nothing);
    for (let ms = 1_600; ms < 3_600; ms += 400) type(line, from + ms);
    line.run();
    waited.push(...waits(line.arrived.slice(before)));
  }
  assert.equal(waited.length, 40);
  // The first piece finds out how slow the line is. The disturbed one counts too: nothing of the 60,000 is left when its letters come.
  assert.ok(Math.max(...waited.slice(5)) <= 900, `waited ${waited.map(Math.round).join(' ')}`);
});

test('a way that has become longer is not taken for a slower line', () => {
  const near = lineOf(100_000, 5), far = lineOf(100_000, 900);
  let now: ReturnType<typeof lineOf> = near;
  const sender = new LargeAnswers({ write: message => now.line.write(message), ask: answered => now.line.ask(answered), now: () => now.now, later: (ms, run) => now.line.later(ms, run) });
  sender.send(answer('near', 100_000), nothing); near.run(); // thirteen parts: it ends between two questions
  // The same sender, now with a page 900 ms away, on a line as fast as before.
  now = far;
  for (let i = 0; i < 10; i++) sender.send(answer(String(i)), nothing);
  far.run();
  // 17.6 s at once. For WAY_KEPT_MS the way of before still counts, and the answers go slowly: the price for not believing a single long one.
  assert.equal(far.arrived.length, 220);
  assert.ok(far.arrived.at(-1)!.at <= WAY_KEPT_MS + 20_000, `took ${Math.round(far.arrived.at(-1)!.at)} ms`);
});

test('a page that does not answer still gets everything, part by part', () => {
  const line = lineOf(5_000_000, 5, { answers: false }), large = answer('large');
  line.sender.send(large, nothing);
  line.run(UNANSWERED_MS - 1); const first = line.arrived.length;
  assert.ok(first > 0 && first < large.length);
  line.run();
  assert.deepEqual(line.arrived.map(({ message }) => message), large);
  assert.equal(line.open, 0, 'no question is kept for ever');
});

test('what is dropped is not written and not told, and the next answer goes on', () => {
  const line = lineOf(50_000, 50), told: string[] = [];
  line.sender.send(answer('cut'), () => told.push('cut')); line.sender.send(['behind'], () => told.push('behind'));
  line.run(200); line.sender.drop();
  const next = answer('next'); line.sender.send(next, () => told.push('next')); line.run();
  assert.deepEqual(told, ['next']); assert.equal(line.open, 0);
  const messages = line.arrived.map(({ message }) => message);
  assert.deepEqual(messages.slice(-next.length), next); assert.ok(messages.length < 2 * next.length);
});

test('after a drop the next large answer waits for no answer to a question from before', () => {
  const line = lineOf(5_000_000, 5, { answers: false }), next = answer('next', 40_000);
  line.sender.send(answer('cut'), nothing); line.run(200); line.sender.drop();
  let done = Infinity; line.sender.send(next, () => { done = line.now; }); line.run();
  assert.equal(done, 200);
});

test('no timer is left when the connection ends while a part is written', () => {
  const line = lineOf(50_000, 50); let timers = 0, written = 0;
  line.line.later = () => { timers++; return () => { timers--; }; };
  line.line.write = () => { if (++written === 2) line.sender.close(); };
  line.sender.send(answer('large'), nothing);
  assert.equal(written, 2); assert.equal(timers, 0);
});

test('no timer is left when the connection ends, and nothing is written after it', () => {
  const line = lineOf(50_000, 50, { answers: false }); let timers = 0;
  line.line.later = () => { timers++; return () => { timers--; }; };
  line.sender.send(answer('large'), nothing); assert.ok(timers > 0);
  line.sender.close(); assert.equal(timers, 0); assert.equal(line.open, 0);
  line.run(); const before = line.arrived.length;
  line.sender.send(['late'], nothing); line.run();
  assert.equal(line.arrived.length, before);
});
