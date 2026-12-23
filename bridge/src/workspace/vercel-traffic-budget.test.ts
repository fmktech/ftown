// Hosted-service traffic budget for a four-bridge workspace. The real rendezvous code runs against a fake broker that counts
// requests and bytes per operation over one simulated hour. Set FTOWN_TRAFFIC_REPORT=1 to print the per-operation table.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { beforeEach, type TestContext } from 'node:test';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { localWorkspaceMember } from './device.js';
import {
  activeWriter, createSigningKey, digest, installWriter, transaction, type WorkspaceMember, type WorkspaceSnapshot,
} from './authority.js';
import { createSignalRelay } from './bridge-signal-relay.js';
import type { RelayChannel, RelayClientOptions } from './pq/relay-client.js';
import { BrokerCooldownError, resetBrokerGates } from './pq/broker-gate.js';
import { RendezvousBroker, RendezvousBrokerError } from './rendezvous-client.js';
import { workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { BROKER_TOKEN_TTL_MS, newSignalId, parseBrokerRequest, relayLongExpiry, rendezvousAddress, rendezvousAuthority, rendezvousNamespace, type SignalFrame } from './rendezvous-wire.js';
import { PRESENCE_POLL_MS, WorkspaceRendezvous } from './rendezvous.js';

beforeEach(resetBrokerGates);

const HOUR = 60 * 60_000;
const offerSdp = 'v=0\r\na=candidate:1 1 UDP 1 192.0.2.13 12345 typ host\r\n';
const answerSdp = 'v=0\r\na=candidate:2 1 UDP 1 192.0.2.14 12345 typ host\r\n';

type Tally = Map<string, { requests: number; bytes: number; at: number[] }>;

/** Neon keeps its compute running for five minutes after the last query. */
const DATABASE_IDLE_MS = 5 * 60_000;
function databaseAwakeMs(tally: Tally): number {
  let awake = 0, until = 0;
  for (const at of [...tally.values()].flatMap(row => row.at).sort((a, b) => a - b)) {
    awake += at + DATABASE_IDLE_MS - Math.max(at, until);
    until = at + DATABASE_IDLE_MS;
  }
  return awake;
}

/** In-memory broker with the hosted route's semantics for credential, poll, signal, grant and relay requests. */
function fakeBroker(tally: Tally) {
  const mailbox: SignalFrame[] = [];
  const count = (key: string, bytes: number) => {
    const row = tally.get(key) ?? { requests: 0, bytes: 0, at: [] };
    row.at.push(Date.now()); row.requests++; row.bytes += bytes;
    tally.set(key, row);
  };
  const tokens = new Map<string, string>();
  const fetcher = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const body = String(init.body ?? '');
    const headers = Object.entries((init.headers ?? {}) as Record<string, string>).reduce((n, [k, v]) => n + k.length + v.length + 4, 0);
    const message = parseBrokerRequest(JSON.parse(body));
    assert.ok(message, 'the bridge sent a malformed broker request');
    const reply = (status: number, value: unknown) => {
      const text = JSON.stringify(value);
      const key = message.type === 'poll' ? `poll:${message.kind}` : message.type;
      count(key, String(input).length + headers + body.length + text.length);
      return new Response(text, { status, headers: { 'Content-Type': 'application/json' } });
    };
    switch (message.type) {
      case 'credential': {
        const token = `${message.namespace}.${message.peer}.1.${Date.now() + 60 * 60_000}.${'x'.repeat(43)}`;
        tokens.set(token, message.peer);
        return reply(200, { token, expiresAt: Date.now() + BROKER_TOKEN_TTL_MS });
      }
      case 'poll': {
        const peer = tokens.get(String((init.headers as Record<string, string>).Authorization).slice(7));
        if (!peer) return reply(401, { error: 'unauthorized' });
        const now = Date.now();
        for (const receipt of message.received) {
          const index = mailbox.findIndex(frame => frame.id === receipt.id && frame.from === receipt.from && frame.type === message.kind);
          if (index >= 0) mailbox.splice(index, 1);
        }
        const frames = mailbox.filter(frame => frame.to === peer && frame.type === message.kind && frame.expiresAt > now).slice(0, 8);
        if (message.kind === 'answer') for (const frame of frames) mailbox.splice(mailbox.indexOf(frame), 1);
        return reply(200, { frames });
      }
      case 'signal':
        mailbox.push(message.frame);
        return reply(200, { accepted: true });
      case 'grant':
        return reply(200, { accepted: true });
      case 'relay':
        return reply(200, { url: 'wss://relay.example/connection/websocket', token: 'a.b.c', expiresAt: relayLongExpiry(Date.now()), channels: [] });
    }
  };
  return { fetch: fetcher };
}

