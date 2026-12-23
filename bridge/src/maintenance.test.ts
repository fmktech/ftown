import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maintenanceTasks } from './maintenance.js';

test('each task runs on every tick unless it is still running; a slow or failing one holds up no other', { timeout: 60_000 }, async t => {
  const errors = t.mock.method(console, 'error', () => {}).mock;
  const slow: (() => void)[] = [];
  let quick = 0;
  const { tick, running } = maintenanceTasks({
    'check waiting questions': () => new Promise<void>(resolve => { slow.push(resolve); }),
    'refresh project boards': async () => { quick++; throw new Error('disk'); },
  });
  tick();
  await new Promise<void>(resolve => { setImmediate(resolve); });
  tick();
  assert.deepEqual([slow.length, quick, running().length], [1, 2, 2]);
  slow[0]();
  await Promise.all(running());
  assert.equal(running().length, 0);
  assert.deepEqual(errors.calls.map(call => call.arguments[0]), ['[Bridge] Could not refresh project boards', '[Bridge] Could not refresh project boards']);
  tick();
  assert.equal(slow.length, 2);
  slow[1]();
  await Promise.all(running());
});
