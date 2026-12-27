import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionPlaces, SignOfLife, type PlaceHolder } from './session-places.js';

const KB = 1024;

/** A computer, its devices and a clock that only the test moves. */
function computer(limit = 4) {
  let now = 1_000_000, stop = 0;
  const timers = new Set<{ at: number; run(): void }>();
  const open: (Page & { device: string })[] = [];
  const places = new SessionPlaces({
    limit, now: () => now, stops: () => stop,
    of: device => open.filter(page => page.device === device),
    schedule(run, ms) { const timer = { at: now + ms, run }; timers.add(timer); return () => timers.delete(timer); },
  });
  interface Page extends PlaceHolder { name: string; questions: string[]; ended: boolean; queued: number; direct: boolean; hear(answer?: string): void; bye(): void }
  function page(name: string, { device = 'phone', direct = false } = {}) {
    const life = new SignOfLife(() => now);
    const self = {
      name, device, direct, life, queued: 0, questions: [] as string[], ended: false,
      ask(id: string) { self.questions.push(id); },
      letGo() { self.ended = true; self.bye(); },
      hear(answer?: string) { const asked = life.question; life.heard(answer); if (asked) places.changed(device); },
      bye() { const at = open.indexOf(self); if (at >= 0) { open.splice(at, 1); places.changed(device); } },
    };
    open.push(self);
    return self;
  }
  function seek(name: string, { device = 'phone', wait = 18_000 } = {}) {
    const seeker = { name, result: 'waits', usable: true, page: undefined as ReturnType<typeof page> | undefined, leave: () => {} };
    seeker.leave = places.seek(device, {
      until: now + wait, usable: () => seeker.usable,
      take() { seeker.result = 'taken'; seeker.page = page(name, { device }); },
      refuse() { seeker.result = 'refused'; },
    });
    return seeker;
  }
  return {
    places, page, seek, open, timers,
    names: () => open.map(page => page.name).join(' '),
    stoodStill(ms: number) { now += ms; stop++; for (const timer of [...timers]) if (timer.at <= now) { timers.delete(timer); timer.run(); } },
    pass(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) break;
        now = Math.max(now, next.at); timers.delete(next); next.run();
      }
      now = end;
    },
  };
}
const answer = (page: { questions: string[]; hear(answer?: string): void }) => page.hear(page.questions.at(-1));
const four = (c: ReturnType<typeof computer>) => ['a', 'b', 'c', 'd'].map(name => c.page(name));

test('below the limit a session is taken at once and nobody is asked', () => {
  const c = computer(), a = c.page('a');
  assert.equal(c.seek('new').result, 'taken');
  assert.equal(a.questions.length, 0);
});

test('four that are gone: the new session waits for one round, the next ones not at all', () => {
  const c = computer(), pages = four(c), first = c.seek('first');
  assert.equal(first.result, 'waits');
  c.pass(9_999); assert.equal(first.result, 'waits');
  c.pass(1); assert.equal(first.result, 'taken');
  assert.equal(pages.filter(page => page.ended).length, 1, 'one for each new session');
  assert.equal(c.seek('second').result, 'taken');
  assert.equal(c.seek('third').result, 'taken');
  assert.deepEqual(pages.map(page => page.questions.length), [1, 1, 1, 1]);
  assert.equal(c.open.length, 4);
});

test('one that was heard just now is asked too, and the longest silent one goes first', () => {
  const c = computer(), [a, b, d, e] = four(c);
  c.pass(20_000); b.hear(); d.hear(); e.hear(); c.pass(1_000); a.hear();
  const seeker = c.seek('new');
  for (const page of [a, d, e]) assert.equal(page.questions.length, 1);
  answer(d); answer(e); assert.equal(seeker.result, 'waits');
  c.pass(10_000);
  assert.equal(seeker.result, 'taken'); assert.equal(b.ended, true); assert.equal(a.ended, false);
});

test('four that live: refused as soon as the last one has answered, and none of them ends', () => {
  const c = computer(), pages = four(c), seeker = c.seek('new');
  c.pass(300); for (const page of pages.slice(0, 3)) answer(page);
  assert.equal(seeker.result, 'waits');
  answer(pages[3]);
  assert.equal(seeker.result, 'refused'); assert.equal(c.names(), 'a b c d'); assert.equal(c.timers.size, 0);
  c.pass(60_000); assert.equal(c.names(), 'a b c d');
});