/**
 * Stands in for Centrifugo and RelayClient: one broker request to connect and one shortly before each token expiry to renew the connection
 * with its channels together, the cadence relay-client.test.ts asserts for the real client.
 */
function fakeRelayNetwork() {
  const subscribers = new Map<string, Set<{ self: string; deliver(data: unknown): void }>>();
  const key = (a: string, b: string) => [a, b].sort().join('|');
  return (options: RelayClientOptions) => {
    let renewal: ReturnType<typeof setTimeout> | undefined;
    const renew = () => { renewal = setTimeout(() => { void request(); renew(); }, relayLongExpiry(Date.now()) - 10_000 - Date.now()); };
    const joined: { key: string; entry: { self: string; deliver(data: unknown): void } }[] = [];
    const request = () => options.fetch('https://broker.example/api/workspace/rendezvous', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'relay', ...options.identity, peers: options.peers, lifetime: 'long' }),
    });
    return {
      async connect(): Promise<RelayChannel[]> {
        await request();
        renew();
        return options.peers.map(peer => {
          const listeners: ((data: unknown) => void)[] = [];
          const entry = { self: options.identity.peer, deliver: (data: unknown) => { for (const listener of listeners) listener(data); } };
          const channelKey = key(options.identity.peer, peer);
          const set = subscribers.get(channelKey) ?? new Set();
          set.add(entry); subscribers.set(channelKey, set);
          joined.push({ key: channelKey, entry });
          return {
            peer, channel: channelKey, ready: async () => undefined,
            publish: async (data: unknown) => {
              for (const other of subscribers.get(channelKey) ?? []) if (other !== entry) queueMicrotask(() => other.deliver(data));
            },
            onPublication: (listener: (data: unknown) => void) => { listeners.push(listener); },
          };
        });
      },
      close() {
        clearTimeout(renewal);
        for (const { key: channelKey, entry } of joined) subscribers.get(channelKey)?.delete(entry);
      },
    };
  };
}

interface Run { tally: Tally; dialed: boolean }

/**
 * Four bridges, three always online and linked with each other, the fourth asleep for the first half hour. It then wakes, and
 * dials one online bridge over the broker path; afterwards every pair is linked.
 */
