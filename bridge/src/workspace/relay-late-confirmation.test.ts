import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { freePort } from '../free-port.test.js';
import { RelayClient, type RelayChannel } from './pq/relay-client.js';
import { RelayConfirmationLate, RelayStreamMux, type RelayFrame, type RelayStream } from './pq/relay-stream.js';
import { relayPairChannel } from './rendezvous-wire.js';
import { startWithTest } from '../../../scripts/test-env/with-test.mjs';

const binary = process.env.FTOWN_TEST_CENTRIFUGO_BIN;
const id = () => randomBytes(32).toString('base64url');

test('a relay that stands still for 6 s during a large transfer costs neither the stream nor data', {
  skip: binary ? false : 'Set FTOWN_TEST_CENTRIFUGO_BIN to a Centrifugo 6 binary', timeout: 60_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-relay-late-'));
  const config = JSON.parse(await readFile(new URL('../../../centrifugo/config.fly.json', import.meta.url), 'utf8'));
  const secret = config.client.token.hmac_secret_key = id();
  const port = await freePort();
  config.http_server = { address: '127.0.0.1', port };
  // This test is about confirmations; a ping or a write that is under way when the relay stops would end the connection instead.
  config.client.ping_interval = '60s';
  config.websocket.write_timeout = '60s';
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  const relay = startWithTest(binary!, ['--config', join(dir, 'config.json')]); relay.stdout.resume(); relay.stderr.resume();
  const clients: RelayClient[] = [];
  t.after(async () => {
    for (const client of clients) client.close();
    if (relay.exitCode === null && relay.signalCode === null) { const done = once(relay, 'exit'); relay.kill(); await done; }
    await rm(dir, { recursive: true, force: true });
  });
  for (;;) {
    assert.equal(relay.exitCode, null, 'the relay did not start');
    if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) break;
    await delay(50);
  }

  const namespace = id(), browser = id(), bridge = id();
  const states: string[] = [];
  const open = async (peer: string, other: string): Promise<RelayChannel> => {
    const channel = relayPairChannel(namespace, peer, other);
    const expiresAt = (Math.floor(Date.now() / 1000) + 240) * 1000;
    const sign = (claims: object) => jwt.sign({ sub: '', exp: expiresAt / 1000, ...claims }, secret, { audience: config.client.token.audience });
    const client = new RelayClient({ brokerOrigin: 'https://broker.example', websocket: WebSocket, peers: [other], identity: { namespace, peer, secret: id() },
      fetch: async () => Response.json({ url: `ws://127.0.0.1:${port}/connection/websocket`, token: sign({}), expiresAt,
        channels: [{ peer: other, channel, token: sign({ channel }) }] }), onState: state => states.push(state) });
    clients.push(client);
    const [opened] = await client.connect();
    await opened.ready(10_000);
    return opened;
  };
  const [near, far] = [await open(browser, bridge), await open(bridge, browser)];
  let late = 0, streams = 0, size = 0;
  const chunks: Uint8Array[] = [];
  const ended = Promise.withResolvers<Error | undefined>(), halfway = Promise.withResolvers<void>();
  const data = randomBytes(12 * 1024 * 1024);
  const receiver = new RelayStreamMux({ publish: frame => far.publish(frame), accept(stream: RelayStream) {
    streams++;
    stream.onClose(ended.resolve);
    stream.onData(bytes => { chunks.push(bytes); size += bytes.length; if (size > data.length / 3) halfway.resolve(); });
  } });
  const sender = new RelayStreamMux({ publish: async (frame: RelayFrame) => {
    try { await near.publish(frame); } catch (error) { if (error instanceof RelayConfirmationLate) late++; throw error; }
  } });
  far.onPublication(value => receiver.receive(value));
  near.onPublication(value => sender.receive(value));

  const stream = await sender.openWhenReady();
  const writing = stream.write(data);
  await halfway.promise;
  await relay.signal('SIGSTOP');
  await delay(6_000); // Longer than the 5 s the client waits for a confirmation.
  await relay.signal('SIGCONT');
  await writing;
  await stream.close();
  assert.equal(await ended.promise, undefined);
  assert.ok(late > 0, 'no confirmation was late');
  assert.equal(streams, 1);
  assert.ok(Buffer.concat(chunks).equals(data));
  assert.ok(states.every(state => state === 'connecting' || state === 'connected'));
  assert.equal(states.filter(state => state === 'connected').length, 2);
});

test('data that was never sent because the relay is gone is not taken for a late confirmation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const namespace = id(), own = id(), other = id();
  const client = new RelayClient({ brokerOrigin: 'https://broker.example', peers: [other], identity: { namespace, peer: own, secret: id() },
    websocket: class { close() {} send() {} }, // Never opens.
    fetch: async () => Response.json({ url: 'wss://relay.example/connection/websocket', token: 'a.b.c', expiresAt: Date.now() + 120_000,
      channels: [{ peer: other, channel: relayPairChannel(namespace, own, other), token: 'a.b.c' }] }) });
  t.after(() => client.close());
  const [channel] = await client.connect();
  const outcome = channel.publish({}).then(() => undefined, error => error);
  t.mock.timers.tick(5_001);
  const error = await outcome;
  assert.equal(error?.code, 1);
  assert.ok(!(error instanceof RelayConfirmationLate));
});
