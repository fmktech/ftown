import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PING_INTERVAL_MS } from './contract';
import { INPUT_PING_GAP_MS, InputConfirmation } from './input-confirmation';
import { PeerHeartbeat } from './peer-heartbeat';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** The real heartbeat with a computer that answers only when told to, in order. */
function connection() {
  const pings = vi.fn(), dead = vi.fn();
  const heartbeat = new PeerHeartbeat(pings, dead);
  const inputs = new InputConfirmation(onReply => heartbeat.ping(onReply));
  heartbeat.start();
  return { pings, dead, heartbeat, inputs, pong: () => heartbeat.onPong() };
}

it('confirms input with the answer to a ping sent after it, one ping at a time', async () => {
  const c = connection(), settled = vi.fn();
  await expect(c.inputs.settled()).resolves.toBe(true); // nothing typed
  c.inputs.sent(); c.inputs.sent();
  void c.inputs.settled().then(settled);
  expect(c.pings).toHaveBeenCalledTimes(1);
  c.pong(); await Promise.resolve(); // sent before the second input, so it says nothing about it
  expect(settled).not.toHaveBeenCalled();
  vi.advanceTimersByTime(INPUT_PING_GAP_MS); expect(c.pings).toHaveBeenCalledTimes(2);
  c.pong(); await Promise.resolve(); expect(settled.mock.calls).toEqual([[true]]);
  c.inputs.sent(); void c.inputs.settled().then(settled);
  c.inputs.end(); await Promise.resolve(); expect(settled.mock.calls).toEqual([[true], [false]]);
});

it('does not take the answer to an earlier heartbeat for its own, and lets a wake-up check succeed while the person types', async () => {
  const c = connection(), settled = vi.fn();
  vi.advanceTimersByTime(PING_INTERVAL_MS);
  c.inputs.sent(); void c.inputs.settled().then(settled);
  const alive = c.heartbeat.probe();
  c.pong(); await Promise.resolve(); expect(settled).not.toHaveBeenCalled();
  c.pong(); await Promise.resolve(); expect(settled).toHaveBeenCalledOnce();
  c.inputs.sent();
  c.pong(); await expect(alive).resolves.toBe(true);
});

it('stays far from the replay limit of 10,000 messages in 2 minutes while a key is held', () => {
  const c = connection();
  let keys = 0;
  c.pings.mockImplementation(() => { setTimeout(c.pong, 5); }); // a fast local connection
  for (let at = 0; at < 120_000; at += 15) { c.inputs.sent(); keys++; vi.advanceTimersByTime(15); }
  expect(keys + c.pings.mock.calls.length).toBeLessThan(9_000); // 66 keys per second, twice the usual repeat rate
  expect(c.dead).not.toHaveBeenCalled();
});
