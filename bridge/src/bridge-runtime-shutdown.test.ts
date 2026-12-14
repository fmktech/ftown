import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundedStartupWait } from './bridge-runtime.js';

test('shutdown does not wait forever on startup work that never settles', async () => {
  const started = Date.now();
  await boundedStartupWait(new Promise<void>(() => {}), 50);
  assert.ok(Date.now() - started < 2_000);
});

test('shutdown waits for startup work that settles, including a rejection', async () => {
  let done = false;
  await boundedStartupWait(new Promise<void>((resolve) => setTimeout(() => { done = true; resolve(); }, 10)), 5_000);
  assert.equal(done, true);
  await boundedStartupWait(Promise.reject(new Error('x')), 5_000);
});