async function simulateHour(t: TestContext, wakes: boolean): Promise<Run> {
  const root = await mkdtemp(join(tmpdir(), 'ftown-traffic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceId = newSignalId();
  const dirs = ['a', 'b', 'c', 'd'].map(name => join(root, name));
  const members: WorkspaceMember[] = [];
  for (const dir of dirs) members.push(await localWorkspaceMember(dir, workspaceId));
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const tally: Tally = new Map();
  const broker = fakeBroker(tally);
  t.mock.method(globalThis, 'fetch', broker.fetch);
  const roster: WorkspaceSnapshot = {
    workspaceId, generation: 1, revision: 1, head: newSignalId(), policy: 'strict', writerId: members[3].id,
    leaseUntil: Date.now() + 2 * HOUR, members, revoked: [], rendezvousNamespace: newSignalId(),
  };
  const relays = fakeRelayNetwork();
  const awake = new Set([0, 1, 2]);
  const linked = (index: number) => () => [...awake].filter(other => other !== index).map(other => members[other].id);
  const nodes: WorkspaceRendezvous[] = [];
  const start = (index: number) => {
    const node = new WorkspaceRendezvous({
      dataDir: dirs[index], snapshot: () => roster, memberId: members[index].id, signingKey: loadPeerPqIdentity(dirs[index])!.key,
      localOnly: false, brokerOrigin: 'https://broker.example', presence: true, linked: linked(index),
      accept: async () => ({ sdp: answerSdp }),
      introduce: async () => { throw new Error('No introducer'); },
      signalRelay: onFrame => createSignalRelay({ brokerOrigin: 'https://broker.example', onFrame, client: relays }),
    });
    nodes[index] = node;
    node.start();
  };
  t.after(() => nodes.forEach(node => node?.close()));
  [0, 1, 2].forEach(start);
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
  const advance = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 250) { t.mock.timers.tick(250); await flush(); }
  };
  await advance(HOUR / 2);
  if (!wakes) { await advance(HOUR / 2); return { tally, dialed: true }; }
  start(3);
  await advance(5_000);
  const dial = nodes[3].exchange(members[0].id, { pairId: randomUUID(), sdp: offerSdp }, 'broker');
  let dialed = false;
  void dial.then(answer => { dialed = answer.sdp === answerSdp; }, () => undefined);
  await advance(20_000);
  awake.add(3);
  await advance(HOUR / 2 - 25_000);
  return { tally, dialed };
}

const totals = (tally: Tally) => [...tally.values()].reduce((sum, row) => ({
  requests: sum.requests + row.requests, bytes: sum.bytes + row.bytes }), { requests: 0, bytes: 0 });

// Measured with this same harness on the code before relay signalling (origin/main at 7051b383).
const BEFORE = {
  wakes: { requests: 1_853, bytes: 606_628 },
  asleep: { requests: 3_639, bytes: 1_122_789 },
};

for (const scenario of ['wakes', 'asleep'] as const) test(`a four-bridge workspace stays within its hosted request budget for an hour (fourth bridge ${scenario === 'wakes' ? 'wakes at half past' : 'asleep'})`, {
  skip: !workspaceRendezvousCryptoAvailable(), timeout: 120_000,
}, async t => {
  const { tally, dialed } = await simulateHour(t, scenario === 'wakes');
  const before = BEFORE[scenario];
  const total = totals(tally);
  if (process.env.FTOWN_TRAFFIC_REPORT === '1') {
    console.log(JSON.stringify({ scenario, total, byOperation: Object.fromEntries([...tally].sort().map(([key, { requests, bytes }]) => [key, { requests, bytes }])) }, null, 1));
  }
  assert.equal(dialed, true, 'the waking bridge could not reach an online bridge');
  // Budget: more than ten times below the measured baseline, for both request count and bytes.
  assert.ok(total.requests * 10 < before.requests, `requests ${total.requests} exceed the budget`);
  assert.ok(total.bytes * 10 < before.bytes, `bytes ${total.bytes} exceed the budget`);
  assert.ok(total.requests <= 250, `requests ${total.requests} exceed 250 per hour`);
});

// Hosted requests a dashboard tab or installed app makes per hour in steady state, mirrored from the UI (each is asserted by
// that component's own test): one relay connection per bridge session (renewed once per relay token lifetime), the app
// version check (AppUpdateNotice, at most hourly per browser profile, shared across tabs), and no broker roster refresh while a bridge session is open
// (PqWorkspace fetches the roster over that session).
// Five open, visible dashboard tabs or installed apps, each holding one session per bridge.
const OPEN_DASHBOARDS = 5;
const APP_VERSION_CHECKS_PER_HOUR = 1;

