import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StopGate, StopWatch } from './own-stop.js';

function clocks() {
  const now = { wall: 1_800_000_000_000, monotonic: 5_000 };
  return { now, watch: new StopWatch({ wall: () => now.wall, monotonic: () => now.monotonic }) };
}

test('a stop is noticed at the next look, by either clock, and once', () => {
  const { now, watch } = clocks();
  now.wall += 500; now.monotonic += 500;
  assert.equal(watch.count(), 0);
  now.wall += 40_000; now.monotonic += 40_000;
  assert.equal(watch.count(), 1);
  assert.equal(watch.count(), 1);
  // The monotonic clock stands still during sleep on some systems.
  now.wall += 40_000; now.monotonic += 10;
  assert.equal(watch.count(), 2);
  now.wall += 10; now.monotonic += 40_000;
  assert.equal(watch.count(), 3);
});

test('short gaps and a wall clock that is set back are no stop', () => {
  const { now, watch } = clocks();
  now.wall += 3_000; now.monotonic += 3_000;
  assert.equal(watch.count(), 0);
  now.wall -= 3_600_000; now.monotonic += 500;
  assert.equal(watch.count(), 0);
  now.wall += 500; now.monotonic += 500;
  assert.equal(watch.count(), 0);
});

test('an answer to a question asked before the last stop releases nothing', () => {
  let stops = 0, asked = 0, ended = 0;
  const gate = new StopGate<string>({ stops: () => stops, ask: () => { asked++; }, giveUp: () => { ended++; } });
  assert.equal(gate.passes('a', 1), true);
  stops = 1;
  assert.equal(gate.passes('b', 1), false);
  assert.equal(gate.passes('c', 1), false);
  assert.equal(asked, 1);
  stops = 2;
  assert.deepEqual(gate.answered(), []);
  assert.equal(asked, 2);
  assert.deepEqual(gate.answered(), ['b', 'c']);
  assert.equal(gate.passes('d', 1), true);
  assert.equal(ended, 0);
});
