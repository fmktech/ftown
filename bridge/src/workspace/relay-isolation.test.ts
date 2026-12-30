import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { freePort } from '../free-port.test.js';
import { RelayClient, type RelayChannel } from './pq/relay-client.js';
import { RelayStreamMux, type RelayStream } from './pq/relay-stream.js';
import { startWithTest } from '../../../scripts/test-env/with-test.mjs';
import {
  parseRelayResponse as wireParse, relayPairChannel, RELAY_TOKEN_TTL_MS,
} from './rendezvous-wire.js';

const binary = process.env.FTOWN_TEST_CENTRIFUGO_BIN;
const skip = binary ? false : 'set FTOWN_TEST_CENTRIFUGO_BIN to a Centrifugo 6.x binary to run the relay isolation tests';
const repo = new URL('../../../', import.meta.url);
const configPath = new URL('centrifugo/config.fly.json', repo);

interface Party { namespace: string; address: string }
const id = () => randomBytes(32).toString('base64url');
const RELAY_USER = '';
const tenant = () => { const namespace = id(); return { browser: { namespace, address: id() }, bridge: { namespace, address: id() } }; };

let secret = '';
let audience = '';
// The same claims as signWorkspaceRelayTokens in ui/src/lib/relay-jwt.ts (which needs the UI path aliases to import).
const sign = (sub: string, extra: Record<string, unknown> = {}, ttlSeconds = 300) => {
  const iat = Math.floor(Date.now() / 1000);
  return jwt.sign({ ...extra, sub, iat, exp: iat + ttlSeconds }, secret, { algorithm: 'HS256', ...(audience ? { audience } : {}) });
};
const channelOf = (a: Party, b: Party) => relayPairChannel(a.namespace, a.address, b.address);

