import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { networkInterfaces } from 'node:os';
import { test, type TestContext } from 'node:test';
import { WebSocketServer } from 'ws';
import { canonicalAddress, proxyFromEnvironment, RelayLineWatch, watchedWebSocket, type RelayLine } from './relay-line-watch.js';

const wifi = '192.168.1.20', docker = '172.17.0.1';
type Cards = ReturnType<typeof networkInterfaces>;
const cards = (...addresses: string[]): Cards => Object.fromEntries(addresses.map((address, n) => [`card${n}`, [{ address, internal: false }]])) as unknown as Cards;

/** A computer with a line to the relay, on a clock of its own. `answer` says after how long an ask comes back; null: never. */
function computer(t: TestContext, options: { address?: string; sessions?: number } = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const state = { now: 0, wall: 0, addresses: [wifi, docker], sessions: options.sessions ?? 1, answer: 50 as number | null, second: 'stands' as 'stands' | 'refused' | 'hangs', own: '10.0.0.7' };
  const over: number[] = [], tries: number[] = [], seconds: number[] = [], log: string[] = [];
  const due: { at: number; run(): void }[] = [];
  let watch: RelayLineWatch, asked = 0, hanging: ((address: string | null) => void)[] = [];
  const connect = () => {
    let read = 100, ended = false;
    const line: RelayLine = { url: 'ws://relay', localAddress: options.address ?? wifi, bytesRead: () => read, end() { ended = true; },
      ask(id) { asked++; if (state.answer !== null) due.push({ at: state.now + state.answer, run() { read += 5; watch.answered(line, id); } }); } };
    watch.opened(line);
    return { line, receive() { read += 1_000; }, get ended() { return ended; } };
  };
  watch = new RelayLineWatch({ now: () => state.now, wallClock: () => state.wall, random: () => 0, log: message => log.push(message),
    interfaces: () => cards(...state.addresses), sessions: () => state.sessions,
    startOver: () => over.push(state.now), tryNow: () => tries.push(state.now),
    second: async () => { seconds.push(state.now); return state.second === 'hangs' ? new Promise(resolve => hanging.push(resolve)) : state.second === 'stands' ? state.own : null; } });
  t.after(() => watch.stop());
  const settle = async () => { for (let i = 0; i < 12; i++) { await Promise.resolve(); t.mock.timers.tick(0); } };
  return { watch, state, over, tries, seconds, log, connect, settle, get asked() { return asked; },
    release(address: string | null) { for (const done of hanging.splice(0)) done(address); },
    /** Lets time pass in steps of a tenth of a second; every step may do something. */
    async pass(seconds: number, each?: (second: number) => void) {
      for (let step = 1; step <= seconds * 10; step++) {
        state.now += 100; state.wall += 100;
        for (const entry of due.filter(entry => entry.at <= state.now)) { due.splice(due.indexOf(entry), 1); entry.run(); }
        if (step % 10 === 0) each?.(step / 10);
        t.mock.timers.tick(100);
        await settle();
      }
    },
    sleep(ms: number) { state.wall += ms; } };
}

test('silence: given up after 15 s and at most 5 s more, once a second connection stands', async t => {
  const c = computer(t), first = c.connect();
  await c.pass(40);
  assert.deepEqual([c.over, c.seconds], [[], []]);
  c.state.answer = null;
  const from = c.state.now;
  await c.pass(30);
  assert.equal(c.over.length, 1);
  assert.ok(c.over[0] - from <= 21_000 && c.over[0] - from >= 15_000, `after ${c.over[0] - from} ms`);
  assert.equal(first.ended, true);
  assert.match(c.log[0], /silent for \d+ s, 0 bytes on the way/);
});

test('silence: a good line that is away for 10 s, or has lost several packets in a row, is kept', async t => {
  const c = computer(t); c.connect();
  await c.pass(60);
  for (const answer of [10_000, 14_500]) {
    c.state.answer = answer; await c.pass(30);
    c.state.answer = 50; await c.pass(30);
  }
  assert.deepEqual([c.over, c.seconds], [[], []]);
});

test('silence: a minute after the last page the ask goes out every 15 s, and waits 5 s', async t => {
  const c = computer(t, { sessions: 0 }); c.connect();
  await c.pass(65);
  const before = c.asked;
  await c.pass(60);
  assert.ok(c.asked - before >= 3 && c.asked - before <= 5, `${c.asked - before} asks`);
  c.state.answer = null;
  const from = c.state.now;
  await c.pass(30);
  assert.ok(c.over[0] - from <= 21_000);
});

test('silence: right after a weak line lost its pages it is not judged faster', async t => {
  const c = computer(t); c.connect();
  await c.pass(40);
  c.state.sessions = 0; c.state.answer = 12_000;
  await c.pass(45);
  assert.deepEqual([c.over, c.seconds], [[], []]);
});

test('silence: a relay that never answers an ask is never judged by it', async t => {
  const c = computer(t); c.state.answer = null; c.connect();
  await c.pass(300);
  assert.deepEqual([c.over, c.seconds], [[], []]);
});

