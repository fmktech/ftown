import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { brokerAnswerWithinMs, brokerFetch, BrokerCooldownError, endBrokerPause, MAX_BROKER_COOLDOWN_MS, resetBrokerGates } from './broker-gate.js';

beforeEach(resetBrokerGates);
const url = 'https://broker.example/api';
const status = (code: number) => async () => new Response(null, { status: code });

test('an hour-long outage costs a process a few probes however many callers retry', async t => {
  // The delays are spread at random: otherwise the last one may end in the very second the test looks.
  t.mock.method(Math, 'random', () => 0.5);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  let calls = 0;
  const down = async () => { calls++; return new Response(null, { status: 503 }); };
  for (let second = 0; second < 3600; second++) {
    await Promise.allSettled(Array.from({ length: 20 }, () => brokerFetch(url, {}, down)));
    t.mock.timers.tick(1000);
  }
  // The first burst was already in flight together; afterwards one request at a time tests the broker.
  assert.ok(calls - 20 >= 12 && calls - 20 <= 25, `${calls} calls`);
  await assert.rejects(brokerFetch(url, {}, down), BrokerCooldownError);
  t.mock.timers.tick(MAX_BROKER_COOLDOWN_MS * 1.2);
  assert.equal((await brokerFetch(url, {}, status(200))).status, 200);
  // Recovered: nothing waits, and the next failure starts from the short delay again.
  await Promise.all(Array.from({ length: 5 }, () => brokerFetch(url, {}, status(200))));
  await brokerFetch(url, {}, status(500));
  t.mock.timers.tick(6_001);
  assert.equal((await brokerFetch(url, {}, status(200))).status, 200);
});

test('refusals and being offline do not start a cool-down; rate limits and timeouts do', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  for (const code of [400, 401, 409, 413]) await brokerFetch(url, {}, status(code));
  await assert.rejects(brokerFetch(url, {}, async () => { throw new TypeError('fetch failed'); }), /fetch failed/);
  await brokerFetch(url, {}, status(429));
  t.mock.timers.tick(47_000);
  await assert.rejects(brokerFetch(url, {}, status(200)), BrokerCooldownError);
  await brokerFetch('https://other.example/api', {}, status(200));
  t.mock.timers.tick(30_000);
  await brokerFetch(url, {}, status(200));
  await assert.rejects(brokerFetch(url, {}, async () => { throw new DOMException('late', 'TimeoutError'); }), /late/);
  await assert.rejects(brokerFetch(url, {}, status(200)), BrokerCooldownError);
});

test('only one request tests a broker whose cool-down ended, and an abandoned test does not block it for long', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  await brokerFetch(url, {}, status(503));
  t.mock.timers.tick(6_001);
  const answer = Promise.withResolvers<Response>();
  const probe = brokerFetch(url, {}, () => answer.promise);
  await assert.rejects(brokerFetch(url, {}, status(200)), BrokerCooldownError);
  answer.reject(new DOMException('gone', 'AbortError'));
  await assert.rejects(probe, /gone/);
  t.mock.timers.tick(5_001);
  assert.equal((await brokerFetch(url, {}, status(200))).status, 200);
});

test('after too many requests the caller waits as long as the broker says, a minute at most', async t => {
  const limited = (after: string) => async () => new Response('{}', { status: 429, headers: { 'Retry-After': after } });
  const open = async (after: string) => {
    resetBrokerGates();
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
    await brokerFetch(url, {}, limited(after));
    let seconds = 0;
    for (; ; seconds++) {
      try { await brokerFetch(url, {}, status(200)); break; }
      catch (error) { assert.ok(error instanceof BrokerCooldownError); t.mock.timers.tick(1000); }
    }
    t.mock.timers.reset();
    return seconds;
  };
  const short = await open('20');
  assert.ok(short >= 20 && short <= 22, String(short));
  for (const odd of ['86400', '0', '-5', 'Fri, 25 Dec 2026 12:00:00 GMT', '']) {
    const seconds = await open(odd);
    assert.ok(seconds >= 60 && seconds <= 66, `${odd}: ${seconds}`);
  }
});

