import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { InputWriters, MAX_WRITERS, WRITER_KEPT_MS } from './input-writers.js';

const W = 'writer-0123456789', S = 's1', DEVICE = 'device';
let typed: string[], accepts: boolean, start: number, now: number, writers: InputWriters;
beforeEach(() => {
  typed = []; accepts = true; start = 1; now = 0;
  writers = new InputWriters({ write: (_id, data) => { if (accepts) typed.push(data); return accepts; }, startOf: () => start, now: () => now });
});
const attach = (line: object, a: number, sent = 0, writer = W, device = DEVICE) => writers.attach(line, device, { sessionId: S, writer, a, sent });
const input = (line: object, n: number, data = String(n), writer = W) => writers.input(line, DEVICE, { sessionId: S, writer, n, data });
/** The page has read the refusal it got as this attach. */
const read = (line: object, a: number, writer = W) => writers.refusalRead(line, { kind: 'written', sessionId: S, writer, a, n: 0 });
const answer = (a: number, n: number) => ({ kind: 'written', sessionId: S, writer: W, a, n });
const unknown = (a: number) => ({ kind: 'written', sessionId: S, writer: W, a, n: 0, unknown: true });

test('a new connection learns what was written, and goes on behind it', () => {
  const one = {}, two = {};
  assert.deepEqual(attach(one, 1), answer(1, 0));
  for (const n of [1, 2, 3]) assert.equal(input(one, n), undefined);
  assert.deepEqual(attach(two, 2, 5), answer(2, 3));
  assert.equal(input(two, 4), undefined);
  assert.deepEqual(typed, ['1', '2', '3', '4']);
});

test('the attach fences the old connection off: what it still delivers goes nowhere, without an answer', () => {
  const one = {}, two = {}; attach(one, 1); input(one, 1); attach(two, 2, 3);
  assert.equal(input(one, 2, 'late'), undefined); input(two, 2, 'again');
  assert.deepEqual(typed, ['1', 'again']);
});

test('a late attach of the old connection does not take the fence back', () => {
  const one = {}, two = {}; attach(two, 2); assert.equal(attach(one, 1), undefined); assert.equal(attach(one, 2), undefined);
  assert.equal(input(one, 1, 'late'), undefined); input(two, 1, 'right'); assert.deepEqual(typed, ['right']);
});

test('refused input closes the writer until the next attach and is reported once', () => {
  const one = {}; attach(one, 1); input(one, 1); accepts = false;
  assert.deepEqual(input(one, 2), answer(1, 1)); accepts = true;
  assert.equal(input(one, 3), undefined); assert.equal(input(one, 2), undefined); assert.deepEqual(typed, ['1']);
  assert.deepEqual(attach(one, 2, 3), answer(2, 1)); input(one, 2); assert.deepEqual(typed, ['1', '2']);
});

test('a number that is not the next one is refused, before and behind', () => {
  const one = {}; attach(one, 1); input(one, 1);
  assert.deepEqual(input(one, 3), answer(1, 1)); attach(one, 2);
  assert.deepEqual(input(one, 1), answer(2, 1)); assert.deepEqual(typed, ['1']);
});

test('says that it does not know a writer that has sent before, and takes nothing for it', () => {
  const one = {}; assert.deepEqual(attach(one, 4, 3), unknown(4));
  assert.equal(input(one, 4), undefined); assert.deepEqual(typed, []);
});

test('an older connection that brings its first attach only after that answer writes nothing any more', () => {
  const one = {}, two = {}, three = {}; assert.deepEqual(attach(two, 2, 1), unknown(2));
  assert.equal(attach(one, 1), undefined); assert.equal(input(one, 1), undefined); assert.equal(input(two, 2), undefined); assert.deepEqual(typed, []);
  assert.deepEqual(attach(three, 3, 1), unknown(3)); assert.equal(input(three, 1), undefined); assert.deepEqual(typed, []); // the answer did not reach the page
});

test('a page is told once that another program was started, and what it still sends for the one before goes nowhere', () => {
  const one = {}, two = {}; attach(one, 1); input(one, 1);
  assert.equal(writers.startedAnew(one, S), undefined); start = 2;
  assert.deepEqual(writers.startedAnew(one, S), answer(1, 1)); assert.equal(writers.startedAnew(one, S), undefined);
  assert.equal(input(one, 2, 'for the one before'), undefined); assert.deepEqual(typed, ['1']);
  assert.equal(writers.startedAnew(two, S), undefined); // never attached with a number
  read(one, 1); assert.deepEqual(attach(one, 2, 2), answer(2, 1)); assert.equal(input(one, 2, 'for the new one'), undefined); assert.deepEqual(typed, ['1', 'for the new one']);
});