test('silence: any byte is life, and one that arrives while the second connection opens keeps the first', async t => {
  const c = computer(t), first = c.connect();
  await c.pass(40);
  c.state.answer = null;
  await c.pass(60, second => { if (second % 4 === 0) first.receive(); });
  assert.deepEqual(c.seconds, []);
  c.state.second = 'hangs';
  await c.pass(22);
  assert.equal(c.seconds.length, 1);
  first.receive();
  c.release('10.0.0.7'); await c.settle();
  assert.deepEqual(c.over, []);
});

test('silence: with no way to the relay the line stays, and the next try comes later each time', async t => {
  const c = computer(t); c.connect();
  await c.pass(40);
  c.state.answer = null; c.state.second = 'refused';
  await c.pass(100);
  assert.deepEqual(c.over, []);
  const pauses = c.seconds.slice(1).map((at, n) => at - c.seconds[n]);
  assert.ok(pauses[0] >= 10_000 && pauses[1] >= 20_000 && pauses[2] >= 40_000, String(pauses));
});

test('silence: at most one start over in 30 s', async t => {
  const c = computer(t, { sessions: 0 }); c.connect();
  // Without pages, because only then a line is judged fast enough to come near the limit.
  await c.pass(70);
  c.state.answer = null;
  for (let i = 0; i < 30 && !c.over.length; i++) await c.pass(1);
  assert.equal(c.over.length, 1);
  c.state.answer = 50; c.connect(); await c.pass(1);
  c.state.answer = null;
  for (let i = 0; i < 60 && c.over.length < 2; i++) await c.pass(1);
  assert.equal(c.over.length, 2);
  assert.ok(c.over[1] - c.over[0] >= 30_000, `${c.over[1] - c.over[0]} ms`);
});

test('waiting data: what the system took but the line did not carry yet gives more time', async t => {
  const c = computer(t), first = c.connect();
  await c.pass(40);
  // 192 KB at 10 KB/s: the answer comes behind them. Then a fast moment, and one full frame at less than 4 KB/s.
  for (const [bytes, ms] of [[192 * 1024, 20_000], [192 * 1024, 50], [65_000, 18_000]]) {
    c.state.answer = ms;
    c.watch.wrote(first.line, bytes);
    await c.pass(22);
    c.state.answer = 50;
    await c.pass(40);
    assert.deepEqual([c.over, c.seconds], [[], []], `${bytes} bytes`);
  }
});

test('waiting data: what is written after the ask gives no more time', async t => {
  const c = computer(t), first = c.connect();
  await c.pass(40);
  c.state.answer = null;
  const from = c.state.now;
  await c.pass(30, () => { if (!c.over.length) c.watch.wrote(first.line, 4_000); });
  assert.ok(c.over[0] - from <= 21_000, `after ${c.over[0] - from} ms`);
});

test('own address gone and another way there: starts over after two looks', async t => {
  const c = computer(t), first = c.connect();
  await c.pass(10);
  c.state.addresses = ['10.0.0.7', docker];
  const from = c.state.now;
  await c.pass(5);
  assert.equal(c.over.length, 1);
  assert.ok(c.over[0] - from <= 2_100);
  assert.equal(first.ended, true);
  assert.match(c.log[0], /the address it used is gone/);
});

test('own address gone for a moment, with nothing but docker left: the connection lives', async t => {
  const c = computer(t); c.connect();
  await c.pass(10);
  c.state.addresses = [docker]; c.state.second = 'refused'; c.state.answer = null;
  await c.pass(7);
  assert.ok(c.seconds.length >= 1);
  c.state.addresses = [wifi, docker]; c.state.answer = 50; c.state.second = 'stands';
  await c.pass(120);
  assert.deepEqual(c.over, []);
});

test('own address back while the second connection opens, or on the second connection: the first one lives', async t => {
  const c = computer(t); c.connect();
  await c.pass(10);
  c.state.second = 'hangs';
  for (const own of ['10.0.0.7', wifi]) {
    c.state.addresses = [docker];
    await c.pass(3);
    // Read anew in the first case; in the second one the card shows it a moment later than the connection.
    if (own !== wifi) c.state.addresses = [wifi, docker];
    c.release(own); await c.settle();
    c.state.addresses = [wifi, docker];
    await c.pass(5);
    assert.deepEqual(c.over, [], own);
  }
  assert.equal(c.seconds.length, 2);
});

test('own address missing in one single look: nothing is tried', async t => {
  const c = computer(t); c.connect();
  await c.pass(30, second => { c.state.addresses = second % 3 ? [wifi, docker] : [docker]; });
  assert.deepEqual([c.over, c.seconds], [[], []]);
});

test('other cards that come and go change nothing', async t => {
  const c = computer(t); c.connect();
  await c.pass(60, second => { c.state.addresses = second % 3 ? [wifi] : [wifi, docker, '10.8.0.2', 'fe80::1%en5']; });
  assert.deepEqual([c.over, c.seconds, c.tries], [[], [], []]);
});

test('an address that was never on a card says nothing when it is missing', async t => {
  const c = computer(t, { address: '100.64.0.9' }); c.connect();
  await c.pass(60);
  assert.deepEqual([c.over, c.seconds], [[], []]);
});

