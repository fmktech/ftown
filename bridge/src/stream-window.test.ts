import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Fifo, Window } from './stream-window.js';

test('Fifo keeps order across head compaction', () => {
  const fifo = new Fifo<number>();
  for (let i = 0; i < 3000; i++) fifo.push(i);
  for (let i = 0; i < 1500; i++) assert.equal(fifo.shift(), i);
  assert.equal(fifo.length, 1500);
  assert.equal(fifo.peek(), 1500);
  for (let i = 3000; i < 3100; i++) fifo.push(i);
  for (let i = 1500; i < 3100; i++) assert.equal(fifo.shift(), i);
  assert.equal(fifo.length, 0);
  assert.equal(fifo.shift(), undefined);
  assert.equal(fifo.peek(), undefined);
});

test('Fifo clear empties it', () => {
  const fifo = new Fifo<string>();
  fifo.push('a');
  fifo.push('b');
  fifo.clear();
  assert.equal(fifo.length, 0);
  assert.equal(fifo.peek(), undefined);
});

test('Window refuses a frame beyond its byte limit', () => {
  const window = new Window(10, 100);
  assert.equal(window.fits(10), true);
  window.add(6);
  assert.equal(window.bytes, 6);
  assert.equal(window.fits(5), false);
  assert.equal(window.fits(4), true);
});

test('Window refuses a frame beyond its frame limit', () => {
  const window = new Window(1000, 2);
  window.add(1);
  assert.equal(window.fits(1), true);
  window.add(1);
  assert.equal(window.frames, 2);
  assert.equal(window.fits(1), false);
});

test('Window credit retires only the frames it fully covers', () => {
  const window = new Window(1000, 100);
  window.add(4);
  window.add(4);
  window.add(4);
  assert.equal(window.credit(5), true);
  assert.equal(window.credited, 5);
  assert.equal(window.frames, 2);
  assert.equal(window.bytes, 7);
  assert.equal(window.credit(3), true);
  assert.equal(window.credited, 8);
  assert.equal(window.frames, 1);
  assert.equal(window.bytes, 4);
});

test('Window refuses credit of 0, negative credit, or more than is outstanding', () => {
  const window = new Window(1000, 100);
  window.add(4);
  assert.equal(window.credit(0), false);
  assert.equal(window.credit(-1), false);
  assert.equal(window.credit(5), false);
  assert.equal(window.credited, 0);
  assert.equal(window.frames, 1);
  assert.equal(window.credit(4), true);
  assert.equal(window.credited, 4);
  assert.equal(window.frames, 0);
  assert.equal(window.credit(1), false);
});