test('after that only the same connection goes on, and only with the program it was told about', () => {
  const one = {}, two = {}; attach(one, 1); input(one, 1); start = 2; writers.startedAnew(one, S); read(one, 1);
  assert.deepEqual(attach(two, 2, 2), unknown(2));
  const other = 'writer-of-another-page', three = {}; attach(three, 1, 0, other); input(three, 1, 'x', other); start = 3; writers.startedAnew(three, S); read(three, 1, other); start = 4;
  assert.deepEqual(attach(three, 2, 1, other), { ...unknown(2), writer: other });
});

test('input refused because of a new program is counted the same way', () => {
  const one = {}; attach(one, 1); input(one, 1); start = 2; assert.deepEqual(input(one, 2), answer(1, 1)); read(one, 1);
  assert.deepEqual(attach(one, 2, 2), answer(2, 1)); input(one, 2, 'again'); assert.deepEqual(typed, ['1', 'again']);
});

test('an attach that crossed the news of another program is not its answer, and what follows goes nowhere', () => {
  const one = {}; attach(one, 1); input(one, 1); start = 2; writers.startedAnew(one, S);
  assert.deepEqual(attach(one, 2, 1), unknown(2)); read(one, 1); assert.equal(input(one, 2, 'for the one before'), undefined); assert.deepEqual(typed, ['1']);
  const two = {}, other = 'writer-of-another-page'; attach(two, 1, 0, other); input(two, 1, 'x', other); attach(two, 2, 1, other); start = 3; writers.startedAnew(two, S);
  read(two, 1, other); assert.deepEqual(attach(two, 3, 1, other), { ...unknown(3), writer: other }); // only an earlier refusal was read
});

test('a page that has left the terminal, or was refused already, is not told of a new program', () => {
  const one = {}; attach(one, 1); start = 2; writers.detach(one, S); assert.equal(writers.startedAnew(one, S), undefined);
  start = 1; const two = {}, other = 'writer-of-another-page'; attach(two, 1, 0, other); start = 2; input(two, 1, 'x', other); assert.equal(writers.startedAnew(two, S), undefined);
});

test('a terminal started anew before anything was sent is simply taken', () => {
  attach({}, 1); start = 2; const two = {}; assert.deepEqual(attach(two, 2), answer(2, 0)); assert.equal(input(two, 1), undefined); assert.deepEqual(typed, ['1']);
});

test('a terminal started anew under the same id is another one', () => {
  const one = {}, two = {}; attach(one, 1); input(one, 1); start = 2;
  assert.deepEqual(input(one, 2), answer(1, 1)); assert.deepEqual(attach(two, 2, 2), unknown(2)); assert.deepEqual(typed, ['1']);
});

test('another device has nothing to do with a writer, even with its id', () => {
  const one = {}, other = {}; attach(one, 1); input(one, 1);
  assert.deepEqual(attach(other, 9, 0, W, 'other'), answer(9, 0)); input(one, 2); assert.deepEqual(typed, ['1', '2']);
});

test('a connection that numbered its input cannot go on without numbers, until it attaches without a writer', () => {
  const one = {}, two = {}; attach(one, 1); attach(two, 2);
  writers.input(one, DEVICE, { sessionId: S, data: 'late' }); assert.deepEqual(typed, []);
  assert.equal(writers.attach(one, DEVICE, { sessionId: S }), undefined); writers.input(one, DEVICE, { sessionId: S, data: 'plain' });
  assert.deepEqual(typed, ['plain']);
});

test('input of an older page goes through as before', () => {
  assert.equal(writers.input({}, DEVICE, { sessionId: S, data: 'x' }), undefined); assert.deepEqual(typed, ['x']);
});

test('forgets a writer some time after its connection, never one that is connected', () => {
  const one = {}, two = {}; attach(one, 1); input(one, 1); now = 10 * WRITER_KEPT_MS;
  attach(two, 1, 0, 'writer-another-one'); input(one, 2); assert.deepEqual(typed, ['1', '2']);
  writers.end(one); now += WRITER_KEPT_MS; attach(two, 2, 0, 'writer-another-one');
  assert.deepEqual(attach({}, 2, 2), unknown(2));
});