test('waking after a long sleep: asks at once and waits 3 s; after a short one as always', async t => {
  const c = computer(t); c.connect();
  await c.pass(40);
  c.state.answer = null; c.sleep(120_000);
  const from = c.state.now;
  await c.pass(10);
  assert.ok(c.over.length === 1 && c.over[0] - from <= 5_000, String(c.over));
  c.state.answer = 1_500; c.connect();
  await c.pass(40);
  c.state.answer = 8_000; c.sleep(15_000);
  await c.pass(20);
  assert.equal(c.over.length, 1);
});

test('not connected: a new address is tried at once, but at most every 5 s', async t => {
  const c = computer(t);
  await c.pass(3);
  c.state.addresses = [docker];
  await c.pass(3);
  assert.deepEqual(c.tries, []);
  await c.pass(12, second => { c.state.addresses = [docker, `10.0.0.${second}`]; });
  assert.ok(c.tries.length >= 2 && c.tries.length <= 3, String(c.tries));
  assert.ok(c.tries.every((at, n) => n === 0 || at - c.tries[n - 1] >= 5_000));
});

test('not connected: an address that comes right after another one is tried too, a link-local one is not', async t => {
  const c = computer(t);
  await c.pass(3);
  c.state.addresses = ['fe80::1%en0', docker];
  await c.pass(2);
  assert.deepEqual(c.tries, []);
  c.state.addresses = ['10.0.0.6', docker];
  await c.pass(2);
  c.state.addresses = ['10.0.0.6', '10.0.0.7', docker];
  await c.pass(10);
  assert.equal(c.tries.length, 2);
});

test('not connected: many new addresses, as containers bring them, are tried less and less often', async t => {
  const c = computer(t);
  await c.pass(60, second => { if (second % 3 === 0) c.state.addresses = [...c.state.addresses, `172.18.0.${second}`]; });
  assert.ok(c.tries.length <= 5, String(c.tries));
  c.connect(); c.watch.closed(c.connect().line);
  const before = c.tries.length;
  c.state.addresses = [...c.state.addresses, '10.0.0.9'];
  await c.pass(6);
  assert.equal(c.tries.length, before + 1);
});

test('on the wire an ask stands behind the data it counts', async t => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  let received = 0, claimed = 0;
  const asks: { claims: number; received: number }[] = [], done = Promise.withResolvers<void>();
  server.on('connection', peer => {
    peer.on('message', (data: Buffer) => { received += data.length; });
    peer.on('ping', (data: Buffer) => { asks.push({ claims: Number(data.toString()), received }); if (asks.length === 3) done.resolve(); });
  });
  // A watch that asks at every write, at the moment it hears of it.
  const Line = watchedWebSocket({ opened() {}, answered() {}, closed() {}, wrote(line: RelayLine, bytes: number) { claimed += bytes; line.ask(String(claimed)); } } as unknown as RelayLineWatch);
  const socket = new Line(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  t.after(() => { socket.terminate(); server.close(); });
  await once(socket, 'open');
  for (const size of [60_000, 10, 65_600]) socket.send('x'.repeat(size));
  await done.promise;
  assert.deepEqual(asks.map(ask => ask.received), [60_000, 60_010, 125_610]);
  assert.deepEqual(asks.map(ask => ask.claims), [60_000, 60_010, 125_610]);
});

test('takes compressed data from the relay, and sends as it always did', async t => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: { threshold: 0 } });
  await once(server, 'listening');
  const lines: RelayLine[] = [], text = 'x'.repeat(100_000);
  let wire = 0;
  server.on('connection', (peer, request) => { peer.on('message', () => { wire = request.socket.bytesRead; peer.send(text); }); });
  const Line = watchedWebSocket({ opened: (line: RelayLine) => lines.push(line), answered() {}, closed() {}, wrote() {} } as unknown as RelayLineWatch);
  const socket = new Line(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  t.after(() => { socket.terminate(); server.close(); });
  await once(socket, 'open');
  const before = lines[0].bytesRead();
  socket.send(text);
  const [answer] = await once(socket, 'message') as [Buffer];
  assert.equal(answer.toString(), text);
  assert.ok(lines[0].bytesRead() - before < 10_000, `${lines[0].bytesRead() - before} bytes came`);
  assert.ok(wire > 100_000, `${wire} bytes went`);
});

test('one spelling for one address', () => {
  assert.equal(canonicalAddress('::ffff:192.168.1.20'), wifi);
  assert.equal(canonicalAddress('FE80:0:0:0::1%en0'), 'fe80::1');
  assert.equal(canonicalAddress(undefined), null);
  assert.equal(canonicalAddress('relay'), null);
});

test('a proxy that Node takes from the environment keeps the connection as it was', () => {
  assert.equal(proxyFromEnvironment({}, []), false);
  assert.equal(proxyFromEnvironment({ NODE_USE_ENV_PROXY: '1' }, []), true);
  assert.equal(proxyFromEnvironment({}, ['--use-env-proxy']), true);
  assert.equal(proxyFromEnvironment({ NODE_OPTIONS: '--trace-warnings --use-env-proxy' }, []), true);
});
