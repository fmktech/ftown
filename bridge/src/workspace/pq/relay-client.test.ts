import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import * as wire from '../rendezvous-wire.js';
import * as client from './relay-client.js';

const id = () => randomBytes(32).toString('base64url');
const jwtLike = 'aaa.bbb.ccc';

test('the browser-safe relay naming and response checks match rendezvous-wire', () => {
  assert.equal(client.RELAY_MAX_PEERS, wire.RELAY_MAX_PEERS);
  assert.equal(client.RELAY_TOKEN_TTL_MS, wire.RELAY_TOKEN_TTL_MS);
  assert.equal(client.RELAY_LONG_TOKEN_TTL_MS, wire.RELAY_LONG_TOKEN_TTL_MS);
  assert.equal(client.RELAY_PATH, wire.RENDEZVOUS_PATH);
  const [namespace, peer, other] = [id(), id(), id()];
  const [low, high] = [peer, other].sort();
  for (const pair of [client.relayPairChannel, wire.relayPairChannel]) {
    assert.equal(pair(namespace, peer, other), `wsr:${namespace}.${low}.${high}`);
    assert.equal(pair(namespace, other, peer), `wsr:${namespace}.${low}.${high}`);
    assert.throws(() => pair(namespace, peer, peer));
    // A 32-byte value never ends in 'B' in canonical base64url.
    for (const bad of [[`${namespace.slice(0, 42)}B`, peer, other], [namespace, peer.slice(0, 42), other], [namespace, peer, `${other}#`],
      [namespace, peer, `${other}=`], ['x', peer, other]]) assert.throws(() => pair(bad[0], bad[1], bad[2]));
  }
  const request = { namespace, peer, peers: [other] };
  const good = {
    url: 'wss://relay.example/connection/websocket', token: jwtLike,
    expiresAt: Date.now() + 60_000, channels: [{ peer: other, channel: client.relayPairChannel(namespace, peer, other), token: jwtLike }],
  };
  const variants: unknown[] = [
    good,
    { ...good, url: 'ws://relay.example/connection/websocket' },
    { ...good, url: 'ws://localhost:8000/connection/websocket' },
    { ...good, user: '' },
    { ...good, channels: [{ ...good.channels[0], channel: client.relayPairChannel(namespace, other, id()) }] },
    { ...good, channels: [{ ...good.channels[0], peer: id() }] },
    { ...good, expiresAt: Date.now() - 1 },
    { ...good, expiresAt: Date.now() + 60 * 60_000 },
    { ...good, expiresAt: Date.now() + 11 * 60_000 },
    { ...good, channels: [{ ...good.channels[0], channel: client.relayPairChannel(id(), peer, other) }] },
    { ...good, channels: [] },
    { ...good, token: 'not a jwt' },
    { ...good, extra: 1 },
  ];
  for (const value of variants) {
    assert.deepEqual(client.parseRelayResponse(value, request), wire.parseRelayResponse(value, request));
  }
  assert.ok(client.parseRelayResponse(good, request));
  assert.equal(client.parseRelayResponse(variants[1], request), null);
});

test('a broker refusal stops the client instead of retrying', async () => {
  let calls = 0;
  const relay = new client.RelayClient({
    brokerOrigin: 'https://broker.example', peers: [id()], identity: { namespace: id(), peer: id(), secret: id() },
    fetch: async () => { calls++; return Response.json({ error: 'unauthorized' }, { status: 401 }); },
  });
  await assert.rejects(relay.connect(), client.RelayAuthorizationError);
  await assert.rejects(relay.connect(), /already|refused/);
  assert.equal(calls, 1);
});

test('one broker request renews the connection and every channel token together', async () => {
  const [namespace, own] = [id(), id()];
  const peers = [id(), id(), id()];
  let calls = 0;
  const relay = new client.RelayClient({
    brokerOrigin: 'https://broker.example', peers, identity: { namespace, peer: own, secret: id() },
    // A socket that never opens: token renewal is driven directly below.
    websocket: class { binaryType = ''; close() {} send() {} },
    fetch: async (_input, init) => {
      const n = ++calls;
      const { peers: asked } = JSON.parse(String(init.body)) as { peers: string[] };
      return Response.json({
        url: 'wss://relay.example/connection/websocket', token: `c.${n}.t`, expiresAt: Date.now() + 60_000,
        channels: asked.map(peer => ({ peer, channel: client.relayPairChannel(namespace, own, peer), token: `s.${n}.t` })),
      });
    },
  });
  try {
    await relay.connect();
    assert.equal(calls, 1);
    const internals = relay as unknown as {
      centrifuge: { _config: { getToken(ctx: object): Promise<string> } };
      subscriptions: Map<string, { _getToken(ctx: object): Promise<string> }>;
    };
    assert.equal(await internals.centrifuge._config.getToken({}), 'c.2.t');
    for (const subscription of internals.subscriptions.values()) assert.equal(await subscription._getToken({}), 's.2.t');
    // Channels renewing first also carry the connection's next token.
    for (const subscription of internals.subscriptions.values()) assert.equal(await subscription._getToken({}), 's.3.t');
    assert.equal(await internals.centrifuge._config.getToken({}), 'c.3.t');
    assert.equal(calls, 3);
  } finally { relay.close(); }
});

