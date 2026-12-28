import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ENVELOPE_BYTES, LinePace, MOST_BYTES, sealedBytes, START_BYTES, WAITING_BYTES } from './line-pace.js';
import { ASK_EVERY_MS, PacedOutput } from './paced-output.js';

const KB = 1000, MB = 1_000_000;
type Line = { speed: number; rtt: number; then?: { at: number; speed: number }; silent?: boolean };

/** One page behind a line, in virtual time. A skip is followed by the screen of now, as the server does it. */
function world({ speed, rtt, then, silent }: Line) {
  let t = 0, free = 0, underway = 0, order = 0, skipping = false;
  const events: { at: number; order: number; run: () => void }[] = [];
  const at = (ms: number, run: () => void) => { events.push({ at: Math.max(ms, t), order: order++, run }); };
  const seen = { open: 0, mostOpen: 0, unasked: 0, askedTooSoon: 0, messages: [] as { at: number; sessionId: string; data: string }[], age: 0, underway: 0, pingWaited: 0, skips: 0, pings: 0 };
  /** When the last byte has left the line. */
  const give = (bytes: number) => {
    free = Math.max(free, t);
    if (then && free < then.at) { const can = (then.at - free) / 1000 * speed; if (can < bytes) { free = then.at + (bytes - can) / then.speed * 1000; return free; } }
    return free += bytes / (then && free >= then.at ? then.speed : speed) * 1000;
  };
  const made: { sessionId: string; at: number; end: number }[] = [], printed = new Map<string, number>(), shown = new Map<string, number>();
  const moved = () => { if (!skipping) output.goOn(); else if (output.caughtUp) { skipping = false; made.length = 0; for (const [id, n] of printed) shown.set(id, n); page.write('s', '#'.repeat(2000)); } };
  const answer = () => { seen.open--; output.answered(); moved(); };
  const page = {
    now: () => t,
    later: (ms: number, run: () => void) => { let on = true; at(t + ms, () => { if (on) run(); }); return () => { on = false; }; },
    write(sessionId: string, data: string) {
      const bytes = sealedBytes(data) + ENVELOPE_BYTES, arrives = give(bytes) + rtt / 2;
      underway += bytes; seen.underway = Math.max(seen.underway, underway);
      at(arrives, () => {
        underway -= bytes; seen.messages.push({ at: t, sessionId, data });
        if (data.startsWith('#')) return;
        const end = (shown.get(sessionId) ?? 0) + data.length; shown.set(sessionId, end);
        while (true) { const i = made.findIndex(piece => piece.sessionId === sessionId && piece.end <= end); if (i < 0) break; seen.age = Math.max(seen.age, t - made.splice(i, 1)[0]!.at); }
      });
      seen.unasked += bytes; output.wrote(data);
    },
    ping() { if (seen.open && seen.unasked < 8 * 1024) seen.askedTooSoon++; seen.unasked = 0; seen.mostOpen = Math.max(seen.mostOpen, ++seen.open); seen.pings++; output.asked(); const left = give(ENVELOPE_BYTES); seen.pingWaited = Math.max(seen.pingWaited, left - t); if (!silent) at(left + rtt, answer); },
    skip() { skipping = true; seen.skips++; page.ping(); },
  };
  const output = new PacedOutput(page);
  const print = (data: string, sessionId = 's') => {
    const end = (printed.get(sessionId) ?? 0) + data.length; printed.set(sessionId, end);
    if (!skipping) { made.push({ sessionId, at: t, end }); output.push(sessionId, data); }
  };
  const run = (until = Infinity) => {
    for (;;) {
      let next = -1;
      for (let i = 0; i < events.length; i++) if (next < 0 || events[i]!.at < events[next]!.at || (events[i]!.at === events[next]!.at && events[i]!.order < events[next]!.order)) next = i;
      if (next < 0 || events[next]!.at > until) break;
      const [event] = events.splice(next, 1); t = event!.at; event!.run();
    }
    return seen;
  };
  page.ping(); // as before the screen of a terminal
  const text = (sessionId = 's') => seen.messages.filter(m => m.sessionId === sessionId).map(m => m.data).join('');
  return { at, print, run, seen, text, output };
}
const steady = (w: ReturnType<typeof world>, bytesPerSecond: number, seconds: number, every = 250) => {
  for (let ms = 1000; ms < seconds * 1000; ms += every) w.at(ms, () => w.print('x'.repeat(bytesPerSecond * every / 1000)));
};
const burst = (w: ReturnType<typeof world>, ms: number, bytes: number) =>
  w.at(ms, () => { for (let left = bytes; left > 0; left -= 8000) w.print('x'.repeat(Math.min(left, 8000))); });

