import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import {
  decodeBase64Url, encodeBase64Url, MAX_RELAY_PAYLOAD_BYTES, MAX_RELAY_FRAMES_ON_THE_WAY, RELAY_FAST_SEND_WINDOW_BYTES, RELAY_SEND_WINDOW_BYTES, RelayConfirmationLate, RelayStreamMux, type RelayFrame, type RelayStream,
} from './relay-stream.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

/** One channel: each publish reaches every subscriber in order, including the publisher (as Centrifugo echoes it). */
function channel(options: { hold?: boolean } = {}) {
  const subscribers: RelayStreamMux[] = [];
  const log: RelayFrame[] = [];
  const held: (() => void)[] = [];
  const deliver = (frame: RelayFrame) => { log.push(frame); for (const mux of subscribers) mux.receive(JSON.parse(JSON.stringify(frame))); };
  const join = (accept?: (stream: RelayStream) => void, extra: Partial<ConstructorParameters<typeof RelayStreamMux>[0]> = {}) => {
    const mux = new RelayStreamMux({
      publish: frame => options.hold ? new Promise<void>(resolve => held.push(() => { deliver(frame); resolve(); }))
        : Promise.resolve().then(() => deliver(frame)),
      accept, ...extra,
    });
    subscribers.push(mux);
    return mux;
  };
  return { join, log, held, inject: (data: unknown) => { for (const mux of subscribers) mux.receive(data); } };
}

function collect(stream: RelayStream) {
  const chunks: Uint8Array[] = [];
  const closed = new Promise<Error | undefined>(resolve => stream.onClose(resolve));
  stream.onData(bytes => chunks.push(bytes));
  return { bytes: () => Buffer.concat(chunks), closed };
}

// In full frames.
const WINDOW = RELAY_SEND_WINDOW_BYTES / MAX_RELAY_PAYLOAD_BYTES, FAST_WINDOW = RELAY_FAST_SEND_WINDOW_BYTES / MAX_RELAY_PAYLOAD_BYTES;

test('base64url round-trips and rejects aliases', () => {
  for (const size of [0, 1, 2, 3, 16, 100]) {
    const bytes = randomBytes(size);
    assert.equal(encodeBase64Url(bytes), bytes.toString('base64url'));
    assert.deepEqual(Buffer.from(decodeBase64Url(bytes.toString('base64url'))!), bytes);
  }
  assert.equal(decodeBase64Url('AB'), null);
  assert.equal(decodeBase64Url('AA=='), null);
  assert.equal(decodeBase64Url('A'), null);
});

test('a 200 KiB write each way arrives intact, split into bounded frames, without echoes looping back', async () => {
  const ch = channel();
  let accepted!: ReturnType<typeof collect> & { stream: RelayStream };
  ch.join(stream => { accepted = { ...collect(stream), stream }; });
  const opener = ch.join();
  const stream = opener.open();
  const back = collect(stream);
  const forward = randomBytes(200 * 1024);
  const reverse = randomBytes(200 * 1024);
  await stream.write(forward);
  await tick();
  await accepted.stream.write(reverse);
  for (let i = 0; i < 20; i++) await tick();
  assert.deepEqual(accepted.bytes(), forward);
  assert.deepEqual(back.bytes(), reverse);
  const data = ch.log.filter(frame => frame.t === 'data');
  assert.ok(data.every(frame => decodeBase64Url(frame.p!)!.length <= MAX_RELAY_PAYLOAD_BYTES));
  assert.equal(data.length, 2 * Math.ceil(forward.length / MAX_RELAY_PAYLOAD_BYTES));
  stream.close();
  assert.equal(await accepted.closed, undefined);
  assert.equal(await back.closed, undefined);
});