test('anything heard after the question counts, not only its answer', () => {
  const c = computer(), pages = four(c), seeker = c.seek('new');
  c.pass(9_900); for (const page of pages) page.hear();
  assert.equal(seeker.result, 'refused'); c.pass(60_000); assert.equal(c.names(), 'a b c d');
});

test('a living page on a slow line whose answer waits behind the output stays', () => {
  const c = computer(), [a, ...others] = four(c);
  a.life.sent(300 * KB);
  // Its sign of life overtakes the output: hearing it does not mean that the output has arrived.
  c.pass(1_000); a.hear();
  const seeker = c.seek('new'); for (const page of others) answer(page);
  c.pass(14_800); assert.equal(seeker.result, 'waits'); assert.equal(a.ended, false);
  answer(a); assert.equal(seeker.result, 'refused'); assert.equal(c.names(), 'a b c d');
});

test('output that has not even left this computer counts as well', () => {
  const c = computer(), [a, ...others] = four(c);
  a.queued = 100 * KB;
  c.seek('new'); for (const page of others) answer(page);
  c.pass(12_000); assert.equal(a.ended, false);
});

test('output that a slow line has carried by now does not protect a page that is gone', () => {
  const c = computer(), [a, ...others] = four(c);
  a.life.sent(300 * KB); c.pass(29_000); a.hear();
  const seeker = c.seek('new'); for (const page of others) answer(page);
  c.pass(10_000); assert.equal(seeker.result, 'taken'); assert.equal(a.ended, true);
});

test('the answer to a question tells that the output before it has arrived', () => {
  const c = computer(), [a, ...others] = four(c);
  a.life.sent(300 * KB); c.seek('new'); for (const page of others) answer(page); answer(a);
  c.pass(10_000);
  const seeker = c.seek('again'); for (const page of others) answer(page);
  c.pass(10_000); assert.equal(seeker.result, 'taken'); assert.equal(a.ended, true);
});

test('a sign of life that is not the answer does not tell that the output has arrived', () => {
  const c = computer(), [a, ...others] = four(c);
  a.life.sent(300 * KB); c.seek('first'); for (const page of [a, ...others]) page.hear();
  const seeker = c.seek('second'); for (const page of others) answer(page);
  c.pass(12_000); assert.equal(seeker.result, 'waits'); assert.equal(a.ended, false);
});

test('one that has not answered yet is not asked again in a later round: its silence goes on', () => {
  const c = computer(), [a, ...others] = four(c);
  a.life.sent(400 * KB); c.seek('first'); for (const page of others) answer(page); c.pass(20_000);
  const seeker = c.seek('second'); for (const page of others) answer(page);
  assert.equal(a.questions.length, 1); assert.deepEqual(others.map(page => page.questions.length), [2, 2, 2]);
  c.pass(15_000); assert.equal(seeker.result, 'taken'); assert.equal(a.ended, true);
});

test('gone with much output on its way: the first new session is refused in its time, a later one is taken at once', () => {
  const c = computer(), [a, ...others] = four(c);
  a.life.sent(400 * KB);
  const first = c.seek('first'); for (const page of others) answer(page);
  c.pass(17_999); assert.equal(first.result, 'waits'); c.pass(1); assert.equal(first.result, 'refused');
  for (const page of others) page.hear();
  c.pass(17_000);
  const second = c.seek('second');
  assert.equal(second.result, 'taken'); assert.equal(a.ended, true); assert.equal(a.questions.length, 1);
  assert.deepEqual(others.map(page => page.questions.length), [1, 1, 1], 'no second round');
});

test('two new sessions share one round and take only the places of silent ones', () => {
  const c = computer(), [a, b, d, e] = four(c), first = c.seek('first');
  c.pass(3_000); answer(d); answer(e);
  const second = c.seek('second'), third = c.seek('third');
  assert.deepEqual([a, b, d, e].map(page => page.questions.length), [1, 1, 1, 1]);
  c.pass(7_000);
  assert.deepEqual([first.result, second.result, third.result], ['taken', 'taken', 'refused']);
  assert.equal(c.names(), 'c d first second');
});