it('a line that is fast enough never skips and gets everything in order, however far it is', () => {
  for (const line of [{ speed: 5 * MB, rtt: 5 }, { speed: 5 * MB, rtt: 200 }, { speed: 5 * MB, rtt: 800 }, { speed: 1 * MB, rtt: 800 }]) {
    const w = world(line); let expected = '';
    for (let i = 0; i < 400; i++) w.at(1000 + i * 50, () => { const piece = `${i};` + 'x'.repeat(4000); expected += piece; w.print(piece); });
    for (const ms of [5000, 12_000]) burst(w, ms, 1_900_000 / 2);
    w.run();
    assert.equal(w.seen.skips, 0, JSON.stringify(line));
    assert.equal(w.text().replace(/x/g, ''), expected.replace(/x/g, ''));
    assert.equal(w.text().length, expected.length + 1_900_000);
  }
});

it('a slow line has little on its way, and the page sees what is not older than some seconds', () => {
  for (const [line, print, seconds, limit] of [
    [{ speed: 20 * KB, rtt: 100 }, 60 * KB, 60, { underway: 90, age: 8 }], [{ speed: 20 * KB, rtt: 100 }, 25 * KB, 120, { underway: 90, age: 8 }],
    [{ speed: 20 * KB, rtt: 800 }, 60 * KB, 60, { underway: 90, age: 9 }], [{ speed: 4 * KB, rtt: 300 }, 10 * KB, 60, { underway: 90, age: 25 }],
  ] as const) {
    const w = world(line); steady(w, print, seconds); w.run();
    const about = JSON.stringify({ line, print, ...w.seen, messages: w.seen.messages.length });
    assert.ok(w.seen.skips > 0, about);
    assert.ok(w.seen.underway <= limit.underway * KB, about);
    assert.ok(w.seen.age <= limit.age * 1000, about);
    assert.ok(w.seen.pingWaited <= limit.underway * KB / line.speed * 1000, about);
  }
});

it('a line that has turned slow never has more on its way than before, and one that is good again skips no more', () => {
  const worse = world({ speed: 5 * MB, rtt: 50, then: { at: 20_000, speed: 20 * KB } }); steady(worse, 500 * KB, 60); worse.run();
  assert.ok(worse.seen.underway <= MOST_BYTES + 200 * KB, String(worse.seen.underway)); // the last piece may stick out
  const better = world({ speed: 20 * KB, rtt: 100, then: { at: 25_000, speed: 5 * MB } });
  for (let ms = 1000; ms < 60_000; ms += 5000) burst(better, ms, 200 * KB);
  better.run(26_000); const before = better.seen.skips; better.run();
  assert.ok(before > 0); assert.ok(better.seen.skips - before <= 1, `${before} ${better.seen.skips}`);
});

it('small pieces go together on a slow line, and one by one on a good one', () => {
  const build = (line: Line) => {
    const w = world(line); let expected = '';
    burst(w, 1000, 60 * KB); // the line is known after this
    for (let i = 0; i < 600; i++) w.at(10_000 + i * 50, () => { const text = `\u001b[32mok\u001b[0m ${i} ${'y'.repeat(100)}\r\n`; expected += text; w.print(text); });
    w.run();
    assert.equal(w.text().replace(/^x+/, ''), expected); assert.equal(w.seen.skips, 0);
    return w.seen.messages.filter(m => m.data.includes('ok')).length;
  };
  assert.ok(build({ speed: 20 * KB, rtt: 200 }) < 200);
  assert.equal(build({ speed: 5 * MB, rtt: 200 }), 600);
});

