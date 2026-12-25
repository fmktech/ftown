import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { brokerFetch, BrokerCooldownError, MAX_BROKER_COOLDOWN_MS, resetBrokerGates } from './broker-gate.js';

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
