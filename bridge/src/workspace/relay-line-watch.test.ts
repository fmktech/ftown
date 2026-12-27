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
function computer(t: TestContext, options: { address?: string } = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const state = { now: 0, up: 0, addresses: [wifi, docker], answer: 50 as number | null, second: 'stands' as 'stands' | 'refused' | 'hangs', blind: false, own: '10.0.0.7' };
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
  watch = new RelayLineWatch({ now: () => state.now, uptime: () => state.up, log: message => log.push(message),
    interfaces: () => { if (state.blind) throw new Error('uv_interface_addresses returned Unknown system error 24'); return cards(...state.addresses); },
    startOver: () => over.push(state.now), tryNow: () => tries.push(state.now),
    second: async () => { seconds.push(state.now); return state.second === 'hangs' ? new Promise(resolve => hanging.push(resolve)) : state.second === 'stands' ? state.own : null; } });
  t.after(() => watch.stop());
  const settle = async () => { for (let i = 0; i < 12; i++) { await Promise.resolve(); t.mock.timers.tick(0); } };
  return { watch, state, over, tries, seconds, log, connect, settle, get asked() { return asked; },
    release(address: string | null) { for (const done of hanging.splice(0)) done(address); },
    /** Lets time pass in steps of a tenth of a second; every step may do something. */
    async pass(seconds: number, each?: (second: number) => void) {
      for (let step = 1; step <= seconds * 10; step++) {
        state.now += 100; state.up += 100;
        for (const entry of due.filter(entry => entry.at <= state.now)) { due.splice(due.indexOf(entry), 1); entry.run(); }
        if (step % 10 === 0) each?.(step / 10);
        t.mock.timers.tick(100);
        await settle();
      }
    },
    sleep(ms: number) { state.up += ms; } };
}

test('silence alone never ends a line, however long, and nothing is asked or tried', async t => {
  const c = computer(t), first = c.connect();
  c.state.answer = null;
  await c.pass(300);
  assert.deepEqual([c.over, c.seconds, c.asked, first.ended], [[], [], 0, false]);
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

test('the system does not tell the cards (no file descriptor left): what was known last holds, and such a look counts for nothing', async t => {
  const c = computer(t);
  c.state.blind = true; await c.pass(2);
  c.state.blind = false; await c.pass(2);
  c.connect(); await c.pass(5);
  c.state.addresses = [docker]; await c.pass(1);
  c.state.blind = true; await c.pass(10);
  c.state.addresses = [wifi, docker]; c.state.blind = false; await c.pass(5);
  assert.deepEqual([c.over, c.seconds], [[], []]);
  // And while the second connection opens.
  c.state.addresses = [docker]; c.state.second = 'hangs'; await c.pass(3);
  assert.equal(c.seconds.length, 1);
  c.state.blind = true; c.release('10.0.0.7'); await c.settle();
  assert.equal(c.over.length, 1);
});

test('own address gone, no way to the relay, and a card that comes and goes: tried at most every 5 s, but a new address soon', async t => {
  const c = computer(t); c.connect();
  await c.pass(10);
  c.state.second = 'refused';
  await c.pass(60, second => { c.state.addresses = second % 2 ? [docker] : [docker, '10.8.0.2']; });
  assert.ok(c.seconds.length >= 5 && c.seconds.length <= 14, String(c.seconds.length));
  // Long enough that the pause has grown to half a minute, and right after a try.
  c.state.addresses = [docker]; await c.pass(90);
  for (const before = c.seconds.length; c.seconds.length === before;) await c.pass(1);
  c.state.addresses = [docker, '10.0.0.7']; c.state.second = 'stands';
  await c.pass(6);
  assert.equal(c.over.length, 1);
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

test('waking after a long sleep: asks, waits 3 s, and starts over once a second connection stands', async t => {
  const c = computer(t), first = c.connect();
  await c.pass(40);
  c.state.answer = null; c.sleep(60_000);
  const from = c.state.now;
  await c.pass(10);
  assert.equal(c.asked, 1);
  assert.ok(c.over.length === 1 && c.over[0] - from >= 3_000 && c.over[0] - from <= 5_000, String(c.over));
  assert.equal(first.ended, true);
  assert.match(c.log[0], /slept/);
});

test('waking after a sleep that the relay waits for: nothing is asked', async t => {
  const c = computer(t); c.connect();
  c.state.answer = null;
  for (const ms of [15_000, 40_000]) { await c.pass(40); c.sleep(ms); }
  await c.pass(40);
  assert.deepEqual([c.over, c.seconds, c.asked], [[], [], 0]);
});

test('waking after a long sleep, and the relay answers: the line lives, also when it is silent later', async t => {
  const c = computer(t); c.connect();
  await c.pass(10);
  c.state.answer = 2_500; c.sleep(120_000);
  await c.pass(60);
  assert.deepEqual([c.over, c.seconds, c.asked], [[], [], 1]);
});

test('waking after a long sleep: an answer to the ask before the last one says nothing', async t => {
  const c = computer(t); c.connect();
  await c.pass(10);
  c.state.answer = 2_000; c.sleep(60_000);
  await c.pass(1);
  c.state.answer = null; c.sleep(60_000);
  await c.pass(10);
  assert.equal(c.asked, 2);
  assert.equal(c.over.length, 1);
});

test('waking: data that comes puts the end off, and data while the second connection opens keeps the first', async t => {
  const c = computer(t), first = c.connect();
  await c.pass(10);
  c.state.answer = null; c.state.second = 'hangs'; c.sleep(60_000);
  await c.pass(8, () => first.receive());
  assert.deepEqual(c.seconds, []);
  await c.pass(5);
  assert.equal(c.seconds.length, 1);
  first.receive(); c.release('10.0.0.7'); await c.settle();
  assert.deepEqual(c.over, []);
});

test('waking without a way to the relay: the line stays, and the next try comes later each time', async t => {
  const c = computer(t); c.connect();
  await c.pass(10);
  c.state.answer = null; c.state.second = 'refused'; c.sleep(60_000);
  await c.pass(100);
  assert.deepEqual(c.over, []);
  const gaps = c.seconds.slice(1).map((at, n) => at - c.seconds[n]);
  assert.ok(gaps.length >= 4 && gaps.every((gap, n) => n === 0 || gap >= gaps[n - 1]) && gaps.at(-1)! >= 16_000 && gaps[0] <= 3_000, String(gaps));
  c.state.second = 'stands';
  await c.pass(35);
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

test('takes compressed data from the relay, and sends as it always did', async t => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: { threshold: 0 } });
  await once(server, 'listening');
  const lines: RelayLine[] = [], text = 'x'.repeat(100_000);
  let wire = 0;
  server.on('connection', (peer, request) => { peer.on('message', () => { wire = request.socket.bytesRead; peer.send(text); }); });
  const Line = watchedWebSocket({ opened: (line: RelayLine) => lines.push(line), answered() {}, closed() {} } as unknown as RelayLineWatch);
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