it('what is held back on a slow line comes with the next answer, also when nothing more is printed and nobody has asked yet', () => {
  const w = world({ speed: 20 * KB, rtt: 200 }); burst(w, 1000, 60 * KB);
  w.at(20_000, () => { w.print('one'); w.print('two'); w.print('three', 'u'); }); w.run();
  assert.ok(w.text().endsWith('onetwo')); assert.equal(w.text('u'), 'three');
  assert.ok(w.seen.messages.at(-1)!.at < 21_000);
});

it('output soon after an input is not held back, and takes with it what waited before it in the same terminal only', () => {
  for (const typed of [true, false]) {
    const w = world({ speed: 20 * KB, rtt: 2000 }); burst(w, 1000, 60 * KB);
    w.at(20_000, () => { w.print('a'); w.print('b'); w.print('c', 'u'); });
    w.at(20_050, () => { if (typed) w.output.typed('s'); });
    w.at(20_150, () => w.print('letter')); w.at(20_400, () => w.print('later'));
    w.run();
    const last = w.seen.messages.filter(m => m.at > 20_000);
    assert.deepEqual(last.map(m => m.data), typed ? ['a', 'bletter', 'c', 'later'].sort(byOrder(last)) : ['a', 'bletterlater', 'c'].sort(byOrder(last)));
    if (typed) assert.ok(last.find(m => m.data === 'bletter')!.at < 21_500);
  }
});
const byOrder = (messages: { data: string }[]) => (a: string, b: string) => messages.findIndex(m => m.data === a) - messages.findIndex(m => m.data === b);

it('a line of one terminal does not wait as long as somebody types in another', () => {
  // `most`: besides the way there and back. In the last two the letters alone fill the line.
  for (const [speed, rtt, gap, most] of [[20, 300, 250, 3500], [8, 100, 150, 3500], [50, 800, 70, 3500], [80, 2000, 250, 3500], [8, 100, 70, 7000], [8, 100, 33, 7000]] as const) {
    const w = world({ speed: speed * KB, rtt }), from = 40_000; steady(w, speed * 1250, 12); // the line is known after this
    for (let t = from, i = 0; t < from + 60_000; t += gap) w.at(t, () => { w.output.typed('s'); w.print(`k${i++}`.padEnd(30, '.')); });
    w.at(from + 5000, () => w.print('short line', 'other')); w.run();
    const waited = w.seen.messages.find(m => m.sessionId === 'other')!.at - from - 5000;
    assert.ok(waited < most + 2 * rtt, `${speed} KB/s, ${rtt} ms: ${waited} ms`);
  }
});

it('many terminals that print a little all the time: on a far slow line each gets one message a second at most, and none waits long', () => {
  const w = world({ speed: 20 * KB, rtt: 2000 }), seconds = 60, every = 1000 / 45, expected = new Map<string, string>(); steady(w, 25 * KB, 12);
  for (let i = 0; i < seconds * 45; i++) w.at(20_000 + i * every, () => { const id = `t${i % 9}`, text = `${i};`.padEnd(60, 'y'); expected.set(id, (expected.get(id) ?? '') + text); w.print(text, id); });
  w.run();
  for (const [id, text] of expected) {
    const messages = w.seen.messages.filter(m => m.sessionId === id); assert.equal(w.text(id), text);
    assert.ok(messages.length <= seconds, `${messages.length} messages`); // of 300 pieces
    for (const m of messages) for (const [, i] of m.data.matchAll(/(\d+);/g)) { const waited = m.at - 20_000 - Number(i) * every; assert.ok(waited < 3500, `${waited} ms`); }
  }
});