test('a gap, a duplicate, malformed data or an oversized frame closes only that stream', async t => {
  for (const [name, mutate] of [
    ['gap', (frame: RelayFrame) => ({ ...frame, n: frame.n + 1 })],
    ['duplicate', (frame: RelayFrame) => ({ ...frame, n: frame.n - 1 })],
    ['oversized', (frame: RelayFrame) => ({ ...frame, p: encodeBase64Url(randomBytes(MAX_RELAY_PAYLOAD_BYTES + 1)) })],
    ['malformed', (frame: RelayFrame) => ({ ...frame, extra: 1 })],
  ] as const) {
    await t.test(name, async () => {
      const ch = channel();
      const inbound: ReturnType<typeof collect>[] = [];
      ch.join(stream => inbound.push(collect(stream)));
      const opener = ch.join();
      const victim = opener.open();
      const survivor = opener.open();
      await victim.write(Buffer.from('one'));
      await survivor.write(Buffer.from('a'));
      await tick();
      const last = ch.log.findLast(frame => frame.s === victim.id && frame.t === 'data')!;
      ch.inject(mutate({ ...last, n: last.n + 1 }));
      await survivor.write(Buffer.from('b'));
      await tick();
      const error = await inbound[0].closed;
      assert.ok(error instanceof Error);
      assert.deepEqual(inbound[1].bytes(), Buffer.from('ab'));
      assert.equal(inbound[0].bytes().toString(), 'one');
    });
  }
});

test('data for an unknown stream and unparseable publications are ignored', async () => {
  const ch = channel();
  let opened = 0;
  ch.join(() => { opened++; });
  ch.inject('{not json');
  ch.inject({ v: 1, s: encodeBase64Url(randomBytes(16)), d: 0, n: 3, t: 'data', p: 'AAAA' });
  ch.inject({ v: 1, s: encodeBase64Url(randomBytes(16)), d: 1, n: 0, t: 'open' });
  await tick();
  assert.equal(opened, 0);
});

test('write applies back-pressure once the window is full', async () => {
  const ch = channel({ hold: true });
  const opener = ch.join();
  const stream = opener.open();
  let done = false;
  const write = stream.write(randomBytes(MAX_RELAY_PAYLOAD_BYTES * (WINDOW + 2))).then(() => { done = true; });
  await tick();
  assert.equal(ch.held.length, 1 + WINDOW, 'the empty open frame and a full window');
  assert.equal(done, false);
  for (let i = 0; i < 3; i++) { ch.held.shift()!(); await tick(); await tick(); }
  await write;
  assert.equal(done, true);
  assert.equal(ch.held.length, WINDOW);
  stream.close();
});

test('concurrent streams stay independent and the inbound limit refuses extras', async () => {
  const ch = channel();
  const inbound: ReturnType<typeof collect>[] = [];
  ch.join(stream => inbound.push(collect(stream)), { maxInboundStreams: 2 });
  const opener = ch.join();
  const streams = [opener.open(), opener.open(), opener.open()];
  const outcomes = streams.map(stream => collect(stream));
  await Promise.all(streams.slice(0, 2).map((stream, index) => stream.write(Buffer.from(`stream-${index}`))));
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(inbound.length, 2);
  assert.deepEqual(inbound.map(entry => entry.bytes().toString()), ['stream-0', 'stream-1']);
  assert.match((await outcomes[2].closed)?.message ?? '', /refused to open another relay stream/);
});

test('a stream that is never accepted times out with an error', async () => {
  const ch = channel();
  const opener = ch.join(undefined, { openTimeoutMs: 20 });
  const outcome = collect(opener.open());
  assert.match(String((await outcome.closed)?.message), /not accepted/);
});

test('a listener subscribing after the first open receives one accepted stream and one application write', async () => {
  const ch = channel();
  let attempts = 0, accepted = 0;
  let reader: ReturnType<typeof collect>;
  const opener = ch.join(undefined, { openTimeoutMs: 20, publish: async frame => {
    if (frame.t === 'open' && ++attempts === 1) {
      ch.join(stream => { accepted++; reader = collect(stream); });
      return;
    }
    ch.inject(frame);
  } });
  const stream = await opener.openWhenReady();
  assert.equal(attempts, 2);
  assert.equal(accepted, 1);
  await stream.write(Buffer.from('ready'));
  await tick();
  assert.equal(reader!.bytes().toString(), 'ready');
  await stream.close();
});

