import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  decodeBase64Url, encodeBase64Url, MAX_RELAY_PAYLOAD_BYTES, RELAY_SEND_WINDOW, RelayStreamMux, type RelayFrame, type RelayStream,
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

test('write applies back-pressure once eight publishes are in flight', async () => {
  const ch = channel({ hold: true });
  const opener = ch.join();
  const stream = opener.open();
  let done = false;
  const write = stream.write(randomBytes(MAX_RELAY_PAYLOAD_BYTES * 10)).then(() => { done = true; });
  await tick();
  assert.equal(ch.held.length, RELAY_SEND_WINDOW);
  assert.equal(done, false);
  for (let i = 0; i < 3; i++) { ch.held.shift()!(); await tick(); await tick(); }
  await write;
  assert.equal(done, true);
  assert.equal(ch.held.length, RELAY_SEND_WINDOW);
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