it('each of two terminals that print by turns is joined, in its own order', () => {
  const w = world({ speed: 20 * KB, rtt: 400 }); burst(w, 1000, 60 * KB);
  for (let i = 0; i < 400; i++) w.at(15_000 + i * 25, () => w.print(`${i};`, i % 2 ? 'u' : 'v'));
  w.run();
  for (const [id, rest] of [['v', 0], ['u', 1]] as const) {
    assert.equal(w.text(id), Array.from({ length: 200 }, (_, i) => `${i * 2 + rest};`).join(''));
    assert.ok(w.seen.messages.filter(m => m.sessionId === id).length < 60);
  }
});

it('before the first answer no more than 64 KB is on its way', () => {
  const w = world({ speed: 5 * MB, rtt: 50, silent: true });
  w.at(1000, () => { for (let i = 0; i < 100; i++) w.print('x'.repeat(10_000)); }); w.run();
  assert.ok(w.seen.messages.length > 0 && w.seen.underway <= START_BYTES + 16 * KB, String(w.seen.underway));
});

it('many small pieces that a good line cannot take one by one go together and are not old', () => {
  for (const [speed, terminals] of [[120 * KB, 3], [150 * KB, 4]] as const) {
    const w = world({ speed, rtt: 100 }); burst(w, 1000, 200 * KB);
    for (let i = 0; i < 60 * 40 * terminals; i++) w.at(5000 + i * 1000 / 60 / terminals, () => w.print('y'.repeat(60), `t${i % terminals}`));
    w.run();
    assert.equal(w.seen.skips, 0); assert.ok(w.seen.age < 3000, `${speed}: ${w.seen.age}`);
    assert.equal(w.text('t0').length, 60 * 40 * 60);
  }
});

it('answers that arrive in bunches do not make a steady line look faster than it is', () => {
  for (const every of [100, 500, 1500]) for (const [bytes, pause] of [[6000, 250], [36_000, 10_000]] as const) {
    let now = 0, free = 0, top = 0; const pace = new LinePace(() => now), arrive: number[] = [];
    const ask = () => { pace.ask(); arrive.push(Math.max(free, now) + 50); };
    ask();
    for (; now < 180_000; now += 5) {
      if (now % every === 0) while (arrive.length && arrive[0]! <= now) { arrive.shift(); pace.answered(); } // the line back gives them out together
      if (now % pause === 0) for (let left = bytes; left > 0 && !pace.full; left -= 6000) { free = Math.max(free, now) + 6000 / 20; if (pace.wrote(6000)) ask(); }
      if (now > 20_000) top = Math.max(top, pace.speed ?? 0);
    }
    // Two answers of 18 KB cannot say it better when they are given out every 1.5 s.
    assert.ok(top > 15 * KB && top < (every === 1500 ? 40 : 30) * KB, `${every} ms, ${bytes}: ${top}`);
  }
});

it('an answer that is faster than all before tells the way, not the speed', () => {
  for (const bytes of [9000, 40_000]) {
    let now = 0; const pace = new LinePace(() => now);
    for (let way = 100; way > 50; way -= 5) { pace.wrote(bytes); pace.ask(); now += way; pace.answered(); now += 1000; }
    assert.equal(pace.speed, undefined);
  }
});

it('a way that has become longer is known half a minute later, and its answers are not late any more', () => {
  let now = 0; const pace = new LinePace(() => now);
  const little = (way: number, seconds: number) => { for (const end = now + seconds * 1000; now < end;) { pace.wrote(500); pace.ask(); now += way; pace.answered(); now += 200; } };
  const lateAfter = (ms: number) => { pace.wrote(500); pace.ask(); now += ms; const late = pace.lateIn === 0; pace.answered(); return late; };
  little(50, 5); assert.equal(lateAfter(800), true);
  little(800, 32); assert.equal(lateAfter(900), false); assert.equal(lateAfter(1400), true);
});

it('answers that come together after the line stood still do not make a good line slow', () => {
  let now = 0; const pace = new LinePace(() => now), answers: number[] = [];
  const portion = () => { if (pace.wrote(20_000)) { pace.ask(); answers.push(now + 50); } };
  for (let i = 0; i < 20; i++) { portion(); now += 10; while (answers[0]! <= now) { answers.shift(); pace.answered(); } }
  now += 15_000; while (answers.length) { answers.shift(); pace.answered(); }
  for (let i = 0; i < 40; i++) { portion(); now += 10; while (answers[0]! <= now) { answers.shift(); pace.answered(); } }
  assert.equal(pace.slow, false); assert.equal(pace.behind(0), false);
});