/** Two parties; `answer` decides how each data frame of the opener is delivered and confirmed. */
async function pair(answer: (frame: RelayFrame, deliver: (frame: RelayFrame) => void) => Promise<void>) {
  const ch = channel();
  let received!: ReturnType<typeof collect>;
  let accepted = 0;
  const bridge = ch.join(stream => { accepted++; received = collect(stream); });
  const opener = ch.join(undefined, { publish: async frame => {
    if (frame.t === 'open') ch.inject(JSON.parse(JSON.stringify(frame)));
    else await answer(frame, value => bridge.receive(JSON.parse(JSON.stringify(value))));
  } });
  const stream = opener.open();
  await tick();
  let end: { error?: Error } | undefined;
  stream.onClose(error => { end = { error }; });
  return { ch, stream, received, streams: () => accepted, end: () => end };
}

test('late confirmations keep the stream and the data complete', async () => {
  let n = 0;
  // Every third confirmation comes in time, so there are never many late rounds in a row.
  const link = await pair(async (frame, deliver) => { deliver(frame); await tick(); if (++n % 3) throw new RelayConfirmationLate(); });
  const data = randomBytes(40 * MAX_RELAY_PAYLOAD_BYTES);
  await link.stream.write(data);
  await link.stream.close();
  assert.equal(await link.received.closed, undefined);
  assert.deepEqual(link.received.bytes(), data);
  assert.equal(link.streams(), 1);
});

test('a frame that arrives after its confirmation was given up is taken once', async () => {
  const waiting: (() => void)[] = [];
  const link = await pair(async (frame, deliver) => { waiting.push(() => deliver(frame)); if (frame.t === 'data') throw new RelayConfirmationLate(); });
  const data = randomBytes(3 * MAX_RELAY_PAYLOAD_BYTES);
  await link.stream.write(data);
  await tick();
  assert.equal(link.received.bytes().length, 0);
  assert.equal(link.end(), undefined);
  for (const deliver of waiting.splice(0)) deliver();
  assert.deepEqual(link.received.bytes(), data);
  await link.stream.write(new Uint8Array([1]));
  await tick();
  for (const deliver of waiting.splice(0)) deliver();
  assert.deepEqual(link.received.bytes(), Buffer.concat([data, Buffer.from([1])]));
});

test('a frame that is late because it was lost closes the stream at the next frame', async () => {
  let lost = false;
  const link = await pair(async (frame, deliver) => {
    if (frame.n === 2 && !lost) { lost = true; throw new RelayConfirmationLate(); }
    deliver(frame);
  });
  await link.stream.write(new Uint8Array([1]));
  await link.stream.write(new Uint8Array([2]));
  await tick();
  assert.equal(link.end(), undefined);
  await link.stream.write(new Uint8Array([3]));
  assert.match(String(await link.received.closed), /lost a stream frame/);
  assert.deepEqual(link.received.bytes(), Buffer.from([1]));
});

test('any other failure to publish still closes the stream at once', async () => {
  for (const error of [new Error('permission denied'), { code: 1, message: 'timeout' }, { code: 2, message: 'transport closed' }]) {
    const link = await pair(async frame => { if (frame.t === 'data') throw error; });
    await link.stream.write(new Uint8Array([1]));
    await tick();
    assert.match(String(link.end()?.error), /refused a stream frame/);
  }
});

