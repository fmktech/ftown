import { it } from 'node:test';
import assert from 'node:assert/strict';
import { AT_MOST, MessageRoom, PER_SECOND } from './message-room.js';

it('takes many messages at once, then a steady number, and says when a screen can go', () => {
  let now = 0; const room = new MessageRoom(() => now);
  for (let i = 0; i < AT_MOST; i++) { assert.equal(room.used, false); room.sent(); }
  assert.equal(room.used, true);
  assert.equal(room.screenIn, Math.ceil(20 / PER_SECOND * 1000));
  now = room.screenIn; assert.equal(room.screenIn, 0); assert.equal(room.used, false);
  // Messages that go in any case are made up for, but not for long.
  for (let i = 0; i < 10_000; i++) room.sent();
  const wait = room.screenIn; assert.ok(wait > 2_000 && wait < 2_200, String(wait));
  now += 3_600_000; for (let i = 0; i < AT_MOST; i++) room.sent();
  assert.equal(room.used, true); // a long pause does not add up
});