it('little output on a far line does not make it slow, and a burst on it is soon as fast as it can be', () => {
  const w = world({ speed: 5 * MB, rtt: 800 });
  for (let ms = 1000; ms < 20_000; ms += 100) w.at(ms, () => w.print('x'.repeat(200)));
  burst(w, 20_000, 1_900_000 / 2); w.run();
  assert.equal(w.seen.skips, 0); assert.ok(w.seen.messages.at(-1)!.at < 28_000, String(w.seen.messages.at(-1)!.at));
  assert.equal(w.seen.messages.filter(m => m.data.length === 200).length, 190); // none was joined
});

it('pieces of all sizes stay in order on a slow line, also when one does not fit into the message', () => {
  const w = world({ speed: 20 * KB, rtt: 300 }); burst(w, 1000, 60 * KB); let expected = '';
  // Three times 45 pieces at once, 60 KB: more than may be on the way.
  for (let i = 0; i < 135; i++) w.at(15_000 + Math.floor(i / 45) * 10_000, () => { const piece = `${i};` + 'y'.repeat(i % 5 === 3 ? 6000 : i * 37 % 60); expected += piece; w.print(piece); });
  w.run();
  assert.equal(w.seen.skips, 0); assert.equal(w.text().replace(/^x+/, ''), expected);
});

it('a piece now and then goes at once on a slow line, because the page has answered the one before', () => {
  const w = world({ speed: 20 * KB, rtt: 600 }); burst(w, 1000, 60 * KB);
  for (let i = 0; i < 20; i++) w.at(20_000 + i * 1000, () => w.print(`${i};`));
  w.run();
  for (const m of w.seen.messages.filter(m => m.data.endsWith(';'))) assert.ok(m.at - (20_000 + Number(m.data.slice(0, -1)) * 1000) < 400, `${m.data} ${m.at}`);
  assert.equal(w.seen.messages.filter(m => m.data.endsWith(';')).length, 20);
});

it('what is held back never waits for a question that nobody has asked', () => {
  const w = world({ speed: 20 * KB, rtt: 200 }); burst(w, 1000, 52 * KB); // its end goes out without a question, before the line is known
  w.at(20_000, () => w.print('held')); w.run();
  assert.ok(w.text().endsWith('held')); assert.ok(w.seen.messages.at(-1)!.at < 21_000);
});

it('a page that answers and then falls silent is noticed, also when nothing more is printed', () => {
  let now = 0, timers: { at: number; run: () => void }[] = [], asked = 0, skips = 0;
  const output: PacedOutput = new PacedOutput({ now: () => now, write: (_id, data) => output.wrote(data), ping: () => { asked++; output.asked(); }, skip: () => { skips++; },
    later: (ms, run) => { const timer = { at: now + ms, run }; timers.push(timer); return () => { timers = timers.filter(other => other !== timer); }; } });
  const until = (ms: number) => {
    for (;;) { const next = timers.sort((a, b) => a.at - b.at)[0]; if (!next || next.at > ms || skips) break; timers.shift(); now = next.at; next.run(); }
    now = ms;
  };
  const answer = (count: number) => { for (asked -= count; count > 0; count--) { output.answered(); output.goOn(); } };
  output.asked(); asked++; until(40); answer(1);
  for (let i = 0; i < 6; i++) { until(50 + i * 50); output.push('s', 'x'.repeat(8000)); }
  for (const ms of [800, 1400]) { until(ms); answer(1); }
  until(2000); answer(1); // the line is known, and the page is late
  for (let i = 0; i < 100; i++) output.push('s', 'x'.repeat(8000));
  until(2050); answer(asked); // here is what it had not answered: it is not late
  until(2101); assert.equal(skips, 0);
  until(5000); assert.equal(skips, 1);
});

