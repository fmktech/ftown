import { it } from 'node:test';
import assert from 'node:assert/strict';
import { APART_MS, AT_ONCE, JoinedOutput, MESSAGE_CHARS } from './joined-output.js';

/** All time is the test's own. */
function world() {
  let now = 0, timers: { at: number; run: () => void }[] = [];
  const sent: { at: number; id: string; data: string }[] = [];
  const output: JoinedOutput = new JoinedOutput((id, data) => { sent.push({ at: now, id, data }); output.sent(); }, { now: () => now,
    later: (ms, run) => { const timer = { at: now + ms, run }; timers.push(timer); return () => { timers = timers.filter(other => other !== timer); }; } });
  const until = (ms: number) => {
    for (;;) { const next = timers.sort((a, b) => a.at - b.at)[0]; if (!next || next.at > ms) break; timers.shift(); now = next.at; next.run(); }
    now = Math.max(now, ms);
  };
  const text = (id: string) => sent.filter(m => m.id === id).map(m => m.data).join('');
  return { output, sent, until, text, waits: () => timers.length };
}
/** Two minutes of a terminal that prints a piece every 16 ms. */
const every16 = (run: (i: number) => void, w: ReturnType<typeof world>, ms = 120_000) => { for (let i = 0; i * 16 < ms; i++) { w.until(i * 16); run(i); } w.until(ms + 1000); };

it('programs that print without a pause take less than 4,000 messages in two minutes, all terminals together, in order and complete', () => {
  for (const terminals of [1, 2, 5]) for (const size of [20, 5000, 16_000 / terminals]) {
    const w = world(), expected = new Map<string, string[]>(), about = `${terminals} terminals, ${size}`;
    const born = new Map<string, number>(); let oldest = 0;
    every16(i => { for (let id = 0; id < terminals; id++) {
      const piece = `${i};`.padEnd(size, 'x'); (expected.get(`t${id}`) ?? expected.set(`t${id}`, []).get(`t${id}`)!).push(piece); born.set(`t${id}:${i}`, i * 16); w.output.push(`t${id}`, piece);
    } }, w);
    if (size * terminals * 62.5 <= 1_000_000) assert.ok(w.sent.length < 4000, `${about}: ${w.sent.length}`);
    for (const [id, pieces] of expected) assert.equal(w.text(id) === pieces.join(''), true, about);
    for (const m of w.sent) for (const [, i] of m.data.matchAll(/(\d+);/g)) oldest = Math.max(oldest, m.at - (born.get(`${m.id}:${i}`) ?? m.at));
    assert.ok(oldest <= (terminals + 4) * APART_MS, `${about}: ${oldest} ms`);
    assert.ok(w.sent.every(m => m.data.length <= MESSAGE_CHARS), about);
  }
});

it('more than small pieces: full messages go at once, and no more of them than the text needs', () => {
  for (const [size, perSecond] of [[17_000, 1_062_500], [31_000, 1_937_500]] as const) {
    const w = world(); every16(() => w.output.push('s', 'x'.repeat(size)), w);
    assert.equal(w.text('s').length, 7500 * size);
    assert.ok(w.sent.length <= perSecond * 120 / MESSAGE_CHARS + 50, `${size}: ${w.sent.length}`);
  }
});

it('a piece after a pause goes at once', () => {
  const w = world();
  for (let i = 0; i < 100; i++) { w.until(i * 100); w.output.push('s', `${i};`); assert.equal(w.sent.at(-1)!.data, `${i};`); }
  w.until(20_000); for (let i = 0; i < AT_ONCE; i++) w.output.push('s', 'x');
  assert.equal(w.sent.length, 100 + AT_ONCE);
});

it('a letter somebody types goes at once while other terminals print without a pause, and at most one step later in one that does so itself', () => {
  for (const [printing, limit] of [[['u'], 0], [['u', 'v', 'w'], 0], [['s', 'u'], 2 * APART_MS]] as const) {
    const w = world(), waited: number[] = [], typed = new Map<string, number>();
    every16(i => {
      for (const id of printing) w.output.push(id, 'x'.repeat(500));
      if (i % 9 === 0) { w.output.typed('s'); typed.set(`<${i}>`, i * 16); w.output.push('s', `<${i}>`); }
    }, w);
    for (const m of w.sent) for (const [letter] of m.data.matchAll(/<\d+>/g)) waited.push(m.at - typed.get(letter)!);
    assert.equal(waited.length, typed.size); assert.ok(Math.max(...waited) <= limit, `${printing}: ${Math.max(...waited)}`);
    for (const id of printing) { const at = w.sent.filter(m => m.id === id).map(m => m.at); assert.ok(Math.max(...at.slice(1).map((ms, i) => ms - at[i]!)) <= 8 * APART_MS, `${printing}: ${id} stood still`); }
    assert.ok(w.sent.length < 4000, String(w.sent.length));
  }
});

it('what else goes to the page counts too', () => {
  const w = world(); let others = 0;
  every16(i => { w.output.push('s', 'x'); if (i % 12 === 0) { others++; w.output.sent(); } }, w);
  assert.ok(w.sent.length + others < 4000, String(w.sent.length + others));
});

it('small output is not held up for long by full messages of another terminal', () => {
  const w = world(); 
  every16(i => { w.output.push('big', 'x'.repeat(31_000)); if (i % 10 === 0) w.output.push('s', `<${i}>`); }, w);
  for (const m of w.sent.filter(m => m.id === 's')) assert.ok([...m.data.matchAll(/<(\d+)>/g)].every(([, i]) => m.at - Number(i) * 16 <= 6 * APART_MS), `${m.at} ${m.data}`);
});

it('flush sends everything now, a new screen or leaving drops only that terminal, and stop ends the wait', () => {
  const fill = () => { const w = world(); for (let i = 0; i < 40; i++) { w.output.push('s', `${i};`); w.output.push('u', `${i};`); } return w; };
  const all = Array.from({ length: 40 }, (_, i) => `${i};`).join('');
  const one = fill(); assert.equal(one.sent.length, AT_ONCE); one.output.flush(); assert.deepEqual([one.text('s'), one.text('u'), one.sent.length], [all, all, AT_ONCE + 2]);
  const two = fill(), before = two.text('s'); two.output.forget('s'); two.until(1000); assert.deepEqual([two.text('s'), two.text('u')], [before, all]);
  const three = fill(); three.output.stop(); assert.equal(three.waits(), 0); three.until(1000); assert.equal(three.sent.length, AT_ONCE);
});

it('a character is never cut in two', () => {
  const w = world(), text = `x${'😀'.repeat(40_000)}`; w.output.push('s', text); w.until(1000);
  assert.equal(w.text('s'), text);
  for (const { data } of w.sent) assert.ok(data.length <= MESSAGE_CHARS && !/[\ud800-\udbff]$/.test(data));
});