test('publications arrive in order when the socket hands over several messages at once', async () => {
  const [namespace, own, peer] = [id(), id(), id()];
  const channel = client.relayPairChannel(namespace, own, peer);
  let deliver = (_messages: object[]) => {};
  // Node's WebSocket emits all messages of one read without a pause; each can hold several lines.
  class Socket {
    onopen?: (event: object) => void; onmessage?: (event: { data: string }) => void;
    constructor() {
      deliver = messages => this.onmessage!({ data: messages.map(message => JSON.stringify(message)).join('\n') });
      setTimeout(() => this.onopen!({}));
    }
    send(text: string) {
      for (const line of text.split('\n')) {
        const command = JSON.parse(line) as { id: number; connect?: object; subscribe?: object };
        if (command.connect) setTimeout(() => deliver([{ id: command.id, connect: { client: 'c', version: '6' } }]));
        if (command.subscribe) setTimeout(() => deliver([{ id: command.id, subscribe: {} }]));
      }
    }
    close() {}
  }
  const relay = new client.RelayClient({
    brokerOrigin: 'https://broker.example', peers: [peer], identity: { namespace, peer: own, secret: id() }, websocket: Socket,
    fetch: async () => Response.json({ url: 'wss://relay.example/connection/websocket', token: jwtLike, expiresAt: Date.now() + 60_000,
      channels: [{ peer, channel, token: jwtLike }] }),
  });
  try {
    const [ch] = await relay.connect();
    const got: unknown[] = [];
    ch.onPublication(data => got.push(data));
    await ch.ready(5_000);
    const publications = (...data: number[]) => data.map(n => ({ push: { channel, pub: { data: n } } }));
    deliver(publications(1, 2, 3)); deliver(publications(4, 5, 6)); deliver(publications(7));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(got, [1, 2, 3, 4, 5, 6, 7]);
  } finally { relay.close(); }
});

test('a message that cannot be handled closes only its own channel', async t => {
  const [namespace, own, broken, healthy] = [id(), id(), id(), id()];
  const channel = (peer: string) => client.relayPairChannel(namespace, own, peer);
  let deliver = (_messages: object[]) => {};
  class Socket {
    onopen?: (event: object) => void; onmessage?: (event: { data: string }) => void;
    constructor() {
      deliver = messages => this.onmessage!({ data: messages.map(message => JSON.stringify(message)).join('\n') });
      setTimeout(() => this.onopen!({}));
    }
    send(text: string) {
      for (const line of text.split('\n')) {
        const command = JSON.parse(line) as { id: number; connect?: object; subscribe?: object; unsubscribe?: object };
        if (command.connect) setTimeout(() => deliver([{ id: command.id, connect: { client: 'c', version: '6' } }]));
        if (command.subscribe) setTimeout(() => deliver([{ id: command.id, subscribe: {} }]));
        if (command.unsubscribe) setTimeout(() => deliver([{ id: command.id, unsubscribe: {} }]));
      }
    }
    close() {}
  }
  const states: string[] = [], lost: string[] = [];
  const relay = new client.RelayClient({
    brokerOrigin: 'https://broker.example', peers: [broken, healthy], identity: { namespace, peer: own, secret: id() }, websocket: Socket,
    onState: state => states.push(state), onChannelLost: peer => lost.push(peer),
    fetch: async () => Response.json({ url: 'wss://relay.example/connection/websocket', token: jwtLike, expiresAt: Date.now() + 60_000,
      channels: [broken, healthy].map(peer => ({ peer, channel: channel(peer), token: jwtLike })) }),
  });
  t.after(() => relay.close());
  const logged = t.mock.method(console, 'error', () => {});
  const fault = new Error('a fault of the handler');
  const [first, second] = await relay.connect();
  let calls = 0;
  first.onPublication(() => { calls++; throw fault; });
  const got: unknown[] = [];
  second.onPublication(data => got.push(data));
  await Promise.all([first.ready(5_000), second.ready(5_000)]);
  const publication = (peer: string, data: number) => ({ push: { channel: channel(peer), pub: { data } } });
  deliver([publication(broken, 1), publication(broken, 2), publication(healthy, 3)]);
  await new Promise(resolve => setImmediate(resolve));
  deliver([publication(healthy, 4)]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(got, [3, 4]);
  assert.equal(calls, 1);
  assert.deepEqual(lost, [broken]);
  assert.deepEqual(states, ['connecting', 'connected']);
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(logged.mock.calls[0].arguments.at(-1), fault);
});