const late = async () => { throw new DOMException('late', 'TimeoutError'); };
/** Fails so often, each time as soon as it may, that the next pause is the longest. */
async function longPause(t: { mock: { timers: { tick(ms: number): void } } }, ...answers: (() => Promise<Response>)[]) {
  for (let n = 0; n < 8; n++) {
    await brokerFetch(url, {}, answers[n % answers.length]).catch(() => {});
    if (n < 7) t.mock.timers.tick(MAX_BROKER_COOLDOWN_MS * 1.2);
  }
  await assert.rejects(brokerFetch(url, {}, status(200)), BrokerCooldownError);
}

test('a pause from requests without any answer can be ended: one request goes first, the others wait for its result', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  assert.equal(endBrokerPause(url), 0); // nothing to end
  await longPause(t, late);
  assert.equal(endBrokerPause(url), 0);
  const answer = Promise.withResolvers<Response>(), sent: number[] = [];
  const all = [0, 1, 2].map(n => brokerFetch(url, {}, async () => { sent.push(n); return n ? new Response() : answer.promise; }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, [0]);
  answer.resolve(new Response());
  assert.deepEqual((await Promise.all(all)).map(response => response.status), [200, 200, 200]);
  assert.deepEqual(sent, [0, 1, 2]);
});

test('when the first request after an early end fails too, the pause is long again and the others were not sent', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  await longPause(t, late); endBrokerPause(url);
  const answer = Promise.withResolvers<Response>(), other = t.mock.fn(status(200));
  const first = brokerFetch(url, {}, () => answer.promise), second = brokerFetch(url, {}, other);
  const refused = assert.rejects(second, (error: BrokerCooldownError) => error instanceof BrokerCooldownError && error.retryAt - Date.now() >= MAX_BROKER_COOLDOWN_MS * 0.8);
  answer.reject(new DOMException('late', 'TimeoutError'));
  await assert.rejects(first, /late/); await refused;
  assert.equal(other.mock.callCount(), 0);
  // Not a second time within a minute.
  const wait = endBrokerPause(url);
  assert.ok(wait > 59_000 && wait <= 60_000, String(wait));
  await assert.rejects(brokerFetch(url, {}, other), BrokerCooldownError);
  t.mock.timers.tick(wait);
  assert.equal(endBrokerPause(url), 0);
  assert.equal((await brokerFetch(url, {}, other)).status, 200);
});

test('a server that answered with an error or a limit keeps its pause, also when other requests got no answer', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  for (const answers of [[status(503)], [status(429)], [late, status(503)], [status(503), late]]) {
    resetBrokerGates();
    await longPause(t, ...answers);
    assert.equal(endBrokerPause(url), 0);
    await assert.rejects(brokerFetch(url, {}, status(200)), BrokerCooldownError);
  }
  // A success forgets it.
  t.mock.timers.tick(MAX_BROKER_COOLDOWN_MS * 1.2); await brokerFetch(url, {}, status(200));
  await longPause(t, late); endBrokerPause(url);
  assert.equal((await brokerFetch(url, {}, status(200))).status, 200);
});

test('who waits for the first request and is ended meanwhile does not count as a failure of the server', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  await longPause(t, late); endBrokerPause(url);
  const answer = Promise.withResolvers<Response>(), first = brokerFetch(url, {}, () => answer.promise);
  const left = new AbortController(), slow = new AbortController();
  const gone = assert.rejects(brokerFetch(url, { signal: left.signal }, status(200)), /left/), tooLate = assert.rejects(brokerFetch(url, { signal: slow.signal }, status(200)), BrokerCooldownError);
  left.abort(new Error('left')); slow.abort(new DOMException('late', 'TimeoutError'));
  await gone; await tooLate;
  answer.resolve(new Response()); await first;
  assert.equal((await brokerFetch(url, {}, status(200))).status, 200);
});

test('a request from the outage that ends without an answer after the signal brings no pause back; one that is answered with a limit does', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  for (const limited of [false, true]) {
    resetBrokerGates(); await longPause(t, late); t.mock.timers.tick(MAX_BROKER_COOLDOWN_MS * 1.2);
    const old = Promise.withResolvers<Response>(), fresh = Promise.withResolvers<Response>();
    const before = brokerFetch(url, {}, () => old.promise); // sent into the outage
    endBrokerPause(url);
    const first = brokerFetch(url, {}, () => fresh.promise), second = brokerFetch(url, {}, status(200));
    second.catch(() => {});
    if (limited) old.resolve(new Response(null, { status: 429 })); else old.reject(new DOMException('late', 'TimeoutError'));
    await before.catch(() => {});
    fresh.resolve(new Response()); await first;
    if (limited) await assert.rejects(second, BrokerCooldownError); else assert.equal((await second).status, 200);
  }
});