/** A party whose frames all stay unanswered until the test says otherwise. Confirmations are late after 5 s, as in the client. */
async function silentRelay(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const sent: RelayFrame[] = [];
  const confirm = new Map<number, () => void>();
  const mux = new RelayStreamMux({ publish: frame => {
    if (frame.t !== 'data') return Promise.resolve();
    sent.push(frame);
    return new Promise<void>((resolve, reject) => { confirm.set(frame.n, resolve); setTimeout(() => reject(new RelayConfirmationLate()), 5_000); });
  } });
  const stream = mux.open();
  mux.receive({ v: 1, s: stream.id, d: 1, n: 0, t: 'open' });
  let end: { error?: Error } | undefined;
  stream.onClose(error => { end = { error }; });
  const pass = async (seconds: number) => { for (let i = 0; i < seconds; i++) { now += 1_000; t.mock.timers.tick(1_000); await tick(); } };
  await tick();
  return { mux, stream, sent, confirm, pass, end: () => end, write: (frames: number) => stream.write(new Uint8Array(frames * MAX_RELAY_PAYLOAD_BYTES)) };
}

test('late frames keep their place in the window; a relay that proves nothing for 30 s ends the stream', async t => {
  const link = await silentRelay(t);
  const write = assert.rejects(link.write(200));
  await tick();
  await link.pass(29);
  assert.equal(link.end(), undefined);
  assert.equal(link.sent.length, WINDOW);
  await link.pass(1);
  assert.match(String(link.end()?.error), /no longer confirms/);
  await write;
});

test('a returned frame frees its place and those before it, once', async t => {
  const link = await silentRelay(t);
  void link.write(200).catch(() => {});
  await link.pass(6);
  link.mux.receive(link.sent[2]);
  await tick();
  assert.equal(link.sent.length, WINDOW + 3);
  // The same frames again, by echo and by confirmation, free nothing more.
  link.mux.receive(link.sent[1]);
  link.mux.receiveEcho(link.sent[2]);
  await tick();
  assert.equal(link.sent.length, WINDOW + 3);
  link.confirm.get(link.sent[4].n)!();
  await tick();
  assert.equal(link.sent.length, WINDOW + 5);
});

test('any proof of delivery starts the 30 s again, and silence after it still ends the stream', async t => {
  const link = await silentRelay(t);
  void link.write(200).catch(() => {});
  for (let i = 0; i < 10; i++) { await link.pass(20); link.mux.receive(link.sent[i]); await tick(); }
  assert.equal(link.end(), undefined);
  await link.pass(31);
  assert.ok(link.end()?.error);
});

test('only a full frame behind a full window that returns fast widens the window, and a slow one narrows it', async t => {
  const link = await silentRelay(t);
  const answer = async () => { link.mux.receive(link.sent.at(-1)); await tick(); };
  // Typing returns fast on a slow line too.
  for (let i = 0; i < 6; i++) { void link.stream.write(new Uint8Array(1)); await tick(); }
  await answer();
  void link.write(200).catch(() => {});
  await tick();
  const waiting = () => link.sent.length - settled;
  let settled = link.sent.length - WINDOW;
  await link.pass(1);
  settled = link.sent.length; await answer();
  assert.equal(waiting(), WINDOW, 'one second is not fast');
  settled = link.sent.length; await answer();
  assert.equal(waiting(), FAST_WINDOW);
  await link.pass(3);
  settled = link.sent.length; await answer();
  assert.equal(waiting(), WINDOW);
});

test('the pieces of 16 KiB that the dashboard writes fill and widen the window like full frames', async t => {
  const link = await silentRelay(t);
  for (let i = 0; i < 200; i++) void link.stream.write(new Uint8Array(16 * 1024)).catch(() => {});
  await tick();
  assert.equal(link.sent.length, WINDOW * 3);
  link.mux.receive(link.sent.at(-1));
  await tick();
  assert.equal(link.sent.length, WINDOW * 3 + FAST_WINDOW * 3);
});