it('what was measured long ago does not count: a line that has turned slow is known as slow soon', () => {
  let now = 0; const pace = new LinePace(() => now);
  const carry = (bytes: number, speed: number) => { for (let left = bytes; left > 0; left -= 16_000) { pace.wrote(16_000); pace.ask(); now += 16_000 / speed * 1000; pace.answered(); } };
  pace.ask(); pace.answered(); carry(20 * MB, 5 * MB); assert.equal(pace.slow, false);
  pace.wrote(16_000); pace.ask(); // something is always on its way
  carry(400 * KB, 20 * KB); assert.equal(pace.slow, true);
});

it('however fast a line is, the page is asked every 60 ms at most, and nothing stands still between two questions', () => {
  for (const rtt of [1, 30]) {
    const w = world({ speed: 100 * MB, rtt }); let expected = 0;
    for (let ms = 1000; ms < 11_000; ms += 5) w.at(ms, () => { expected += 10_000; w.print('x'.repeat(10_000)); }); // 2 MB a second
    w.run();
    assert.equal(w.seen.skips, 0); assert.equal(w.text().length, expected);
    assert.ok(w.seen.pings <= 10_000 / ASK_EVERY_MS + 5, String(w.seen.pings));
    assert.ok(w.seen.age <= 200, String(w.seen.age));
  }
});

it('no more than a limit is on its way, and no more than a limit waits', () => {
  const pace = new LinePace(() => 0);
  pace.wrote(START_BYTES - 1); assert.equal(pace.full, false); pace.wrote(1); assert.equal(pace.full, true); assert.equal(pace.limit, START_BYTES);
  const w = world({ speed: 1000 * MB, rtt: 1000 });
  w.at(5000, () => { for (let bytes = 0; bytes < WAITING_BYTES; bytes += 8000) w.print('x'.repeat(8000)); }); w.run(5500);
  assert.equal(w.seen.skips, 1);
});

it('on a slow line one small question at a time: the next goes with the answer, or when 8 KB have been written since', () => {
  // Somebody types while a program prints little pieces, so each piece goes at once. What another terminal prints meanwhile is held back, and is no reason to ask either.
  for (const other of [false, true]) {
    const w = world({ speed: 20 * KB, rtt: 100 }); steady(w, 25 * KB, 10);
    let before = { askedTooSoon: 0, pings: 0, skips: 0 }, expected = '', others = '';
    w.at(20_000, () => { before = { ...w.seen }; expected = w.text(); });
    for (let i = 0; i < 400; i++) w.at(20_000 + i * 70, () => {
      const piece = `${i};`.padEnd(110, 'x'); expected += piece; w.output.typed('s'); w.print(piece);
      if (other && i % 5 === 0) { others += `${i},`; w.print(`${i},`, 'other'); }
    });
    const seen = w.run();
    assert.equal(seen.askedTooSoon - before.askedTooSoon, 0, `another terminal: ${other}`); assert.ok(seen.pings - before.pings > 20);
    assert.equal(w.text(), expected); assert.equal(w.text('other'), others); assert.equal(seen.skips, before.skips);
  }
  // Much output does not wait for the answer.
  const much = world({ speed: 20 * KB, rtt: 800 }); steady(much, 25 * KB, 30);
  assert.ok(much.run().mostOpen > 1);
});

it('on a slow line everything has been asked about in the end, also what was written behind the last question', () => {
  for (const speed of [8, 12, 20]) for (const pieces of [1, 2, 3, 7, 20]) for (const typed of [false, true]) {
    const w = world({ speed: speed * KB, rtt: 300 }); steady(w, 25 * KB, 10);
    for (let i = 0; i < pieces; i++) w.at(60_000 + i * 20, () => { if (typed) w.output.typed('s'); w.print('z'.repeat(100)); });
    const seen = w.run(), name = `${speed} KB/s, ${pieces} pieces${typed ? ', typed' : ''}`;
    assert.equal(seen.open, 0, name); assert.equal(seen.unasked, 0, name); assert.ok(w.output.caughtUp && w.output.empty, name);
  }
});