/** Raw Centrifugo JSON protocol client, so exact error codes can be asserted. */
class Raw {
  private nextId = 1;
  private readonly waiting = new Map<number, (reply: Record<string, any>) => void>();
  readonly pushes: Record<string, any>[] = [];
  private pushed = () => {};
  readonly closed: Promise<{ code: number; reason: string }>;
  private constructor(private readonly socket: WebSocket) {
    this.closed = new Promise(resolve => socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
    socket.on('message', raw => {
      for (const line of raw.toString().split('\n').filter(Boolean)) {
        const message = JSON.parse(line);
        if (Object.keys(message).length === 0) { socket.send('{}'); continue; }
        if (message.id) this.waiting.get(message.id)?.(message);
        else if (message.push) { this.pushes.push(message.push); this.pushed(); }
      }
    });
  }
  static async open(url: string): Promise<Raw> {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    return new Raw(socket);
  }
  call(command: Record<string, unknown>): Promise<Record<string, any>> {
    const id = this.nextId++;
    return Promise.race([
      new Promise<Record<string, any>>(resolve => { this.waiting.set(id, resolve); this.socket.send(JSON.stringify({ id, ...command })); }),
      this.closed.then(close => ({ disconnect: close })),
    ]);
  }
  /** The first message of the server that fits, or how the connection ended before it. */
  push(fits: (push: Record<string, any>) => boolean): Promise<Record<string, any>> {
    return Promise.race([
      new Promise<Record<string, any>>(resolve => { this.pushed = () => { const push = this.pushes.find(fits); if (push) resolve(push); }; this.pushed(); }),
      this.closed.then(close => ({ disconnect: close })),
    ]);
  }
  async connect(token: string): Promise<Record<string, any>> { return this.call({ connect: { token, name: 'isolation-test' } }); }
  close(): void { this.socket.close(); }
}

const errorCode = (reply: Record<string, any>) => reply.error?.code ?? reply.disconnect?.code;

let wsUrl = '';
const relays: { child: ChildProcess; dir: string }[] = [];

/** The relay with the committed configuration of the hosted one. */
async function startRelay(client: Record<string, unknown> = {}): Promise<string> {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.client.token.hmac_secret_key = secret;
  for (const name of Object.keys(client)) assert.equal(config.client[name], undefined, `${name} is set in the configuration, so a test may not replace it`);
  Object.assign(config.client, client);
  audience = config.client.token.audience;
  assert.equal(audience, 'ftown:centrifugo');
  const port = await freePort();
  config.http_server = { address: '127.0.0.1', port };
  const dir = await mkdtemp(join(tmpdir(), 'ftown-relay-isolation-'));
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  const child = startWithTest(binary!, ['--config', join(dir, 'config.json')]);
  relays.push({ child, dir });
  let output = '';
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const url = `ws://localhost:${port}/connection/websocket`;
  for (let attempt = 0; ; attempt++) {
    try { (await Raw.open(url)).close(); return url; } catch {
      if (attempt > 100 || child.exitCode !== null) throw new Error(`Centrifugo did not start:\n${output}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

test.before(async () => {
  if (!binary) return;
  secret = randomBytes(32).toString('base64url');
  wsUrl = await startRelay();
});

test.after(async () => {
  for (const { child, dir } of relays) {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
    await rm(dir, { recursive: true, force: true });
  }
});

async function connected(sub: string, url = wsUrl): Promise<Raw> {
  const raw = await Raw.open(url);
  const reply = await raw.connect(sign(sub));
  assert.ok(reply.connect, `connect refused: ${JSON.stringify(reply)}`);
  return raw;
}
const subscribe = (raw: Raw, channel: string, token?: string) => raw.call({ subscribe: { channel, ...(token ? { token } : {}) } });
const channelToken = (channel: string, sub = RELAY_USER, ttlSeconds?: number) => sign(sub, { channel }, ttlSeconds);

test('only the wsr namespace admits anonymous relay connections in every committed Centrifugo config', async () => {
  for (const path of ['centrifugo/config.json', 'centrifugo/config.prod.json', 'centrifugo/config.fly.json', 'e2e/centrifugo.config.json']) {
    const config = JSON.parse(await readFile(new URL(path, repo), 'utf8'));
    assert.notEqual(config.client?.allow_anonymous_connect_without_token, true, path);
    assert.notEqual(config.client?.disallow_anonymous_connection_tokens, true, `${path} must accept anonymous relay tokens`);
    const scopes: [string, Record<string, unknown>][] = [
      ['without_namespace', config.channel?.without_namespace ?? {}],
      ...(config.channel?.namespaces ?? []).map((namespace: { name: string }) => [namespace.name, namespace] as [string, Record<string, unknown>]),
    ];
    for (const [name, options] of scopes) {
      if (name === 'wsr') continue;
      for (const [option, value] of Object.entries(options)) {
        assert.ok(!(option.endsWith('_for_anonymous') && value === true), `${path}: ${name}.${option} must not be enabled`);
      }
    }
    const wsr = config.channel.namespaces.find((namespace: { name: string }) => namespace.name === 'wsr');
    assert.deepEqual(wsr, {
      name: 'wsr', channel_regex: '^[A-Za-z0-9_-]{43}\\.[A-Za-z0-9_-]{43}\\.[A-Za-z0-9_-]{43}$',
      allow_publish_for_subscriber: true, allow_publish_for_anonymous: true, allow_subscribe_for_client: false, allow_publish_for_client: false,
      allow_user_limited_channels: false, allow_history_for_subscriber: false, allow_presence_for_subscriber: false, presence: false,
      join_leave: false, force_push_join_leave: false, force_recovery: false,
    }, path);
  }
});

test('two parties of one tenant exchange 200 KiB each way through the relay client and streams', { skip, timeout: 30_000 }, async () => {
  const a = tenant();
  const clients: RelayClient[] = [];
  const open = async (self: Party, peer: Party): Promise<RelayChannel> => {
    const fetch = async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      assert.deepEqual(request, { type: 'relay', namespace: self.namespace, peer: self.address, secret: 's'.repeat(43), peers: [peer.address], lifetime: 'long' });
      const exp = Date.now() + RELAY_TOKEN_TTL_MS;
      const body = {
        url: wsUrl, token: sign(RELAY_USER), expiresAt: Math.floor(exp / 1000) * 1000,
        channels: [{ peer: peer.address, channel: channelOf(self, peer), token: channelToken(channelOf(self, peer)) }],
      };
      assert.ok(wireParse(body, { namespace: self.namespace, peer: self.address, peers: [peer.address] }));
      return Response.json(body);
    };
    const client = new RelayClient({
      brokerOrigin: 'https://broker.example', fetch, websocket: WebSocket, peers: [peer.address],
      identity: { namespace: self.namespace, peer: self.address, secret: 's'.repeat(43) },
    });
    clients.push(client);
    const [channel] = await client.connect();
    return channel;
  };
  try {
    const browserChannel = await open(a.browser, a.bridge);
    const bridgeChannel = await open(a.bridge, a.browser);
    let inbound!: RelayStream;
    const accepted = new Promise<void>(resolve => {
      const mux = new RelayStreamMux({ publish: frame => bridgeChannel.publish(frame), accept: stream => { inbound = stream; resolve(); } });
      bridgeChannel.onPublication(data => mux.receive(data));
    });
    const opener = new RelayStreamMux({ publish: frame => browserChannel.publish(frame) });
    browserChannel.onPublication(data => opener.receive(data));
    await Promise.all([browserChannel.ready(5_000), bridgeChannel.ready(5_000)]);
    const stream = opener.open();
    const forward = randomBytes(200 * 1024);
    const reverse = randomBytes(200 * 1024);
    const received: Buffer[] = [];
    const returned: Buffer[] = [];
    stream.onData(bytes => returned.push(Buffer.from(bytes)));
    await stream.write(forward);
    await accepted;
    inbound.onData(bytes => received.push(Buffer.from(bytes)));
    await inbound.write(reverse);
    const deadline = Date.now() + 15_000;
    while ((Buffer.concat(received).length < forward.length || Buffer.concat(returned).length < reverse.length) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(Buffer.concat(received), forward);
    assert.deepEqual(Buffer.concat(returned), reverse);
    stream.close();
  } finally {
    for (const client of clients) client.close();
  }
});

test('the hosted relay retires account channels for both old account tokens and workspace connections', { skip, timeout: 20_000 }, async () => {
  const retired = ['bridges', 'commands', 'events', 'sessions', 'session-board', 'terminal', 'terminal-input'];
  for (const subject of ['someaccount', RELAY_USER]) {
    const relay = await connected(subject);
    try {
      for (const channel of [...retired.map(name => `${name}:x#someaccount`), 'x#someaccount', 'x']) {
        const expected = channel.includes(':') ? 102 : 103;
        assert.equal(errorCode(await subscribe(relay, channel)), expected, `subscribe ${channel}`);
        assert.equal(errorCode(await relay.call({ publish: { channel, data: { x: 1 } } })), expected, `publish ${channel}`);
      }
    } finally { relay.close(); }
  }
});

