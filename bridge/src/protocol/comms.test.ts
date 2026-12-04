import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RequestRouteError, startPeerRequest } from './comms.js';

test('a queued read keeps one delivery budget across acquisition and a later dropped reply', async () => {
  let remaining = 80;
  const budgets: number[] = [];
  const owner = Promise.withResolvers<string>();
  const read = await startPeerRequest({
    readOnly: true,
    remainingMs: () => remaining,
    routes: [
      async budget => {
        budgets.push(budget);
        remaining = 50;
        throw new RequestRouteError('unsent', 'local socket closed before send');
      },
      async budget => { budgets.push(budget); return { answer: owner.promise }; },
      async budget => { budgets.push(budget); return { answer: Promise.resolve('owner reply') }; },
    ],
  });
  assert.deepEqual(budgets, [80, 50]);
  remaining = 12;
  owner.reject(new RequestRouteError('unconfirmed', 'gateway disconnected'));
  assert.equal(await read.answer, 'owner reply');
  assert.deepEqual(budgets, [80, 50, 12]);
});

test('expiry between the send and its lost reply prevents opening another route', async () => {
  let remaining = 10;
  const owner = Promise.withResolvers<string>();
  const lost = new RequestRouteError('unconfirmed', 'lost reply');
  const read = await startPeerRequest({
    readOnly: true,
    remainingMs: () => remaining,
    routes: [
      async () => ({ answer: owner.promise }),
      async () => assert.fail('deadline has expired'),
    ],
  });
  remaining = 0;
  owner.reject(lost);
  await assert.rejects(read.answer, error => error === lost);
});