test('steady state with every bridge linked and five open dashboards stays within 10 hosted requests per hour (ceiling 40)', {
  skip: !workspaceRendezvousCryptoAvailable(), timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-traffic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirs = ['a', 'b', 'c', 'd'].map(name => join(root, name));
  // The writer holds a real writer key. Without one its grant refresh can never finish, and every simulated three-second
  // check reopens its ledger database.
  const signing = createSigningKey();
  const workspaceId = digest(Buffer.from(signing.publicKey, 'base64url'));
  const members: WorkspaceMember[] = [];
  for (const dir of dirs) members.push(await localWorkspaceMember(dir, workspaceId));
  installWriter(dirs[0], signing, members[0], 'strict');
  const authority = rendezvousAuthority(transaction(dirs[0], activeWriter), workspaceId);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const tally: Tally = new Map();
  const broker = fakeBroker(tally);
  t.mock.method(globalThis, 'fetch', broker.fetch);
  const roster: WorkspaceSnapshot = {
    workspaceId, generation: 1, revision: 1, head: newSignalId(), policy: 'strict', writerId: members[0].id,
    leaseUntil: Date.now() + 9 * HOUR, members, revoked: [], rendezvousNamespace: rendezvousNamespace(authority),
  };
  const relays = fakeRelayNetwork();
  const nodes: WorkspaceRendezvous[] = [];
  const open: { close(): void }[] = [];
  t.after(() => { nodes.forEach(node => node.close()); open.forEach(client => client.close()); });
  for (const [index, dir] of dirs.entries()) {
    const node = new WorkspaceRendezvous({
      dataDir: dir, snapshot: () => roster, memberId: members[index].id, signingKey: loadPeerPqIdentity(dir)!.key,
      localOnly: false, brokerOrigin: 'https://broker.example', presence: true,
      linked: () => members.filter((_, other) => other !== index).map(member => member.id),
      accept: async () => ({ sdp: answerSdp }),
      introduce: async () => { throw new Error('No introducer'); },
      signalRelay: onFrame => createSignalRelay({ brokerOrigin: 'https://broker.example', onFrame, client: relays }),
    });
    nodes.push(node);
    node.start();
  }
  const address = () => newSignalId();
  const identity = (peer: string) => ({ namespace: roster.rendezvousNamespace!, peer, secret: newSignalId() });
  // Each bridge serves enrolled browsers over one relay connection (browser-relay.ts); the tab holds one per bridge session.
  const browsers = Array.from({ length: OPEN_DASHBOARDS }, address);
  const relayClient = (self: string, peers: string[]) => {
    const client = relays({ brokerOrigin: 'https://broker.example', fetch: broker.fetch, identity: identity(self), peers });
    open.push(client);
    void client.connect();
  };
  const bridgeAddresses = members.map(() => address());
  for (const own of bridgeAddresses) relayClient(own, browsers);
  for (const browser of browsers) for (const target of bridgeAddresses) relayClient(browser, [target]);
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
  // Every bridge wakes once per PRESENCE_POLL_MS, so smaller steps only add idle turns of the event loop.
  const advance = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += PRESENCE_POLL_MS) { t.mock.timers.tick(PRESENCE_POLL_MS); await flush(); }
  };
  // Let start-up settle, then measure the steady state.
  await advance(10 * 60_000);
  assert.equal(tally.get('grant')?.requests, members.length, 'the writer publishes each grant once');
  tally.clear();
  // Two whole relay token periods, averaged per hour.
  await advance(7 * HOUR);
  const total = totals(tally).requests / 7 + APP_VERSION_CHECKS_PER_HOUR;
  if (process.env.FTOWN_TRAFFIC_REPORT === '1') {
    console.log(JSON.stringify({ scenario: 'steady', total, version: APP_VERSION_CHECKS_PER_HOUR, byOperation: Object.fromEntries([...tally].sort().map(([key, { requests, bytes }]) => [key, { requests, bytes }])) }, null, 1));
  }
  assert.equal(tally.get('poll:offer')?.requests ?? 0, 0, 'linked bridges must not poll the offer mailbox');
  // Every renewal shares two wakes of the database.
  assert.ok(databaseAwakeMs(tally) <= 12 * 60_000, `the database is awake ${databaseAwakeMs(tally) / 60_000} minutes in seven hours`);
  assert.ok(total <= 10, `steady state makes ${total} hosted requests per hour`);
});