test('keeps a limited number: the one unused for longest goes, open ones stay', () => {
  const open = Array.from({ length: MAX_WRITERS }, () => ({})); open.forEach((line, i) => attach(line, 1, 0, `writer-number-${i}-x`));
  input(open[0], 1, 'a', 'writer-number-0-x'); assert.equal(attach({}, 1, 0)?.unknown, true);
  now = 1; writers.end(open[1]); now = 2; writers.end(open[2]); assert.deepEqual(attach({}, 1, 0), answer(1, 0));
  assert.equal(attach({}, 2, 1, 'writer-number-1-x')?.unknown, true);
  input(open[0], 2, 'b', 'writer-number-0-x'); assert.deepEqual(typed, ['a', 'b']);
});

test('a detach lets go of the writer, but not one of another connection', () => {
  const one = {}, two = {}; attach(one, 1); writers.detach(one, S); input(one, 1, 'late'); attach(two, 2); writers.detach(one, S); input(two, 1);
  assert.deepEqual(typed, ['1']);
});

test('takes no malformed ids and numbers', () => {
  const bad = [{ writer: 'short', a: 1, sent: 0 }, { writer: 'x'.repeat(65), a: 1, sent: 0 }, { writer: 'with space 0123456', a: 1, sent: 0 }, { writer: 7, a: 1, sent: 0 }, { writer: W, a: 0, sent: 0 }, { writer: W, a: 1.5, sent: 0 }, { writer: W, a: 1, sent: -1 }, { writer: W, a: 2 ** 60, sent: 0 }, { sessionId: 's'.repeat(201), writer: W, a: 1, sent: 0 }];
  for (const x of bad) assert.equal(writers.attach({}, DEVICE, { sessionId: S, ...x } as never), undefined);
  const one = {}; attach(one, 1); for (const n of [0, -1, 1.5, '1', null]) writers.input(one, DEVICE, { sessionId: S, writer: W, n, data: 'x' } as never);
  assert.deepEqual(typed, []);
});

test('writers that were answered as unknown make room: they never fill the places of a connection that stays', () => {
  const line = {};
  for (let i = 0; i <= MAX_WRITERS; i++) assert.equal(attach(line, 1, 1, `writer-number-${i}-x`)?.unknown, true);
  assert.deepEqual(attach(line, 1, 0), answer(1, 0));
});

test('output carries what the writer that attached last on this connection has written', () => {
  const one = {}, two = {}, second = 'writer-abcdefghij'; const on = (line: object) => writers.writtenOn(line, S);
  assert.deepEqual(on(one), {}); attach(one, 1); assert.deepEqual(on(one), {}); input(one, 1); input(one, 2); assert.deepEqual(on(one), { n: 2 });
  assert.deepEqual(writers.writtenOn(one, 'other'), {}); assert.deepEqual(on(two), {});
  accepts = false; input(one, 3); assert.deepEqual(on(one), { n: 2 }); accepts = true;
  // A new writer without a detach: the old one still has the same connection.
  attach(one, 1, 0, second); assert.deepEqual(on(one), {}); writers.input(one, DEVICE, { sessionId: S, writer: second, n: 1, data: 'x' }); assert.deepEqual(on(one), { n: 1 });
  attach(two, 1, 0, 'writer-of-another'); assert.deepEqual(on(two), {}); assert.deepEqual(on(one), { n: 1 });
  writers.detach(one, S); assert.deepEqual(on(one), {});
});

test('output carries nothing for a page that numbers nothing, for an unknown writer, and after the end', () => {
  const one = {}, two = {}; attach(one, 1); input(one, 1); writers.attach(one, DEVICE, { sessionId: S }); assert.deepEqual(writers.writtenOn(one, S), {});
  attach(one, 5, 4, 'writer-not-known-x'); assert.deepEqual(writers.writtenOn(one, S), {});
  attach(two, 1, 0, 'writer-two-012345'); writers.input(two, DEVICE, { sessionId: S, writer: 'writer-two-012345', n: 1, data: 'x' }); writers.end(two); assert.deepEqual(writers.writtenOn(two, S), {});
});

test('a letter whose terminal fails is refused by its number, and nothing behind it arrives', () => {
  let fails = false; const line = {};
  writers = new InputWriters({ write: (_id, data) => { if (fails) throw new Error('gone'); typed.push(data); return true; }, startOf: () => start, now: () => now });
  attach(line, 1); input(line, 1); fails = true;
  assert.deepEqual(input(line, 2), answer(1, 1)); fails = false;
  assert.equal(input(line, 3), undefined); assert.deepEqual(typed, ['1']);
});
