import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { networkInterfaces } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import jwt from 'jsonwebtoken';
import { freePort } from '../free-port.test.js';
import { RelayClient } from './pq/relay-client.js';
import { RelayStreamMux, type RelayStream } from './pq/relay-stream.js';
import { RelayLineWatch, watchedWebSocket, type RelayLineWatchOptions } from './relay-line-watch.js';
import { relayPairChannel } from './rendezvous-wire.js';
import { swallowingProxy } from './swallowing-proxy.test.js';
import { startWithTest } from '../../../scripts/test-env/with-test.mjs';

const binary = process.env.FTOWN_TEST_CENTRIFUGO_BIN;
const skip = binary ? false : 'Set FTOWN_TEST_CENTRIFUGO_BIN to a Centrifugo 6 binary';
const id = () => randomBytes(32).toString('base64url');

/** A page and a computer with one session over a real relay; the computer's line can die without a word. */
async function session(t: TestContext, watchOptions?: Partial<RelayLineWatchOptions>) {
  const cleanup: (() => void | Promise<void>)[] = [];
  t.after(async () => { for (const undo of cleanup.reverse()) await undo(); });
  const dir = await mkdtemp(join(tmpdir(), 'ftown-relay-dead-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config = JSON.parse(await readFile(new URL('../../../centrifugo/config.fly.json', import.meta.url), 'utf8'));
  const secret = config.client.token.hmac_secret_key = id(), port = await freePort();
  config.http_server = { address: '127.0.0.1', port };
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  const relay = startWithTest(binary!, ['--config', join(dir, 'config.json')]); relay.stdout.resume(); relay.stderr.resume();
  cleanup.push(async () => { if (relay.exitCode === null && relay.signalCode === null) { const done = once(relay, 'exit'); relay.kill(); await done; } });
  while (!await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) { assert.equal(relay.exitCode, null, 'the relay did not start'); await delay(50); }

  const line = await swallowingProxy(port, fn => cleanup.push(fn));
  const namespace = id(), page = id(), computer = id(), channel = relayPairChannel(namespace, page, computer);
  const networkEvents = new EventTarget();
  let accepted: RelayStream | undefined, connected = 0;
  let far: RelayStreamMux | undefined;
  const watch = watchOptions && new RelayLineWatch({ tryNow() {}, ...watchOptions,
    startOver() { networkEvents.dispatchEvent(new Event('offline')); networkEvents.dispatchEvent(new Event('online')); } });
  if (watch) cleanup.push(() => watch.stop());
  const open = async (peer: string, other: string, at: number, extra: Partial<ConstructorParameters<typeof RelayClient>[0]> = {}) => {
    const expiresAt = (Math.floor(Date.now() / 1000) + 240) * 1000;
    const sign = (claims: object) => jwt.sign({ sub: '', exp: expiresAt / 1000, ...claims }, secret, { audience: config.client.token.audience });
    const client = new RelayClient({ brokerOrigin: 'https://broker.example', peers: [other], identity: { namespace, peer, secret: id() }, ...extra,
      fetch: async () => Response.json({ url: `ws://127.0.0.1:${at}/connection/websocket`, token: sign({}), expiresAt, channels: [{ peer: other, channel, token: sign({ channel }) }] }) });
    cleanup.push(() => client.close());
    const [opened] = await client.connect();
    await opened.ready(10_000);
    return opened;
  };
  // As browser-relay.ts does it.
  const mine = await open(computer, page, line.port, { ...(watch ? { websocket: watchedWebSocket(watch), networkEvents } : {}), onState(state) {
    if (state === 'connecting') far?.disconnect();
    if (state === 'connected') { connected++; far?.reconnected(); }
  } });
  const theirs = await open(page, computer, port);
  far = new RelayStreamMux({ publish: frame => mine.publish(frame), accept(stream) { accepted = stream; } });
  const near = new RelayStreamMux({ publish: frame => theirs.publish(frame) });
  mine.onPublication(data => far!.receive(data)); theirs.onPublication(data => near.receive(data));
  const stream = await near.openWhenReady();
  const heard = new Promise<void>(resolve => stream.onClose(() => resolve()));
  return { line, near, heard, connected: () => connected, output() {
    const timer = setInterval(() => { accepted!.write(randomBytes(200)).catch(() => clearInterval(timer)); }, 200);
    cleanup.push(() => clearInterval(timer));
  } };
}
const seconds = (from: number) => (performance.now() - from) / 1_000;

test('own address gone, with output running: a new line in seconds, and the page hears that its session is over', { skip, timeout: 40_000 }, async t => {
  let address = '127.0.0.1';
  const s = await session(t, { interfaces: () => ({ card: [{ address }] }) as unknown as ReturnType<typeof networkInterfaces>, second: async () => '127.0.0.2' });
  s.output();
  await delay(1_000);
  s.line.swallow(); address = '127.0.0.2';
  const from = performance.now();
  await s.heard;
  assert.ok(seconds(from) < 8, `after ${seconds(from)} s`);
  assert.equal(s.connected(), 2);
  await (await s.near.openWhenReady()).close();
});

test('woken after a long sleep: a new line in seconds; a line that answers is kept', { skip, timeout: 60_000 }, async t => {
  let slept = 0;
  const s = await session(t, { uptime: () => performance.now() + slept });
  // Nothing else is on the line, so only the answer to the ask keeps it.
  slept += 60_000;
  await delay(6_000);
  assert.deepEqual([s.connected(), s.line.state.connections], [1, 1]);
  s.output();
  s.line.swallow(); slept += 60_000;
  const from = performance.now();
  await s.heard;
  assert.ok(seconds(from) < 15, `after ${seconds(from)} s`);
  // The second connection was made and left; the third one is the new line.
  assert.deepEqual([s.connected(), s.line.state.connections], [2, 3]);
});

test('away longer than the relay client keeps a frame: the page still hears that its session is over', { skip, timeout: 60_000 }, async t => {
  let address = '127.0.0.1';
  const s = await session(t, { interfaces: () => ({ card: [{ address }] }) as unknown as ReturnType<typeof networkInterfaces>, second: async () => '127.0.0.2' });
  s.line.state.away = true; s.line.swallow(); address = '127.0.0.2';
  await delay(10_000);
  s.line.state.away = false;
  await s.heard;
});