test('a pause that is over when the signal comes: the others still wait for the first request; one that ends soon is not waited for longer', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  await longPause(t, late); t.mock.timers.tick(MAX_BROKER_COOLDOWN_MS * 1.2);
  assert.equal(endBrokerPause(url), 0);
  const both = [brokerFetch(url, {}, status(200)), brokerFetch(url, {}, status(200))];
  assert.deepEqual((await Promise.all(both)).map(response => response.status), [200, 200]);
  await brokerFetch(url, {}, late).catch(() => {}); assert.equal(endBrokerPause(url), 0);
  resetBrokerGates(); await brokerFetch(url, {}, late).catch(() => {}); endBrokerPause(url);
  await brokerFetch(url, {}, late).catch(() => {}); // the second pause: 8 to 12 s
  const wait = endBrokerPause(url); assert.ok(wait > 0 && wait <= 12_000, String(wait));
});

test('a permission that runs out of time gets more time at once; only the longer try counts as a failure', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  let now = 0; t.mock.method(performance, 'now', () => now);
  const answers = (ms: number) => async () => { now += ms; return new Response(); };
  const permit = (fetcher: () => Promise<Response>) => brokerFetch(url, {}, fetcher, true);
  assert.equal(brokerAnswerWithinMs(url), 10_000);
  // Two at the same time are one.
  await Promise.all([assert.rejects(permit(late), /late/), assert.rejects(permit(late), /late/)]);
  assert.equal(brokerAnswerWithinMs(url), 20_000);
  await assert.rejects(permit(late), /late/);
  await assert.rejects(permit(answers(1)), BrokerCooldownError); // now it does count
  t.mock.timers.tick(6_001);
  await permit(answers(12_000)); assert.equal(brokerAnswerWithinMs(url), 20_000); // still a far line
  await permit(answers(400)); assert.equal(brokerAnswerWithinMs(url), 10_000);
  // Everything else begins its pause with the first one, as before.
  await assert.rejects(brokerFetch(url, {}, late), /late/);
  await assert.rejects(permit(answers(1)), BrokerCooldownError); assert.equal(brokerAnswerWithinMs(url), 10_000);
});

test('a server that answers nothing gets one more request than before, then the pauses grow', async t => {
  t.mock.method(Math, 'random', () => 0.5);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  let calls = 0; const dead = async () => { calls++; throw new DOMException('late', 'TimeoutError'); };
  const count = async (patient: boolean) => {
    resetBrokerGates(); calls = 0;
    for (let second = 0; second < 3600; second++) { await brokerFetch(url, {}, dead, patient).catch(() => {}); t.mock.timers.tick(1000); }
    return calls;
  };
  const before = await count(false); assert.equal(await count(true), before + 1);
});

test('three that ask a server without an answer: never two requests at once after the first ones', async t => {
  t.mock.method(Math, 'random', () => 0.5);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000_000_000 });
  t.mock.method(performance, 'now', () => Date.now());
  let calls = 0, now = 0, most = 0; const first = 6; // each its usual try and the longer one
  const dead = (ms: number) => () => new Promise<Response>((_resolve, reject) => {
    calls++; now++; if (calls > first) most = Math.max(most, now);
    setTimeout(() => { now--; reject(new DOMException('late', 'TimeoutError')); }, ms);
  });
  const busy = [false, false, false];
  for (let second = 0; second < 3600; second++) {
    for (const [i, waiting] of busy.entries()) if (!waiting) { busy[i] = true; void brokerFetch(url, {}, dead(brokerAnswerWithinMs(url)), true).catch(() => {}).finally(() => { busy[i] = false; }); }
    t.mock.timers.tick(1000); for (let i = 0; i < 5; i++) await Promise.resolve();
  }
  assert.ok(calls <= 26, `${calls} calls in an hour`);
  assert.equal(most, 1);
});