test('tiny frames are limited in number and do not widen the window', async t => {
  const link = await silentRelay(t);
  for (let i = 0; i < 200; i++) void link.stream.write(new Uint8Array(1)).catch(() => {});
  await tick();
  assert.equal(link.sent.length, MAX_RELAY_FRAMES_ON_THE_WAY);
  link.mux.receive(link.sent.at(-1));
  await tick();
  assert.equal(link.sent.length, 2 * MAX_RELAY_FRAMES_ON_THE_WAY);
  void link.write(20).catch(() => {});
  link.mux.receive(link.sent.at(-1)); await tick();
  link.mux.receive(link.sent.at(-1)); await tick();
  const small = link.sent.filter(frame => frame.p!.length < 10).length;
  assert.equal(small, 200);
  assert.equal(link.sent.length - small, WINDOW - 1, 'the last tiny frames still take a little of the window');
});

test('one single late frame with nothing after it is watched too, and settled by its echo', async t => {
  const link = await silentRelay(t);
  await link.write(1);
  await link.pass(20);
  link.mux.receive(link.sent[0]);
  await link.pass(120);
  assert.equal(link.end(), undefined);
  await link.write(1);
  await link.pass(30);
  assert.ok(link.end()?.error);
});

test('a relay that is slow but still returns the frames does not end the stream', async () => {
  for (const echo of ['receive', 'receiveEcho'] as const) {
    let received!: ReturnType<typeof collect>;
    const bridge = new RelayStreamMux({ publish: async frame => { opener.receive(frame); }, accept(stream) { received = collect(stream); } });
    const opener: RelayStreamMux = new RelayStreamMux({ publish: async frame => {
      bridge.receive(frame);
      opener[echo](frame);
      if (frame.t === 'data') { await tick(); throw new RelayConfirmationLate(); }
    } });
    const stream = await opener.openWhenReady();
    for (let i = 0; i < 20; i++) { await stream.write(new Uint8Array([i])); await tick(); await tick(); }
    assert.equal(received.bytes().length, 20);
    await stream.close();
    assert.equal(await received.closed, undefined);
  }
});

test('a party that only dials leaves the streams of others alone', async () => {
  const published: RelayFrame[] = [];
  const mux = new RelayStreamMux({ publish: async frame => { published.push(frame); } });
  const foreign = encodeBase64Url(randomBytes(16));
  for (const [n, t] of [[0, 'open'], [1, 'close']] as const) mux.receiveEcho({ v: 1, s: foreign, d: 0, n, t });
  for (const data of [null, 'x', { v: 1 }]) mux.receiveEcho(data);
  await tick();
  assert.deepEqual(published, []);
});

test('the end of a stream that the relay did not take is told again after each reconnect, until it is confirmed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ch = channel(), told: RelayFrame[] = [];
  let line: 'up' | 'down' | 'dead' = 'up', confirms = true, echoes = true;
  const page = ch.join(), computer: RelayStreamMux = new RelayStreamMux({ accept(stream) { void collect(stream); }, async publish(frame) {
    if (line === 'down') throw new Error('timeout');
    if (line === 'dead') throw new RelayConfirmationLate();
    if (frame.t === 'close') told.push(frame);
    page.receive(frame);
    if (echoes) computer.receive(frame);
    if (!confirms) throw new RelayConfirmationLate();
  } });
  const open = async () => { const stream = page.open(); await tick(); computer.receive(ch.log.at(-1)); await tick(); return stream; };
  // Confirmed by the relay's answer, by the returned frame, or by both.
  for (const [state, answer, echo] of [['down', true, true], ['dead', true, true], ['down', true, false], ['down', false, true]] as const) {
    line = 'up'; confirms = echoes = true;
    const closed = collect(await open()).closed;
    line = state;
    computer.disconnect(); await tick();
    computer.reconnected(); await tick();
    assert.equal(told.length, 0);
    line = 'up'; confirms = answer; echoes = echo;
    computer.reconnected(); await tick();
    await closed;
    assert.equal(told.length, 1);
    computer.reconnected(); await tick();
    assert.equal(told.length, 1);
    told.length = 0;
  }
});