test('the round goes on when the one that began it has left', () => {
  const c = computer(); four(c);
  const first = c.seek('first'); c.pass(4_000);
  const second = c.seek('second'); first.leave(); c.pass(6_000);
  assert.equal(first.result, 'waits'); assert.equal(second.result, 'taken');
});

test('all have left: the silence is still known to the next one', () => {
  const c = computer(), pages = four(c); c.seek('first').leave(); assert.equal(c.timers.size, 0);
  c.pass(12_000); assert.equal(c.seek('second').result, 'taken');
  assert.deepEqual(pages.map(page => page.questions.length), [1, 1, 1, 1]);
});

test('a silent one that speaks again before its place is needed keeps it', () => {
  const c = computer(), pages = four(c); c.seek('first').leave(); c.pass(12_000);
  for (const page of pages) page.hear();
  const seeker = c.seek('second'); assert.equal(seeker.result, 'waits');
  for (const page of pages) answer(page);
  assert.equal(seeker.result, 'refused'); assert.equal(c.names(), 'a b c d');
});

test('a place that becomes free during the round is taken at once', () => {
  const c = computer(), pages = four(c), seeker = c.seek('new'); pages[2].bye();
  assert.equal(seeker.result, 'taken'); assert.equal(c.names(), 'a b d new'); assert.equal(c.timers.size, 0);
});

test('this computer stood still: answers may wait unread, so all are asked once more', () => {
  const c = computer(), pages = four(c), seeker = c.seek('new', { wait: 60_000 });
  c.stoodStill(15_000);
  assert.equal(seeker.result, 'waits'); assert.deepEqual(pages.map(page => page.questions.length), [2, 2, 2, 2]);
  for (const page of pages.slice(1)) answer(page);
  c.pass(10_000); assert.equal(seeker.result, 'taken'); assert.equal(pages[0].ended, true);
});

test('a computer that keeps standing still lets nobody go', () => {
  const c = computer(); four(c); const seeker = c.seek('new', { wait: 60_000 });
  c.stoodStill(15_000); c.stoodStill(15_000);
  assert.equal(seeker.result, 'refused'); assert.equal(c.names(), 'a b c d');
});

test('silence from before a stop proves nothing to a later session', () => {
  const c = computer(), pages = four(c); c.seek('first').leave(); c.pass(12_000); c.stoodStill(5_000);
  const seeker = c.seek('second'); assert.equal(seeker.result, 'waits');
  for (const page of pages) answer(page);
  assert.equal(seeker.result, 'refused');
});

test('nobody is let go for a session that may not come in any more', () => {
  const c = computer(), pages = four(c), seeker = c.seek('new'); seeker.usable = false; c.pass(10_000);
  assert.equal(seeker.result, 'refused'); assert.equal(pages.some(page => page.ended), false);
});

test('devices never touch each other', () => {
  const c = computer(), mine = four(c), other = ['x', 'y', 'z', 'w'].map(name => c.page(name, { device: 'tablet' }));
  assert.equal(c.seek('new').result, 'waits'); c.pass(20_000);
  assert.equal(mine.filter(page => page.ended).length, 1);
  assert.equal(other.some(page => page.ended || page.questions.length), false);
});

test('a direct connection: an offer is not made to wait, a later one finds the silent direct one gone', () => {
  const c = computer(), relay = c.page('relay'), one = c.page('one', { direct: true }), two = c.page('two', { direct: true });
  assert.equal(c.places.freeDirect('phone'), false);
  assert.equal(c.places.freeDirect('phone'), false);
  assert.deepEqual([relay, one, two].map(page => page.questions.length), [1, 1, 1]);
  answer(two); c.pass(10_000);
  assert.equal(c.places.freeDirect('phone'), true);
  assert.equal(c.names(), 'relay two', 'a silent relay session gives no room to a direct connection');
});

test('nothing is kept of a device that has left', () => {
  const c = computer(), pages = four(c); c.seek('new').leave();
  for (const page of pages) page.bye();
  assert.equal((c.places as unknown as { rounds: Map<string, unknown> }).rounds.size, 0);
});