test('an account-mode connection is refused on relay channels', { skip, timeout: 20_000 }, async () => {
  const a = tenant();
  const target = channelOf(a.browser, a.bridge);
  const account = await connected('someaccount');
  assert.equal(errorCode(await subscribe(account, target)), 103);
  assert.equal(errorCode(await account.call({ publish: { channel: target, data: { x: 1 } } })), 103);
  assert.equal(errorCode(await subscribe(account, target, channelToken(target))), 3500);
  account.close();
});

test('another tenant cannot subscribe to, publish on, inspect or overhear an exact pair channel', { skip, timeout: 20_000 }, async () => {
  const a = tenant();
  const b = tenant();
  const target = channelOf(a.browser, a.bridge);
  const channelB = channelOf(b.browser, b.bridge);
  const ownA = await connected(RELAY_USER);
  assert.ok((await subscribe(ownA, target, channelToken(target))).subscribe);
  const ownB = await connected(RELAY_USER);
  assert.ok((await subscribe(ownB, channelB, channelToken(channelB))).subscribe);
  try {
    let intruder = await connected(RELAY_USER);
    assert.ok((await subscribe(intruder, channelB, channelToken(channelB))).subscribe);
    assert.equal(errorCode(await subscribe(intruder, target)), 103);
    assert.equal(errorCode(await intruder.call({ publish: { channel: target, data: { x: 1 } } })), 103);
    for (const command of ['presence', 'presence_stats']) {
      assert.equal(errorCode(await intruder.call({ [command]: { channel: target } })), 108, command);
    }
    assert.equal(errorCode(await intruder.call({ history: { channel: target, limit: 10 } })), 108);
    assert.equal(errorCode(await subscribe(intruder, target, channelToken(channelB))), 3500);
    intruder = await connected(RELAY_USER);
    assert.equal(errorCode(await subscribe(intruder, target, channelToken(target, 'someaccount'))), 3500);
    intruder.close();

    await ownA.call({ publish: { channel: target, data: { marker: 'tenant-a' } } });
    await ownA.call({ publish: { channel: target, data: { marker: 'done' } } });
    const deadline = Date.now() + 5_000;
    while (ownA.pushes.filter(push => push.pub).length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    // B's own echo, published after A's publications were delivered, marks the point by which any leak would have arrived.
    await ownB.call({ publish: { channel: channelB, data: { marker: 'b-own' } } });
    while (!ownB.pushes.some(push => push.pub?.data?.marker === 'b-own') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(ownA.pushes.filter(push => push.pub).map(push => push.pub.data.marker), ['tenant-a', 'done']);
    assert.deepEqual(ownB.pushes.filter(push => push.pub).map(push => push.pub.data.marker), ['b-own']);
    assert.equal(ownB.pushes.some(push => push.channel === target), false);
  } finally { ownA.close(); ownB.close(); }
});

test('a party gets no presence or history on its own pair channel', { skip, timeout: 20_000 }, async () => {
  const a = tenant();
  const target = channelOf(a.browser, a.bridge);
  const own = await connected(RELAY_USER);
  assert.ok((await subscribe(own, target, channelToken(target))).subscribe);
  for (const command of ['presence', 'presence_stats']) assert.equal(errorCode(await own.call({ [command]: { channel: target } })), 108, command);
  assert.equal(errorCode(await own.call({ history: { channel: target, limit: 10 } })), 108);
  own.close();
});

test('relay channel names that are not three canonical addresses are refused even with signed tokens', { skip, timeout: 20_000 }, async () => {
  const [n, a, b, c] = [id(), id(), id(), id()];
  const relay = await connected(RELAY_USER);
  try {
    for (const channel of [`wsr:${n}.${a}.${b.slice(0, 42)}`, `wsr:${n.slice(0, 20)}.${a}.${b}`, `wsr:${n}.${a}`,
      `wsr:${n}.${a}.${b}.${c}`, `wsr:${n}.${a}.${b}#`, `wsr:${n}.${a}.${b}#someaccount`, `wsr:${n}.${a}.${b}x`]) {
      assert.equal(errorCode(await subscribe(relay, channel, channelToken(channel))), 107, channel);
    }
  } finally { relay.close(); }
});

test('an expired subscription token is refused and an expiring subscription is ended by the server', { skip, timeout: 90_000 }, async () => {
  // The server looks for expired subscriptions every 27 s and then waits 25 s more for a new token. A relay of its own that does both
  // each second shows the same without the wait.
  const url = await startRelay({ presence_update_interval: '1s', expired_sub_close_delay: '1s' });
  const [target, lasting] = [tenant(), tenant()].map(({ browser, bridge }) => channelOf(browser, bridge));
  const expired = await connected(RELAY_USER, url);
  assert.equal(errorCode(await subscribe(expired, target, channelToken(target, RELAY_USER, -10))), 109);
  expired.close();
  const expiring = await connected(RELAY_USER, url);
  assert.ok((await subscribe(expiring, lasting, channelToken(lasting))).subscribe);
  // On a busy computer a short token can be over before it arrives; then a longer one is used.
  for (let seconds = 2; ; seconds *= 2) {
    const reply = await subscribe(expiring, target, channelToken(target, RELAY_USER, seconds));
    if (reply.subscribe) break;
    assert.equal(errorCode(reply), 109);
  }
  const end = await expiring.push(push => push.unsubscribe);
  assert.equal(end.channel, target, JSON.stringify(end));
  assert.equal(end.unsubscribe.code, 2501);
  // The one with a token that still counts goes on, on the same connection.
  assert.ok((await expiring.call({ publish: { channel: lasting, data: 'x' } })).publish);
  expiring.close();
});

test('a bridge renews its scoped channels in bounded batches after adding peers', { skip, timeout: 20_000 }, async () => {
  const bridge = tenant().bridge;
  const peers = Array.from({ length: 34 }, () => id());
  const renewed = new Set<string>();
  const refreshSizes: number[] = [];
  let initializing = true;
  const allRenewed = Promise.withResolvers<void>();
  const client = new RelayClient({ brokerOrigin: 'https://broker.example', websocket: WebSocket,
    identity: { namespace: bridge.namespace, peer: bridge.address, secret: id() }, peers: peers.slice(0, 32),
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init.body)) as { peers: string[] };
      const ttl = initializing ? 3 : 300;
      if (!initializing) {
        refreshSizes.push(request.peers.length);
        for (const peer of request.peers) renewed.add(peer);
        if (renewed.size === peers.length) allRenewed.resolve();
      }
      const channels = request.peers.map(peer => {
        const channel = relayPairChannel(bridge.namespace, bridge.address, peer);
        return { peer, channel, token: channelToken(channel, RELAY_USER, ttl) };
      });
      return Response.json({ token: sign(RELAY_USER), url: wsUrl, expiresAt: Date.now() + ttl * 1000, channels });
    } });
  try {
    const channels = [...await client.connect(), ...await client.addPeers(peers.slice(32))];
    await Promise.all(channels.map(channel => channel.ready(5000)));
    initializing = false;
    await allRenewed.promise;
    assert.deepEqual(refreshSizes.slice().sort((a, b) => a - b), [2, 32]);
    await Promise.all(channels.map(channel => channel.publish({ ok: true })));
  } finally { client.close(); }
});
