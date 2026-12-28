import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ENVELOPE_BYTES, type LinePace, sealedBytes } from './line-pace.js';
import { PacedOutput } from './paced-output.js';

/**
 * Every rule for the speed of a line has to pass all of these, because a cure for one line easily breaks another.
 * If two exclude each other: never lose the connection, then quick typing, then a catch-up too many.
 */
const KB = 1000, MB = 1_000_000;
interface Line {
  /** Bytes per second, and the way there and back in milliseconds; `then`: what changes, and when. */
  speed: number; way: number; then?: { at: number; speed?: number; way?: number };
  /** Answers come up to so much later, or only every so often, together. */
  jitter?: number; bunch?: number; seed?: number;
  /** As the relay does it: all that waits goes in one packet, and arrives when the whole packet has arrived. */
  packets?: boolean;
  /** Something else that is on its way before the first question. */
  ahead?: number; silent?: boolean;
}

/** One page behind a line, in virtual time. A catch-up is the screen of now, once everything before it has been read. */
function world(line: Line) {
  let t = 0, free = 0, order = 0, underway = 0, skipping = false, lastAnswer = 0, random = line.seed ?? 1;
  const changed = (at: number) => line.then !== undefined && at >= line.then.at;
  const speedAt = (at: number) => (changed(at) ? line.then!.speed : undefined) ?? line.speed, wayAt = (at: number) => (changed(at) ? line.then!.way : undefined) ?? line.way;
  const chance = () => (random = (random * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff;
  const events: { at: number; order: number; run: () => void }[] = [];
  const at = (ms: number, run: () => void) => { events.push({ at: Math.max(ms, t), order: order++, run }); };
  const seen = { underway: 0, pingWaited: 0, age: 0, pings: 0, messages: 0, skips: [] as number[], letters: [] as number[], pace: [] as { at: number; slow: boolean; limit: number; speed?: number }[], text: '' };
  /** When the last of these bytes has left the line. */
  const give = (bytes: number) => {
    free = Math.max(free, t);
    if (line.then && free < line.then.at) {
      const can = (line.then.at - free) / 1000 * line.speed;
      if (can < bytes) return free = line.then.at + (bytes - can) / speedAt(line.then.at) * 1000;
    }
    return free += bytes / speedAt(free) * 1000;
  };
  let packet: { bytes: number; left: (at: number) => void }[] = [], busy = false;
  const nextPacket = () => {
    const now = packet; packet = []; busy = now.length > 0;
    if (busy) at(give(now.reduce((sum, item) => sum + item.bytes, 0)), () => { const end = t; for (const item of now) item.left(end); nextPacket(); });
  };
  /** `left`: when the last byte has left the line. */
  const carry = (bytes: number, left: (at: number) => void) => {
    if (!line.packets) return left(give(bytes));
    packet.push({ bytes, left }); if (!busy) nextPacket();
  };
  const printed = new Map<string, number>(), shown = new Map<string, number>(), made: { sessionId: string; at: number; end: number; key?: number }[] = [];
  const show = (sessionId: string, end: number, catchUp: boolean) => {
    shown.set(sessionId, end);
    for (let i = 0; i < made.length;) {
      const piece = made[i]!;
      if (piece.sessionId !== sessionId || piece.end > end) { i++; continue; }
      made.splice(i, 1);
      if (piece.key !== undefined) seen.letters.push(t - piece.key); // also when it comes with the screen of now
      if (!catchUp) seen.age = Math.max(seen.age, t - piece.at);
    }
  };
  const send = (bytes: number, arrived: () => void) => {
    underway += bytes; seen.underway = Math.max(seen.underway, underway); seen.messages++;
    carry(bytes, left => at(left + wayAt(t) / 2, () => { underway -= bytes; arrived(); }));
  };
  const moved = () => {
    if (!skipping) output.goOn();
    else if (output.caughtUp) {
      skipping = false;
      for (const [id, end] of printed) { send(sealedBytes('#'.repeat(2000)) + ENVELOPE_BYTES, () => show(id, end, true)); output.wrote('#'.repeat(2000)); }
    }
  };
  const page = {
    now: () => t,
    later: (ms: number, run: () => void) => { let on = true; at(t + ms, () => { if (on) run(); }); return () => { on = false; }; },
    write(sessionId: string, data: string) {
      send(sealedBytes(data) + ENVELOPE_BYTES, () => { seen.text += data; show(sessionId, (shown.get(sessionId) ?? 0) + data.length, false); });
      output.wrote(data);
    },
    ping() {
      seen.pings++; output.asked();
      const asked = t;
      carry(ENVELOPE_BYTES, left => {
        seen.pingWaited = Math.max(seen.pingWaited, left - asked);
        if (line.silent) return;
        let answer = left + wayAt(left) + chance() * (line.jitter ?? 0);
        if (line.bunch) answer = Math.ceil(answer / line.bunch) * line.bunch;
        at(lastAnswer = Math.max(lastAnswer, answer), () => { output.answered(); moved(); });
      });
    },
    skip() { skipping = true; seen.skips.push(t); page.ping(); },
    moved,
  };
  const output = new PacedOutput(page), pace = (output as unknown as { pace: LinePace }).pace;
  const print = (data: string, sessionId = 's', key?: number) => {
    const end = (printed.get(sessionId) ?? 0) + data.length; printed.set(sessionId, end); made.push({ sessionId, at: t, end, key });
    if (!skipping) output.push(sessionId, data);
  };
  const run = (until: number) => {
    for (;;) {
      let next = -1;
      for (let i = 0; i < events.length; i++) if (next < 0 || events[i]!.at < events[next]!.at || (events[i]!.at === events[next]!.at && events[i]!.order < events[next]!.order)) next = i;
      if (next < 0 || events[next]!.at > until) break;
      const [event] = events.splice(next, 1); t = event!.at; event!.run();
    }
    output.stop(); return seen;
  };
  /** Somebody types a letter every 2 seconds, and the program shows it. */
  const type = (from: number, until: number) => {
    for (let ms = from; ms < until; ms += 2000) at(ms, () => { const key = t; at(t + wayAt(t) / 2, () => { output.typed('s'); at(t + 5, () => print('l', 's', key)); }); });
  };
  const watch = (until: number) => { for (let ms = 1000; ms < until; ms += 500) at(ms, () => { seen.pace.push({ at: t, slow: pace.slow, limit: pace.limit, speed: pace.speed }); }); };
  if (line.ahead) give(line.ahead);
  page.ping(); // as before the screen of a terminal
  return { at, print, run, type, watch, seen, printedBytes: () => [...printed.values()].reduce((sum, n) => sum + n, 0) };
}
type World = ReturnType<typeof world>;
type Seen = World['seen'];

const steady = (bytesPerSecond: number, from = 1, until = 90, every = 100) => (w: World) => {
  for (let ms = from * 1000; ms < until * 1000; ms += every) w.at(ms, () => w.print('x'.repeat(Math.round(bytesPerSecond * every / 1000))));
};
const burst = (seconds: number, bytes: number) => (w: World) =>
  w.at(seconds * 1000, () => { for (let left = bytes; left > 0; left -= 8000) w.print('x'.repeat(Math.min(left, 8000))); });
const bursts = (from: number, every: number, bytes: number, until = 90) => (w: World) => { for (let s = from; s < until; s += every) burst(s, bytes)(w); };
const lines = (perSecond: number, size: number, until = 90, ids = ['s']) => (w: World) => {
  for (let ms = 10_000; ms < until * 1000; ms += 1000 / perSecond) for (const id of ids) w.at(ms, () => w.print('y'.repeat(size), id));
};
const typing = (from = 12, until = 88) => (w: World) => w.type(from * 1000, until * 1000);

/** What must hold, and what should. A value, and the most it may be. */
type Wanted = (seen: Seen, w: World) => Record<string, [value: number, most: number]>;
const middle = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Infinity;
const connected: Wanted = seen => ({ 'KB on the way': [seen.underway / KB, 90], 'a ping waited s': [seen.pingWaited / 1000, 5] });
const oldest = (seconds: number): Wanted => seen => ({ 'oldest output s': [seen.age / 1000, seconds] });
const skips = (most: number, from = 0): Wanted => seen => ({ [`catch-ups${from ? ` after ${from} s` : ''}`]: [seen.skips.filter(at => at >= from * 1000).length, most] });
const letter = (seconds: number): Wanted => seen => ({ 'key to letter s': [middle(seen.letters) / 1000, seconds] });
const everything: Wanted = (seen, w) => ({ 'letters missing': [seen.skips.length ? 0 : w.printedBytes() - seen.text.length, 0] });
const slowFrom = (from: number, most = 0): Wanted => seen => ({ [`taken for slow % after ${from} s`]: [100 * seen.pace.filter(p => p.at >= from * 1000 && p.slow).length / seen.pace.filter(p => p.at >= from * 1000).length, most] });
const speed = (least: number, most: number): Wanted => seen => {
  const known = seen.pace.filter(p => p.at > 20_000 && p.speed !== undefined).map(p => p.speed! / KB);
  return { 'speed found KB/s': [Math.max(0, ...known), most], 'speed found, at least': [-Math.min(Infinity, ...known), -least] };
};

interface Case { nr: number; name: string; line: Line; output: ((w: World) => void)[]; must: Wanted[]; should: Wanted[]; seconds?: number }
const cases: Case[] = [];
const add = (nr: number, name: string, line: Line, output: Case['output'], must: Wanted[], should: Wanted[] = [], seconds = 90) => cases.push({ nr, name, line, output, must, should, seconds });

const slow = { speed: 20 * KB, way: 100 };
for (const seed of [1, 2, 3, 4, 5]) add(1, `slow, logs without a pause, jitter 300 ms, chance ${seed}`, { ...slow, jitter: 300, seed }, [steady(60 * KB, 1, 180)], [connected], [speed(15, 30)], 180);
for (const bunch of [0, 100, 400, 700, 1500]) add(1, `slow, logs without a pause, answers every ${bunch} ms`, { ...slow, bunch }, [steady(60 * KB, 1, 180)], [connected], [speed(15, 30)], 180);
for (const [kbs, big, every] of [[2, 100, 5], [5, 30, 4], [9, 300, 20]] as const) for (const more of [{}, { bunch: 100 }, { bunch: 400 }, { bunch: 1500 }, { jitter: 300 }, { packets: true }, { packets: true, jitter: 300 }])
  add(2, `slow, ${kbs} KB/s and ${big} KB every ${every} s, ${JSON.stringify(more)}`, { ...slow, ...more }, [steady(kbs * KB), bursts(12, every, big * KB)], [connected], [oldest(8), speed(0, 30)]);
add(1, 'slow, logs without a pause, in packets', { ...slow, packets: true }, [steady(60 * KB, 1, 180)], [connected], [speed(15, 30)], 180);
for (const every of [5, 10, 14]) add(1, `slow, 2 MB of logs every ${every} s, in packets`, { ...slow, packets: true }, [bursts(1, every, 2.2 * MB, 180), typing(12, 180)], [connected, letter(1)], [speed(15, 30)], 180);
add(3, 'slow, a build', slow, [burst(1, 60 * KB), lines(20, 120), typing()], [connected, letter(1)], [skips(0, 9)]);
for (const big of [400, 1200]) add(4, `slow, 440 KB of lists first, then ${big} KB`, { ...slow, ahead: 440 * KB }, [burst(3, big * KB)], [seen => ({ 'KB on the way': [seen.underway / KB, 90] })]);
for (const [name, output] of [['logs', [steady(60 * KB), typing(40)]], ['a program that redraws', [lines(10, 900), typing(40)]], ['3 KB/s and 100 KB every 10 s', [steady(3 * KB), bursts(10, 10, 100 * KB), typing(40)]]] as const)
  add(4, `slow, 440 KB of lists first, in packets, ${name}`, { ...slow, ahead: 440 * KB, packets: true }, [...output], [seen => ({ 'KB on the way': [seen.underway / KB, 90] })], [seen => ({ 'slowest letter s': [Math.max(...seen.letters) / 1000, 12] })]);
add(5, 'very slow', { speed: 4 * KB, way: 300 }, [steady(10 * KB)], [seen => ({ 'KB on the way': [seen.underway / KB, 90] })]);
add(6, 'good, then slow', { speed: 5 * MB, way: 50, then: { at: 20_000, speed: 20 * KB } }, [steady(1 * MB, 1, 60, 20)], [seen => ({ 'KB on the way': [seen.underway / KB, 192 * 1.024 + 23] })],
  [seen => ({ 'limit KB after 15 s': [Math.max(...seen.pace.filter(p => p.at > 35_000).map(p => p.limit)) / KB, 80] })], 60);
for (const way of [5, 200, 800]) add(7, `good, way ${way} ms`, { speed: 5 * MB, way }, [steady(80 * KB, 1, 25, 50), burst(5, 950 * KB), burst(15, 950 * KB)], [everything], [skips(0)], 60);
for (const way of [1, 30]) add(8, `very fast, way ${way} ms, 2 MB/s`, { speed: 100 * MB, way }, [steady(2 * MB, 1, 11, 5)], [everything, seen => ({ 'questions': [seen.pings, 260] })], [skips(0), oldest(0.2)], 20);
for (const jitter of [20, 60, 200]) for (const kbs of [20, 50, 90]) add(9, `good, jitter ${jitter} ms, ${kbs} KB/s`, { speed: 5 * MB, way: 50, jitter }, [steady(kbs * KB, 1, 90, 50)], [everything], [slowFrom(0), skips(0)]);
for (const way of [300, 800]) for (const kbs of [3, 10, 40]) add(way === 300 ? 10 : 11, `good, way 50 then ${way} ms, ${kbs} KB/s`, { speed: 5 * MB, way: 50, then: { at: 8000, way } }, [steady(kbs * KB), bursts(5, 15, 200 * KB)], [everything],
  way === 300 ? [skips(0), slowFrom(38)] : [skips(2), skips(0, 45)]);
add(12, 'slow, then good', { speed: 20 * KB, way: 100, then: { at: 25_000, speed: 5 * MB } }, [bursts(1, 5, 200 * KB, 60)], [seen => ({ 'KB on the way': [seen.underway / KB, 192 * 1.024 + 23] })], [skips(1, 26)]);
for (const [kbs, n] of [[120, 3], [150, 4]] as const) add(13, `${kbs} KB/s, ${n} terminals with small pieces`, { speed: kbs * KB, way: 100 }, [burst(1, 60 * KB), lines(60, 60, 90, Array.from({ length: n }, (_, i) => `t${i}`))], [seen => ({ 'a ping waited s': [seen.pingWaited / 1000, 5] })], [oldest(5)]);
add(14, 'a page that never answers', { ...slow, silent: true }, [burst(1, 400 * KB)], [seen => ({ 'KB on the way': [seen.underway / KB, 90] })], [], 45);
for (const packets of [false, true]) add(15, `slow, a program that redraws${packets ? ', in packets' : ''}`, { ...slow, packets }, [lines(10, 900), typing()], [connected], [oldest(8)]);
for (const kbs of [15, 17, 20]) for (const more of [{}, { jitter: 300 }, { packets: true }]) add(17, `slow, ${kbs} KB/s of text for 6 minutes, a little more than it carries, ${JSON.stringify(more)}`, { ...slow, ...more }, [steady(kbs * KB, 1, 360), typing(12, 360)], [connected], [oldest(8), speed(14.9, 30)], 360);
// Mixes that nobody has thought of. The same for every run: the numbers come from the seed.
for (let seed = 1; seed <= 120; seed++) {
  let state = seed * 7919; const one = <T>(of: readonly T[]): T => of[((state = (state * 1_103_515_245 + 12_345) & 0x7fffffff) >> 8) % of.length]!;
  const line: Line = { speed: one([8, 12, 16, 20]) * KB, way: one([50, 100, 300, 800]), jitter: one([0, 0, 100, 300]), bunch: one([0, 0, 100, 400]), packets: one([false, true]), ahead: one([0, 0, 100, 440]) * KB, seed };
  const kbs = one([0, 2, 5, 9, 20]), big = one([0, 30, 100, 300, 1000]), every = one([4, 7, 10, 15, 20]), small = one([0, 0, 10, 20]);
  add(18, `mix ${seed}: ${JSON.stringify(line)}, ${kbs} KB/s, ${big} KB every ${every} s, ${small} lines a second`, line,
    [...(kbs ? [steady(kbs * KB)] : []), ...(big ? [bursts(5, every, big * KB)] : []), ...(small ? [lines(small, 200)] : []), typing()], [seen => ({ 'KB on the way': [seen.underway / KB, 95] })]);
}
add(16, 'good and far, one burst of more than may wait', { speed: 5 * MB, way: 200 }, [burst(5, 3 * MB)], [], [skips(1)], 30);

/** Known and accepted: a SHOULD that was given up for a MUST, and how far. Beyond that it is a fault again. */
const GIVEN_UP = new Map<string, number>([
  // Answers that come only every 1500 ms: 41 KB/s are found instead of 30.
  ['slow, 5 KB/s and 30 KB every 4 s, {"bunch":1500}: speed found KB/s', 45],
  // A question arrives only with its whole packet: 12.7 and 13.8 KB/s are found instead of 14.9. Counting what is behind it would make steady lines look too fast.
  ...[17, 20].map((kbs): [string, number] => [`slow, ${kbs} KB/s of text for 6 minutes, a little more than it carries, {"packets":true}: speed found, at least`, -12]),
]);

for (const { nr, name, line, output, must, should, seconds } of cases) it(`${nr}. ${name}`, () => {
  const w = world(line); w.watch(seconds! * 1000); for (const load of output) load(w);
  const seen = w.run(seconds! * 1000 + 60_000), wrong: string[] = [];
  for (const [kind, wanted] of [['MUST', must], ['SHOULD', should]] as const) for (const want of wanted) for (const [what, [value, most]] of Object.entries(want(seen, w))) {
    const text = `${kind} ${what}: ${Math.round(value * 100) / 100}, at most ${Math.round(most * 100) / 100}`;
    if (!(value <= (GIVEN_UP.get(`${name}: ${what}`) ?? most))) wrong.push(text);
  }
  assert.deepEqual(wrong, []);
});