/** Two linked bridges online for several hours while the other two are away. */
async function twoAway(t: TestContext, hours: number, options: { relay: boolean; fetch?: typeof fetch }) {
  const root = await mkdtemp(join(tmpdir(), 'ftown-traffic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceId = newSignalId();
  const dirs = ['a', 'b', 'c', 'd'].map(name => join(root, name));
  const members: WorkspaceMember[] = [];
  for (const dir of dirs) members.push(await localWorkspaceMember(dir, workspaceId));
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const tally: Tally = new Map();
  t.mock.method(globalThis, 'fetch', options.fetch ?? fakeBroker(tally).fetch);
  const roster: WorkspaceSnapshot = {
    workspaceId, generation: 1, revision: 1, head: newSignalId(), policy: 'strict', writerId: members[3].id,
    leaseUntil: Date.now() + (hours + 1) * HOUR, members, revoked: [], rendezvousNamespace: newSignalId(),
  };
  const relays = fakeRelayNetwork();
  const nodes = [0, 1].map(index => new WorkspaceRendezvous({
    dataDir: dirs[index], snapshot: () => roster, memberId: members[index].id, signingKey: loadPeerPqIdentity(dirs[index])!.key,
    localOnly: false, brokerOrigin: 'https://broker.example', presence: true, linked: () => [members[1 - index].id],
    accept: async () => ({ sdp: answerSdp }),
    introduce: async () => { throw new Error('No introducer'); },
    signalRelay: options.relay ? onFrame => createSignalRelay({ brokerOrigin: 'https://broker.example', onFrame, client: relays }) : null,
  }));
  t.after(() => nodes.forEach(node => node.close()));
  nodes.forEach(node => node.start());
  for (let elapsed = 0; elapsed < hours * HOUR; elapsed += 1000) {
    t.mock.timers.tick(1000);
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  }
  return tally;
}

for (const relay of [true, false]) test(`bridges that are away let the hosted database sleep (${relay ? 'relay channel open' : 'mailbox only'})`, {
  skip: !workspaceRendezvousCryptoAvailable(), timeout: 120_000,
}, async t => {
  const tally = await twoAway(t, 7, { relay });
  const requests = totals(tally).requests, awake = databaseAwakeMs(tally) / 60_000;
  if (process.env.FTOWN_TRAFFIC_REPORT === '1') console.log(JSON.stringify({ scenario: 'away', relay, requests, awakeMinutes: awake }));
  assert.ok(requests <= (relay ? 10 : 120), `${requests} requests in seven hours`);
  assert.ok(awake <= (relay ? 20 : 120), `the database is awake ${awake} minutes in seven hours`);
});

test('a broker outage does not turn into a request storm', {
  skip: !workspaceRendezvousCryptoAvailable(), timeout: 120_000,
}, async t => {
  let calls = 0;
  await twoAway(t, 1, { relay: false, fetch: async () => { calls++; return Response.json({ error: 'unavailable' }, { status: 503 }); } });
  assert.ok(calls >= 10 && calls <= 30, `${calls} requests during an hour-long outage`);
  // The measurement can finish after the previous randomized cooldown expires. Establish a
  // fresh failure before checking that another client shares the resulting cooldown.
  resetBrokerGates();
  const request = { type: 'grant' as const, authority: newSignalId(), peer: newSignalId(), revision: 1, grant: null };
  const beforeFailure = calls;
  await assert.rejects(new RendezvousBroker('https://broker.example').grant(request, new AbortController().signal), RendezvousBrokerError);
  assert.equal(calls, beforeFailure + 1);
  await assert.rejects(new RendezvousBroker('https://broker.example').grant(request, new AbortController().signal), BrokerCooldownError);
  assert.equal(calls, beforeFailure + 1);
});
