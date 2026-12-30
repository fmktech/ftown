import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, afterEach } from 'node:test';
import { createPeerPqIdentity } from '../peer-pq-identity.js';
import {
  BrowserSessionServer, type BrowserSessionApplication, type BrowserSessionAuthority, type Limits, type SessionContext,
} from './browser-session.js';
import { carrierPair, type ByteCarrier } from './pq/carrier.js';
import type { WorkspaceSnapshot } from './pq/ledger-core.js';
import {
  beginTls, connectBrowserSession, connectPairingSession, type BegunTls, type BrowserSession, type TlsClientEngine, type TlsEngine,
} from './pq/session-client.js';
import { pageStreams } from './browser-relay.js';
import { RelayStreamMux, relayCarrier } from './pq/relay-stream.js';
import { ANSWER_PARTS_REQUEST, MAX_RPC_IN_FLIGHT, encodeMessage, FrameDecoder, type PasskeyAssertion, type RpcPath } from './pq/session-protocol.js';
import { waitUntil } from '../wait-until.test.js';
import { PeerConnection, cleanup, type DataChannel } from 'node-datachannel';
import { AddressedListener, type AddressedDoor } from '../direct-transport/addressed-listener.js';
import { loadOrCreateDtlsIdentity } from '../direct-transport/dtls-identity.js';
import { freePort } from '../free-port.test.js';
import { carryLocal } from './browser-rtc.js';
import { openLocalDoor } from './local-door.js';
import { localName } from './local-way.js';

const wasmDir = new URL('../../../ui/wasm/ftown-tls/', import.meta.url);
const { loadFtownTls } = await import(new URL('ftown-tls.node.mjs', wasmDir).href);
const lib: TlsEngine & { sha256(b: Uint8Array): Uint8Array } = await loadFtownTls(readFileSync(new URL('dist/ftown-tls.wasm', wasmDir)));
const hooks = { sha256: (b: Uint8Array) => lib.sha256(b) };

const generateMlDsa = generateKeyPairSync as unknown as (type: 'ml-dsa-87') => { publicKey: KeyObject; privateKey: KeyObject };
const newId = () => randomBytes(32).toString('base64url');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const dirs: string[] = [];
after(() => { cleanup(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
async function identity() {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-browser-session-'));
  dirs.push(dir);
  const { cert, key } = await createPeerPqIdentity(dir);
  const x509 = new X509Certificate(cert);
  return {
    cert, key,
    spki: new Uint8Array(x509.publicKey.export({ type: 'spki', format: 'der' })),
    certSha256: new Uint8Array(createHash('sha256').update(x509.raw).digest()),
  };
}
const bridgeIdentity = await identity();
const otherIdentity = await identity();

function device() {
  const { publicKey, privateKey } = generateMlDsa('ml-dsa-87');
  return { id: newId(), privateKey, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') };
}
function passkey() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  return { credentialId: randomBytes(16).toString('base64url'), publicKey: point.toString('base64url'), privateKey };
}
const ORIGIN = 'https://app.example.test', RP_ID = 'app.example.test';
function assertion(key: { privateKey: KeyObject }, challenge: Uint8Array, origin = ORIGIN): PasskeyAssertion {
  const authenticatorData = Buffer.concat([createHash('sha256').update(RP_ID).digest(), Buffer.from([0x05, 0, 0, 0, 1])]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: Buffer.from(challenge).toString('base64url'), origin }));
  const signature = sign('sha256', Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]), key.privateKey);
  return { authenticatorData: authenticatorData.toString('base64url'), clientDataJSON: clientDataJSON.toString('base64url'), signature: signature.toString('base64url') };
}

interface Fixture {
  workspaceId: string; bridgeId: string; account: string; account2: string;
  a: ReturnType<typeof device>; b: ReturnType<typeof device>; c: ReturnType<typeof device>;
  pk: ReturnType<typeof passkey>; pk2: ReturnType<typeof passkey>; pkOther: ReturnType<typeof passkey>;
  snap: WorkspaceSnapshot; bundle: unknown; clock: { wall: number; mono: number };
  membership: Set<() => void>; writer: boolean; inviteActive: boolean; pairCalls: { op: string; body: unknown }[];
  pairResult: (op: string, body: unknown) => Promise<unknown>;
  calls: { rpc: { ctx: SessionContext; path: RpcPath; packet: unknown }[]; sockets: number; offers: number };
  /** What the application was given, in its order. */
  taken: unknown[];
  /** How often this computer has stood still. */
  stops: number;
  authority: BrowserSessionAuthority; server: BrowserSessionServer; fire(): void;
  /** Lets this much time pass for those who wait for a place. */
  pass(ms: number): void;
}

// Every fixture and carrier is released after each test, including when an assertion failed.
const live: { carriers: ByteCarrier[]; servers: BrowserSessionServer[] } = { carriers: [], servers: [] };
afterEach(() => {
  for (const carrier of live.carriers.splice(0)) carrier.close();
  for (const server of live.servers.splice(0)) server.close();
});

function fixture(options: { limits?: Partial<Limits>; identity?: { cert: string; key: string }; floodBytes?: number } = {}): Fixture {
  const workspaceId = newId(), bridgeId = newId(), account = newId(), account2 = newId();
  const a = device(), b = device(), c = device();
  const pk = passkey(), pk2 = passkey(), pkOther = passkey();
  const clock = { wall: 1_800_000_000_000, mono: 1_000 };
  const member = (id: string, role: string, publicKey: string, acct?: string) => ({ id, role, publicKey, label: 'x', ...(acct ? { account: acct } : {}) });
  const snap = {
    workspaceId, generation: 1, revision: 3, head: newId(), policy: 'strict', writerId: bridgeId, leaseUntil: clock.wall + 86_400_000,
    members: [member(bridgeId, 'bridge', Buffer.from(bridgeIdentity.spki).toString('base64url')), member(a.id, 'pq-browser', a.publicKey, account),
      member(b.id, 'pq-browser', b.publicKey, account), member(c.id, 'pq-browser', c.publicKey, account2)],
    revoked: [], delegationVersion: 4, browserDevices: { version: 1, origin: ORIGIN, rpId: RP_ID },
    accounts: [{ id: account, credentials: [{ credentialId: pk.credentialId, publicKey: pk.publicKey }, { credentialId: pk2.credentialId, publicKey: pk2.publicKey }], revokedCredentials: [] },
      { id: account2, credentials: [{ credentialId: pkOther.credentialId, publicKey: pkOther.publicKey }], revokedCredentials: [] }],
  } as unknown as WorkspaceSnapshot;
  const f = {
    workspaceId, bridgeId, account, account2, a, b, c, pk, pk2, pkOther, snap, clock,
    bundle: { kind: 'bundle', filler: 'q"'.repeat(150_000), n: [1, 2, 3] },
    membership: new Set<() => void>(), writer: true, inviteActive: true, pairCalls: [] as { op: string; body: unknown }[],
    pairResult: async (op: string, body: unknown): Promise<unknown> => ({ echo: op, body }),
    calls: { rpc: [] as { ctx: SessionContext; path: RpcPath; packet: unknown }[], sockets: 0, offers: 0 }, taken: [], stops: 0,
  } as Fixture;
  f.authority = {
    workspaceId, bridgeMemberId: bridgeId, identity: options.identity ?? bridgeIdentity,
    snapshot: () => f.snap, exportBundle: () => f.bundle as never, isWriter: () => f.writer,
    onMembershipChanged(listener) { f.membership.add(listener); return () => f.membership.delete(listener); },
    pairing: {
      inviteActive: () => f.inviteActive,
      request: async (op, body) => { f.pairCalls.push({ op, body }); return f.pairResult(op, body); },
    },
  };
  const timers = new Set<{ at: number; run(): void }>();
  const application: BrowserSessionApplication = {
    async rpc(ctx, path, packet) { f.taken.push(packet); f.calls.rpc.push({ ctx, path, packet }); return { status: 200, body: { echo: packet } }; },
    openSocket(_ctx, _id, peer) {
      f.calls.sockets++;
      return {
        receive(data) {
          f.taken.push(data);
          if (data === 'flood') { for (let i = 0; i < 100; i++) peer.send('z'.repeat(100_000)); return; }
          peer.send('echo:' + data);
        },
        close() {},
      };
    },
    async acceptOffer(_ctx, _id, sdp) { f.calls.offers++; return { sdp: 'answer:' + sdp }; },
  };
  f.server = new BrowserSessionServer(f.authority, application, {
    now: () => f.clock.wall, monotonic: () => f.clock.mono, limits: options.limits, stops: () => f.stops,
    schedule(run, ms) { const timer = { at: f.clock.mono + ms, run }; timers.add(timer); return () => timers.delete(timer); },
  });
  f.pass = ms => {
    f.clock.mono += ms;
    for (const timer of [...timers]) if (timer.at <= f.clock.mono && timers.delete(timer)) timer.run();
  };
  live.servers.push(f.server);
  f.fire = () => { for (const listener of f.membership) listener(); };
  return f;
}

/** Wraps the WASM engine so a test can rewrite or observe the plaintext the client writes. */
function tamperingEngine(rewrite: (plaintext: Uint8Array) => Uint8Array): TlsEngine {
  return {
    tlsClient(pins) {
      const inner = lib.tlsClient(pins);
      return new Proxy(inner, {
        get(target, key) {
          if (key === 'write') return (bytes: Uint8Array) => target.write(rewrite(bytes));
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as TlsClientEngine;
    },
  };
}
const decode = (frame: Uint8Array) => JSON.parse(Buffer.from(frame.subarray(4)).toString());
function rewriteHello(change: (hello: Record<string, unknown>) => Record<string, unknown> | Uint8Array, record?: Uint8Array[]): TlsEngine {
  let done = false;
  return tamperingEngine(bytes => {
    if (done) return bytes;
    done = true;
    record?.push(new Uint8Array(bytes));
    const out = change(decode(bytes));
    return out instanceof Uint8Array ? out : encodeMessage(out);
  });
}

function connect(f: Fixture, options: {
  who?: ReturnType<typeof device>; account?: string; tls?: TlsEngine; carrier?: ByteCarrier; peer?: ByteCarrier; spki?: Uint8Array;
  certSha256?: Uint8Array | null; bridgeId?: string; workspaceId?: string; signer?: (m: Uint8Array) => Promise<Uint8Array>;
  expect?: { memberId?: string }; timeoutMs?: number; kind?: 'relay' | 'direct'; begun?: BegunTls;
  /** Comes over the fixed port: the device that knocked, and its address. */
  local?: { memberId: string; address: string };
} = {}) {
  const who = options.who ?? f.a;
  const [client, server, control] = carrierPair({ kind: options.kind });
  live.carriers.push(client, server);
  if (options.local) f.server.acceptLocal(options.peer ?? server, options.local); else f.server.accept(options.peer ?? server, options.expect);
  const signs = { count: 0 };
  const session = connectBrowserSession({
    tls: options.tls ?? lib, carrier: options.carrier ?? client, hooks,
    workspaceId: options.workspaceId ?? f.workspaceId,
    bridge: { memberId: options.bridgeId ?? f.bridgeId, spki: options.spki ?? bridgeIdentity.spki,
      ...(options.certSha256 === null ? {} : { certSha256: options.certSha256 ?? bridgeIdentity.certSha256 }) },
    device: {
      memberId: who.id, accountId: options.account ?? f.account,
      sign: async message => { signs.count++; return options.signer ? options.signer(message) : new Uint8Array(sign(null, message, who.privateKey)); },
    },
    view: { generation: 1, revision: 3, head: f.snap.head }, timeoutMs: options.timeoutMs ?? 5000, begun: options.begun,
  });
  return { session, control, signs, client, server };
}
const unlockWith = (key: ReturnType<typeof passkey>, opts: { credentialId?: string } = {}) =>
  async (challenge: Uint8Array) => ({ credentialId: opts.credentialId ?? key.credentialId, assertion: assertion(key, challenge) });
async function unlocked(f: Fixture, options: Parameters<typeof connect>[1] = {}) {
  const c = connect(f, options);
  const session = await c.session;
  await session.unlock(unlockWith(f.pk));
  return { ...c, session };
}
function closed(session: BrowserSession) {
  return new Promise<Error | undefined>(resolve => session.onClose(resolve));
}

test('a ping is answered by the computer over the same connection, and fails with it', async () => {
  const f = fixture();
  const { session, control } = await unlocked(f);
  await session.ping();
  await Promise.all([session.ping(), session.ping()]);
  control.inject('a', 'stall');
  const lost = session.ping();
  session.close();
  await assert.rejects(lost);
  await assert.rejects(session.ping());
});

test('an unlocked browser detects a silent carrier after a bridge disappears', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture();
  const { session, control } = await unlocked(f);
  let reason: Error | undefined;
  session.onClose(error => { reason = error; });
  control.inject('a', 'stall');
  t.mock.timers.tick(30_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.unlockState.unlocked, true);
  t.mock.timers.tick(30_000);
  assert.match(reason?.message ?? '', /heartbeat/i);
});

/** What an older computer gets to hear: a question that it does not know. */
const withoutParts = () => tamperingEngine(bytes => {
  const message = decode(bytes);
  return message.packet?.type === ANSWER_PARTS_REQUEST.type ? encodeMessage({ ...message, packet: { type: 'unknown' } }) : bytes;
});

/** Notes what the page receives, in the order of the line. */
function listening(tls: TlsEngine, heard: Record<string, unknown>[]): TlsEngine {
  return { tlsClient(pins) {
    const inner = tls.tlsClient(pins), decoder = new FrameDecoder();
    return new Proxy(inner, { get(target, key) {
      if (key === 'read') return () => { const chunks = target.read(); for (const chunk of chunks) heard.push(...decoder.push(chunk)); return chunks; };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) as TlsClientEngine;
  } };
}

const LARGE = 'é😀"\\'.repeat(20_000);
for (const [what, kind, older] of [['between the parts of a large answer', 'direct', false], ['behind a large answer of an older computer', 'direct', true], ['behind a large answer over the relay', 'relay', false]] as const) {
  test(`what a terminal prints goes ${what}`, async () => {
    const f = fixture(), heard: Record<string, unknown>[] = [];
    const { session } = await unlocked(f, { kind, tls: listening(older ? withoutParts() : lib, heard) });
    const socket = await session.openSocket('one'), seen: string[] = []; socket.onMessage(data => seen.push(data));
    await session.ping(); heard.length = 0;
    const answer = session.rpc('events', { text: LARGE });
    await waitUntil(() => f.calls.rpc.some(call => call.path === 'events')); // The computer has the question before the letter.
    await socket.send('x');
    assert.deepEqual(await answer, { status: 200, body: { echo: { text: LARGE } } });
    await waitUntil(() => seen.length === 1);
    const order = heard.map(message => message.t), letter = order.indexOf('ws');
    if (what.startsWith('between')) assert.ok(letter < order.lastIndexOf('rpc-part') && letter > order.indexOf('rpc-part') && !order.includes('rpc'), order.join());
    else assert.deepEqual(order, ['rpc', 'ws']);
    heard.length = 0;
    assert.deepEqual(await session.rpc('envelope', { small: 1 }), { status: 200, body: { echo: { small: 1 } } });
    assert.ok(heard.some(message => message.t === 'rpc') && !heard.some(message => message.t === 'rpc-part'), 'a small answer is not cut');
  });
}

/** Holds back what the page says about how far it has read, so that a large answer stays in its middle. */
function reading() {
  let held = true;
  return { goOn() { held = false; }, tls: tamperingEngine(bytes => {
    const message = decode(bytes);
    return held && message.t === 'pong' && message.id.startsWith('part-') ? encodeMessage({ t: 'pong', id: 'later' }) : bytes;
  }) };
}
const middle = async (f: Fixture, heard: Record<string, unknown>[]) => { await waitUntil(() => heard.some(message => message.t === 'rpc-part')); assert.ok(!heard.some(message => message.last)); };

for (const lost of ['direct', 'relay'] as const) test(`the ${lost} session ends in the middle of large answers: each answer stays on the session that asked`, async () => {
  const f = fixture(), heard: Record<string, unknown>[] = [], over: Record<string, unknown>[] = [];
  const relay = await unlocked(f, { tls: listening(lib, over) }), direct = await connect(f, { kind: 'direct', tls: listening(reading().tls, heard) }).session;
  await direct.ping();
  const near = direct.rpc('events', { near: LARGE }); near.catch(() => {});
  await middle(f, heard);
  if (lost === 'direct') {
    direct.close();
    await assert.rejects(near, /closed/i);
    assert.deepEqual(await relay.session.rpc('events', { far: LARGE }), { status: 200, body: { echo: { far: LARGE } } });
  } else {
    relay.session.close();
    await assert.rejects(relay.session.rpc('events', {}), /closed/i);
    await direct.ping(); // Its answer goes on where it is.
  }
  assert.ok(!over.some(message => message.t === 'rpc-part'));
  assert.equal(f.calls.rpc.filter(call => (call.packet as { near?: string }).near).length, 1);
});

type Part = { t: 'rpc-part'; id: number; seq: number; last: boolean; data: string };
/** Changes the parts that the page receives; every other message stays. */
function wrongParts(change: (part: Part) => object[]): TlsEngine {
  return { tlsClient(pins) {
    const inner = lib.tlsClient(pins), decoder = new FrameDecoder();
    return new Proxy(inner, { get(target, key) {
      if (key === 'read') return () => target.read().flatMap(chunk => decoder.push(chunk)).flatMap(message => message.t === 'rpc-part' ? change(message as Part) : [message]).map(encodeMessage);
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) as TlsClientEngine;
  } };
}
const only = (seq: number, change: (part: Part) => object) => (part: Part) => [part.seq === seq ? change(part) : part];
for (const [what, change] of [
  ['one is missing', part => part.seq === 1 ? [] : [part]],
  ['one comes twice', part => part.seq === 1 ? [part, part] : [part]],
  ['the first is not the first', only(0, part => ({ ...part, seq: 1 }))],
  ['one belongs to another call that waits', only(1, part => ({ ...part, id: part.id + 1 }))],
  ['all belong to no call, and none is the last', part => [{ ...part, id: part.id + 9, last: false }]],
  ['one is larger than a part can be', only(1, part => ({ ...part, data: 'x'.repeat(8_001) }))],
  ['one is empty', only(1, part => ({ ...part, data: '' }))],
  ['they never end', part => part.seq === 0 ? Array.from({ length: 40 }, (_, seq) => ({ ...part, seq, last: false, data: 'x'.repeat(8_000) })) : []],
  ['together they are no message', only(0, part => ({ ...part, last: true }))],
  ['together they answer another call', only(0, part => ({ ...part, last: true, data: JSON.stringify({ t: 'rpc', id: part.id + 1, status: 200 }) }))],
  ['together they are not an answer', part => part.seq === 0 ? [{ ...part, last: true, data: JSON.stringify({ t: 'error', id: part.id, code: 'locked' }) }] : []],
] as [string, (part: Part) => object[]][]) test(`parts of an answer where ${what} end the session, and nothing of them is given out`, async () => {
  const f = fixture(), { session } = await unlocked(f, { kind: 'direct', tls: wrongParts(change) });
  await session.ping();
  const ended = closed(session), given: unknown[] = [];
  // Even text: with a part too few or too many it would still be a message.
  const calls = [session.rpc('events', { text: 'x'.repeat(100_000) }), session.rpc('events', { other: 1 })].map(call => call.then(value => given.push(value), () => {}));
  await ended; await Promise.all(calls);
  assert.deepEqual(given, []);
});

/** A page from before: it does not ask for parts. Here another call goes out in place of the question. */
const olderPage = () => tamperingEngine(bytes => {
  const message = decode(bytes);
  return message.packet?.type === ANSWER_PARTS_REQUEST.type ? encodeMessage({ ...message, packet: 'a call of an older page' }) : bytes;
});
for (const kind of ['relay', 'direct'] as const) test(`an older page gets whole answers from this computer (${kind})`, async () => {
  const f = fixture(), heard: Record<string, unknown>[] = [], { session } = await unlocked(f, { kind, tls: listening(olderPage(), heard) });
  await session.ping(); heard.length = 0;
  assert.deepEqual(await session.rpc('events', { text: LARGE }), { status: 200, body: { echo: { text: LARGE } } });
  assert.deepEqual(heard.map(message => message.t), ['rpc']);
});

test('over the relay a page says and hears the same as before there were parts', async () => {
  const f = fixture(), said: string[] = [], heard: Record<string, unknown>[] = [];
  const { session } = await unlocked(f, { tls: listening(tamperingEngine(bytes => { said.push(decode(bytes).t); return bytes; }), heard) });
  await session.rpc('events', { text: LARGE }); await session.rpc('events', { small: 1 });
  assert.deepEqual(said, ['hello', 'unlock', 'rpc', 'rpc']);
  assert.deepEqual(heard.map(message => message.t), ['welcome', 'unlocked', 'rpc', 'rpc']);
});

test('many answers one after another, small and large: none keeps its place among the open calls', async () => {
  const f = fixture(), { session } = await unlocked(f, { kind: 'direct' });
  await session.ping();
  for (let n = 0; n <= 2 * MAX_RPC_IN_FLIGHT; n++) {
    const body = { n, text: n % 2 ? 'x'.repeat(20_000) : '' };
    assert.deepEqual(await session.rpc('events', body), { status: 200, body: { echo: body } });
  }
});

test('a lock while the page asks for parts: it asks again after the next unlocking', async () => {
  const f = fixture(), heard: Record<string, unknown>[] = []; let asked = 0;
  // The first question never gets an answer.
  const { session } = await unlocked(f, { kind: 'direct', tls: listening(tamperingEngine(bytes => {
    return decode(bytes).packet?.type === ANSWER_PARTS_REQUEST.type && ++asked === 1 ? encodeMessage({ t: 'pong', id: 'lost' }) : bytes;
  }), heard) });
  await session.ping(); assert.equal(asked, 1);
  f.clock.wall += 30 * 86_400_000 + 1; f.clock.mono += 30 * 86_400_000 + 1;
  f.snap = { ...f.snap, leaseUntil: f.clock.wall + 86_400_000 };
  await assert.rejects(session.rpc('events', 'too late'), /locked/);
  await session.unlock(unlockWith(f.pk));
  assert.deepEqual(await session.rpc('events', { text: LARGE }), { status: 200, body: { echo: { text: LARGE } } });
  assert.ok(heard.some(message => message.t === 'rpc-part')); assert.equal(asked, 2);
});

test('several large answers at once: each arrives whole, one after the other, and what a terminal prints goes in between', async () => {
  const f = fixture(), heard: Record<string, unknown>[] = [], { session } = await unlocked(f, { kind: 'direct', tls: listening(lib, heard) });
  const socket = await session.openSocket('one'), seen: string[] = []; socket.onMessage(data => seen.push(data));
  await session.ping(); heard.length = 0;
  const answers = [1, 2, 3, 4].map(n => session.rpc('events', { n, text: LARGE }));
  await waitUntil(() => f.calls.rpc.filter(call => call.path === 'events').length === 4);
  await socket.send('x');
  assert.deepEqual(await Promise.all(answers), [1, 2, 3, 4].map(n => ({ status: 200, body: { echo: { n, text: LARGE } } })));
  const parts = heard.filter(message => message.t === 'rpc-part').map(message => message.id as number);
  assert.deepEqual(parts, [...parts].sort((x, y) => x - y), 'the parts of two answers are never mixed');
  assert.ok(heard.findIndex(message => message.t === 'ws') < heard.findIndex(message => message.last), 'before the end of the first one');
  assert.deepEqual(seen, ['echo:x']);
});

test('a page that is no direct one gets whole answers, even if it asks for parts', async () => {
  const f = fixture(), heard: Record<string, unknown>[] = [], { session } = await unlocked(f, { tls: listening(lib, heard) });
  assert.deepEqual(await session.rpc('envelope', ANSWER_PARTS_REQUEST), { status: 200, body: { parts: 0 } });
  assert.deepEqual(await session.rpc('events', { text: LARGE }), { status: 200, body: { echo: { text: LARGE } } });
  assert.ok(!heard.some(message => message.t === 'rpc-part'));
});

test('a lock in the middle of a large answer: the page is told, and after the next unlocking all goes on', async () => {
  const f = fixture(), heard: Record<string, unknown>[] = [], page = reading();
  const { session } = await unlocked(f, { kind: 'direct', tls: listening(page.tls, heard) });
  await session.ping();
  const cut = session.rpc('events', { text: LARGE }), behind = session.rpc('events', { small: 1 }); behind.catch(() => {});
  cut.catch(() => {});
  await middle(f, heard);
  f.clock.wall += 30 * 86_400_000 + 1; f.clock.mono += 30 * 86_400_000 + 1;
  f.snap = { ...f.snap, leaseUntil: f.clock.wall + 86_400_000 };
  await assert.rejects(session.rpc('events', 'too late'), /locked/); // The first call after the time locks the page.
  await assert.rejects(cut, /locked/i); await assert.rejects(behind, /locked/i);
  const parts = heard.filter(message => message.t === 'rpc-part').length;
  page.goOn();
  await session.unlock(unlockWith(f.pk)); await session.ping();
  assert.equal(heard.filter(message => message.t === 'rpc-part').length, parts, 'nothing of the dropped answer comes later');
  assert.deepEqual(await session.rpc('events', { text: LARGE }), { status: 200, body: { echo: { text: LARGE } } });
});

test('a long answer that comes down slowly from an older computer keeps the connection, and each part of it counts as heard', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const f = fixture(), [client, server] = carrierPair({}), waiting: Uint8Array[] = [];
  live.carriers.push(client, server);
  let slow = false, give: (bytes: Uint8Array) => void = () => {};
  const line = new Proxy(client, { get(target, key) {
    if (key === 'onData') return (listener: (bytes: Uint8Array) => void) => { give = listener; target.onData(bytes => { if (slow) waiting.push(bytes); else listener(bytes); }); };
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const { session } = await unlocked(f, { carrier: line, peer: server, tls: withoutParts() });
  let reason: Error | undefined; session.onClose(error => { reason = error; });
  slow = true;
  const answer = session.rpc('events', { news: 'n'.repeat(200_000) }); answer.catch(() => undefined);
  while (waiting.reduce((sum, bytes) => sum + bytes.length, 0) < 200_000) await new Promise(resolve => setImmediate(resolve));
  const all = Buffer.concat(waiting.splice(0)), part = Math.ceil(all.length / 5);
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(25_000); assert.equal(reason, undefined, `closed after part ${i}: ${reason?.message}`);
    give(new Uint8Array(all.subarray(i * part, (i + 1) * part))); assert.equal(session.heardAt, Date.now());
  }
  assert.equal(((await answer).body as { echo: { news: string } }).echo.news.length, 200_000);
  // The answer to a heartbeat is on its way behind it. Nothing more at all: the connection ends as before.
  const last = session.heardAt; t.mock.timers.tick(60_000); await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(30_000);
  assert.match(reason?.message ?? '', /heartbeat/i); assert.equal(session.heardAt, last);
});

// 1
test('happy path: handshake, hello, nonce, unlock, rpc, socket echo, chunked roster, clean close', async () => {
  const f = fixture();
  const { session } = connect(f);
  const s = await session;
  assert.equal(s.unlockState.unlocked, false);
  assert.equal(s.view.leaseUntil, f.snap.leaseUntil);
  assert.equal(s.view.head, f.snap.head);
  const state = await s.unlock(unlockWith(f.pk));
  assert.ok(state.unlocked);
  assert.equal(state.until, f.clock.wall + 30 * 86_400_000);
  assert.equal(f.server.unlockedUntil(f.a.id), f.clock.wall + 30 * 86_400_000);
  assert.deepEqual(await s.rpc('envelope', { hi: 1 }), { status: 200, body: { echo: { hi: 1 } } });
  assert.equal(f.calls.rpc[0].ctx.memberId, f.a.id);
  assert.equal(f.calls.rpc[0].ctx.accountId, f.account);
  assert.equal(f.calls.rpc[0].ctx.carrier, 'relay');
  const request = { op: 'create' };
  assert.deepEqual(await s.rpc('enrollment', request), { status: 200, body: { echo: request } });
  assert.equal(f.calls.rpc[1].path, 'enrollment');
  const socket = await s.openSocket('sock-1');
  const got: string[] = [];
  socket.onMessage(data => got.push(data));
  await socket.send('one');
  await socket.send('two');
  await waitUntil(() => got.length === 2);
  assert.deepEqual(got, ['echo:one', 'echo:two']);
  // What goes right behind the question, before the answer, arrives first and in its order.
  const early: string[] = [], sent: Promise<void>[] = [];
  const quick = await s.openSocket('sock-2', asked => { for (const data of ['a', 'b']) sent.push(asked.send(data)); });
  assert.equal(sent.length, 2); await Promise.all(sent);
  quick.onMessage(data => early.push(data)); await quick.send('c');
  await waitUntil(() => early.length === 3);
  assert.deepEqual(early, ['echo:a', 'echo:b', 'echo:c']);
  assert.equal(await s.offerDirect('v=0 offer'), 'answer:v=0 offer');
  const roster = await s.fetchRoster();
  assert.ok(JSON.stringify(f.bundle).length > 131_072);
  assert.deepEqual(roster, f.bundle);
  assert.equal(f.server.sessions(f.a.id), 1);
  const ended = closed(s);
  s.close();
  await ended;
  await waitUntil(() => f.server.sessions() === 0);
  await assert.rejects(s.rpc('events', {}), /closed/);
  f.server.close();
});

// 2
test('client pinning: wrong SPKI, wrong certificate hash, other server certificate all fail before any hello', async () => {
  const f = fixture();
  for (const opts of [{ spki: otherIdentity.spki, certSha256: null }, { certSha256: new Uint8Array(32).fill(7) }]) {
    const c = connect(f, opts as Parameters<typeof connect>[1]);
    await assert.rejects(c.session, /TLS failed/);
    assert.equal(c.signs.count, 0, 'no proof was produced, so no hello could be sent');
  }
  const other = fixture({ identity: otherIdentity });
  const c = connect(other);
  await assert.rejects(c.session, /TLS failed/);
  assert.equal(c.signs.count, 0);
  await waitUntil(() => f.server.sessions() === 0 && other.server.sessions() === 0);
  f.server.close(); other.server.close();
});

// 3
test('device proof: other key, other member, other bridge, other workspace, replayed hello are refused', async () => {
  const f = fixture();
  await assert.rejects(connect(f, { signer: async m => new Uint8Array(sign(null, m, f.b.privateKey)) }).session, /refused: unknown/);
  // Proof computed for member B (with A's key), hello rewritten to claim A.
  await assert.rejects(connect(f, { who: { ...f.b, privateKey: f.a.privateKey }, tls: rewriteHello(h => ({ ...h, member: f.a.id })) }).session, /refused: unknown/);
  // Proof for another bridge id (exporter context and challenge both differ).
  await assert.rejects(connect(f, { bridgeId: newId() }).session, /refused: unknown/);
  // Proof for another workspace, hello rewritten to name the right one.
  await assert.rejects(connect(f, { workspaceId: newId(), tls: rewriteHello(h => ({ ...h, workspace: f.workspaceId })) }).session, /refused: unknown/);
  await assert.rejects(connect(f, { workspaceId: newId() }).session, /refused: unknown/);
  // Replay: capture a valid hello and send it on a second session.
  const recorded: Uint8Array[] = [];
  const first = await connect(f, { tls: rewriteHello(h => h, recorded) }).session;
  assert.equal(recorded.length, 1);
  await assert.rejects(connect(f, { tls: rewriteHello(() => recorded[0]) }).session, /refused: unknown/);
  first.close();
  // expect.memberId must match.
  await assert.rejects(connect(f, { expect: { memberId: f.b.id } }).session, /refused: unknown/);
  // A revoked or non-device member.
  f.snap = { ...f.snap, revoked: [f.a.id] };
  await assert.rejects(connect(f).session, /refused: unknown/);
  f.server.close();
});

// 4
test('ordering: an application message before hello closes; before unlock it gets error locked', async () => {
  const f = fixture();
  const c = connect(f, { tls: rewriteHello(() => ({ t: 'rpc', id: 1, path: 'envelope', packet: {} })) });
  const error = await c.session.catch(e => e as Error);
  assert.ok(error instanceof Error && !/refused/.test(error.message), String(error));
  const s = await connect(f).session;
  await assert.rejects(s.rpc('envelope', { x: 1 }), /locked/);
  await assert.rejects(s.openSocket('w1'), /refused/);
  const before = f.taken.length;
  await assert.rejects(s.openSocket('w2', asked => { void asked.send('too early').catch(() => {}); }), /refused/);
  await assert.rejects(s.offerDirect('v=0'), /locked/);
  assert.deepEqual(await s.fetchRoster(), f.bundle, 'roster is allowed while locked');
  assert.equal(f.taken.length, before, 'what followed a refused socket is dropped, and the session goes on');
  assert.equal(f.calls.rpc.length, 0);
  assert.equal(f.calls.sockets, 0);
  assert.equal(f.calls.offers, 0);
  s.close();
  f.server.close();
});

// 5
test('unlock refusals: wrong key, wrong credential, other account, other nonce, other session; five close', async () => {
  const f = fixture();
  const s = await connect(f).session;
  const s2 = await connect(f, { who: f.b }).session;
  let otherChallenge: Uint8Array | undefined;
  await assert.rejects(s2.unlock(async ch => { otherChallenge = ch; throw new Error('cancel'); }), /cancel/);
  let firstChallenge: Uint8Array | undefined;
  await assert.rejects(s.unlock(async ch => { firstChallenge = ch; return { credentialId: f.pk.credentialId, assertion: assertion(f.pk2, ch) }; }), /Unlock refused/);
  await assert.rejects(s.unlock(unlockWith(f.pk, { credentialId: 'unknown-credential' })), /Unlock refused/);
  await assert.rejects(s.unlock(unlockWith(f.pkOther)), /Unlock refused/);
  // Reused nonce: a correct assertion over the first (consumed) challenge.
  await assert.rejects(s.unlock(async () => ({ credentialId: f.pk.credentialId, assertion: assertion(f.pk, firstChallenge!) })), /Unlock refused/);
  assert.equal(s.unlockState.unlocked, false);
  const ended = closed(s);
  await assert.rejects(s.unlock(async () => ({ credentialId: f.pk.credentialId, assertion: assertion(f.pk, otherChallenge!) })));
  await ended;
  assert.equal(f.server.unlockedUntil(f.a.id), null);
  s2.close();
  // The session ends after the fifth refusal; also a cancelled unlock (above) did not count.
  f.server.close();
});

test('unlock window: shared by later sessions, ends on time, locks and closes sockets, can be reopened', async () => {
  const f = fixture();
  const { session: s } = await unlocked(f);
  const s2 = await connect(f).session;
  assert.equal(s2.unlockState.unlocked, true, 'a second session of the same member starts unlocked');
  assert.equal((await s2.rpc('events', 1)).status, 200);
  const socket = await s.openSocket('live');
  const socketClosed = new Promise<void>(resolve => socket.onClose(resolve));
  let locked = 0;
  s.onLocked(() => locked++);
  f.clock.wall += 30 * 86_400_000 - 1; f.clock.mono += 30 * 86_400_000 - 1;
  f.snap = { ...f.snap, leaseUntil: f.clock.wall + 86_400_000 };
  f.fire();
  assert.equal((await s.rpc('events', 2)).status, 200);
  f.clock.wall += 2; f.clock.mono += 2;
  await assert.rejects(s.rpc('events', 3), /locked/);
  await socketClosed;
  assert.equal(locked, 1);
  assert.equal(s.unlockState.unlocked, false);
  assert.equal(f.server.unlockedUntil(f.a.id), null);
  await assert.rejects(s2.rpc('events', 4), /locked/);
  const before = f.calls.rpc.length;
  await s.unlock(unlockWith(f.pk2));
  assert.equal((await s.rpc('events', 5)).status, 200);
  assert.equal(f.calls.rpc.length, before + 1);
  s.close(); s2.close();
  f.server.close();
});

test('unlock window follows the injected monotonic clock even if the wall clock is set back', async () => {
  const f = fixture();
  const { session: s } = await unlocked(f);
  const state = s.unlockState;
  assert.ok(state.unlocked && state.receipt);
  f.clock.wall += 29 * 86_400_000 + 3_600_000; f.clock.mono += 29 * 86_400_000 + 3_600_000;
  f.snap = { ...f.snap, leaseUntil: f.clock.wall + 86_400_000 };
  f.fire();
  f.clock.wall -= 3_600_000; f.clock.mono += 86_400_000 - 3_600_000;
  await assert.rejects(s.rpc('events', 1), /locked/);
  assert.equal(await s.resumeUnlock(state.receipt), false);
  s.close();
  f.server.close();
});

test('a verified browser opens a second bridge with one passkey and the original fixed deadline', async () => {
  const f = fixture();
  const otherId = newId();
  const otherMember = { ...f.snap.members[0], id: otherId, publicKey: Buffer.from(otherIdentity.spki).toString('base64url') };
  f.snap = { ...f.snap, members: [...f.snap.members, otherMember] };
  const { session } = await unlocked(f);
  const unlockedState = session.unlockState;
  assert.ok(unlockedState.unlocked && unlockedState.receipt && unlockedState.legacyReceipt);
  const { receipt, legacyReceipt, until: originalEnd } = unlockedState;
  assert.equal(legacyReceipt.body.expiresAt, f.clock.wall + 12 * 3_600_000);
  assert.equal(legacyReceipt.body.assertion.signature, receipt.body.assertion.signature);
  session.close();
  f.server.close(); // The recipient verifies the receipt with its own local ledger.
  let local = f.snap;
  const server = new BrowserSessionServer({ ...f.authority, identity: otherIdentity, bridgeMemberId: otherId, snapshot: () => local }, {
    async rpc() { return { status: 200 }; }, openSocket() { return null; },
  }, { now: () => f.clock.wall, monotonic: () => f.clock.mono });
  live.servers.push(server);
  const second = await connect({ ...f, bridgeId: otherId, server },
    { spki: otherIdentity.spki, certSha256: otherIdentity.certSha256 }).session;
  assert.equal(second.unlockState.unlocked, false);
  const legacyConnection = await connect({ ...f, bridgeId: otherId, server },
    { spki: otherIdentity.spki, certSha256: otherIdentity.certSha256 }).session;
  assert.equal(await legacyConnection.resumeUnlock(legacyReceipt), true);
  assert.equal((await legacyConnection.rpc('events', {})).status, 200);
  legacyConnection.close();
  f.clock.wall += 7 * 86_400_000; f.clock.mono += 7 * 86_400_000;
  local = f.snap = { ...f.snap, leaseUntil: f.clock.wall + 86_400_000 };
  f.fire();
  // Even a receipt with an authentic bridge signature still requires the passkey
  // that the recipient currently recognizes. A refused receipt leaves passkey unlock available.
  const replaceCredential = (key: string) => ({ ...f.snap, accounts: f.snap.accounts.map(a => a.id !== f.account ? a :
    { ...a, credentials: a.credentials.map(c => c.credentialId !== f.pk.credentialId ? c : { ...c, publicKey: key }) }) });
  local = replaceCredential(f.pk2.publicKey);
  assert.equal(await second.resumeUnlock(receipt), false);
  assert.equal(second.unlockState.unlocked, false);
  local = f.snap;
  assert.equal(await second.resumeUnlock(receipt), true);
  assert.deepEqual(second.unlockState, { unlocked: true, until: originalEnd });
  assert.equal((await second.rpc('events', {})).status, 200);
  local = { ...f.snap, revoked: [f.bridgeId] };
  f.fire();
  await assert.rejects(second.rpc('events', {}), /locked/);
  assert.equal(await second.resumeUnlock(receipt), false);
  const fresh = await second.unlock(unlockWith(f.pk));
  assert.ok(fresh.unlocked);
  assert.equal(fresh.until, f.clock.wall + 30 * 86_400_000);
});

test('changing generation requires a fresh TLS device proof even before the first unlock', async () => {
  const f = fixture();
  const s = await connect(f).session;
  const ended = closed(s);
  f.snap = { ...f.snap, generation: 2 };
  f.fire();
  await ended;
  assert.equal(f.server.unlockedUntil(f.a.id), null);
});

// 6
test('revocation: removing a member closes only its sessions; removing the unlocking credential locks', async () => {
  const f = fixture();
  const { session: sa } = await unlocked(f);
  const sb = await connect(f, { who: f.b }).session;
  await sb.unlock(unlockWith(f.pk2));
  const aClosed = closed(sa);
  f.snap = { ...f.snap, members: f.snap.members.filter(m => m.id !== f.a.id) };
  f.fire();
  await aClosed;
  assert.equal((await sb.rpc('events', 1)).status, 200, 'sibling device on the same account is unaffected');
  let locked = false;
  sb.onLocked(() => { locked = true; });
  f.snap = { ...f.snap, accounts: f.snap.accounts.map(a => a.id === f.account ? { ...a, credentials: a.credentials.filter(c => c.credentialId !== f.pk2.credentialId), revokedCredentials: [f.pk2.credentialId] } : a) };
  f.fire();
  await waitUntil(() => locked);
  await assert.rejects(sb.rpc('events', 2), /locked/);
  assert.equal(f.server.sessions(f.b.id), 1, 'locked, not closed');
  await sb.unlock(unlockWith(f.pk));
  assert.equal((await sb.rpc('events', 3)).status, 200);
  sb.close();
  f.server.close();
});

test('expired lease refuses new sessions and closes existing ones at the next message', async () => {
  const f = fixture();
  const { session: s } = await unlocked(f);
  f.clock.wall = f.snap.leaseUntil;
  await assert.rejects(connect(f).session, /refused: expired/);
  const ended = closed(s);
  await assert.rejects(s.rpc('events', 1));
  await ended;
  assert.equal(f.calls.rpc.length, 0);
  f.server.close();
});

// 7
test('limits: fifth session per member, oversized message, slow hello, stalled handshake', async () => {
  const f = fixture({ limits: { helloMs: 200, handshakeMs: 300, outboundQueueBytes: 1024 * 1024 } });
  const sessions = [];
  for (let i = 0; i < 4; i++) sessions.push(await connect(f).session);
  await assert.rejects(connect(f).session, /refused: unknown/);
  for (const s of sessions) s.close();
  await waitUntil(() => f.server.sessions() === 0);

  const big = Buffer.alloc(4 + 16); big.writeUInt32BE(262_145);
  const so = await connect(f, { tls: tamperingEngine(bytes => (decode(bytes).t === 'ws-open' ? big : bytes)) }).session;
  const ended = closed(so);
  void so.openSocket('boom').catch(() => undefined);
  await ended;

  await assert.rejects(connect(f, { signer: async m => { await sleep(400); return new Uint8Array(sign(null, m, f.a.privateKey)); } }).session);
  const stalled = connect(f);
  stalled.control.inject('a', 'stall');
  await assert.rejects(stalled.session);
  await waitUntil(() => f.server.sessions() === 0);
  f.server.close();
});

/** One device's channel as the relay serves it, and streams that somebody opens on it. */
function channelOf(f: Fixture) {
  /** Set: the relay delivers what the computer sends, but its confirmations wait here. */
  const line = { unconfirmed: undefined as (() => void)[] | undefined };
  const computer: RelayStreamMux = pageStreams(f.server, frame => new Promise<void>(done => {
    setImmediate(() => client.receive(frame));
    if (line.unconfirmed) line.unconfirmed.push(done); else done();
  }), () => ({ mode: 'session', memberId: f.a.id }));
  const client: RelayStreamMux = new RelayStreamMux({ publish: async frame => { setImmediate(() => computer.receive(frame)); } });
  const open = async () => { const carrier = relayCarrier(await client.openWhenReady()); live.carriers.push(carrier); return carrier; };
  return {
    open, line, computer,
    async enter() { const carrier = await open(); return connect(f, { carrier, peer: carrierPair()[1] }).session; },
    /** Begins TLS and is never heard of again, without a goodbye. */
    async leave() {
      const carrier = await open(), engine = lib.tlsClient({ spki: bridgeIdentity.spki }), state = { ended: false };
      carrier.onClose(() => { state.ended = true; });
      engine.start(); for (const part of engine.takeOutgoing()) await carrier.write(part);
      engine.close();
      return state;
    },
  };
}

test('an opening over the relay that has begun gets longer than a silent one, once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(), channel = channelOf(f), ends: string[] = [];
  /** Lets everything arrive that is on its way; the time stands still meanwhile. */
  const arrive = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };
  const pass = async (ms: number) => { t.mock.timers.tick(ms); await arrive(); };
  const begun = await channel.open(), silent = await channel.open();
  begun.onClose(() => ends.push('begun')); silent.onClose(() => ends.push('silent'));
  // The head of a TLS message of 512 bytes, and later one byte more.
  await begun.write(new Uint8Array([0x16, 3, 1, 2, 0])); await arrive();
  await pass(9_999); assert.deepEqual(ends, []);
  await pass(1); assert.deepEqual(ends, ['silent']);
  await begun.write(new Uint8Array(1)); await arrive();
  await pass(7_999); assert.deepEqual(ends, ['silent']);
  await pass(1); assert.deepEqual(ends, ['silent', 'begun']);
});

test('an opening has one end for TLS and hello together, when the page has given up', async () => {
  const f = fixture({ limits: { helloMs: 600_000, slowHandshakeMs: 600_000 } });
  const slow = connect(f, { timeoutMs: 600_000, signer: () => new Promise(() => {}) });
  f.clock.mono += 19_900;
  await assert.rejects(slow.session);
  assert.equal(slow.signs.count, 1);
  assert.equal(f.server.sessions(), 0);
});

test('a page that is loaded again gets in no later than before: an opening that was left gives way after its usual time', async () => {
  const f = fixture(), channel = channelOf(f), pages = [];
  for (let i = 0; i < 3; i++) pages.push(await channel.enter());
  const first = await channel.leave(), second = await channel.leave();
  // All five streams are taken, and the usual time is not over.
  f.clock.mono += 9_999;
  await assert.rejects(channel.open());
  assert.deepEqual([first.ended, second.ended], [false, false]);
  f.clock.mono += 1;
  const next = await channel.enter();
  await waitUntil(() => first.ended);
  assert.equal(second.ended, false);
  assert.equal((await next.unlock(unlockWith(f.pk))).unlocked, true);
  // Those that stand are no openings, however old they are.
  await Promise.all(pages.map(page => page.unlock(unlockWith(f.pk))));
});

test('a page that is loaded twice in a row gets in while the opening that gave way is still being closed', async () => {
  const f = fixture(), channel = channelOf(f);
  for (let i = 0; i < 4; i++) await channel.enter();
  await channel.leave();
  f.clock.mono += 12_000;
  const held: (() => void)[] = channel.line.unconfirmed = [];
  const page = await channel.open();
  page.close();
  // The four sessions, and the one that gave way: its end is not confirmed.
  await waitUntil(() => channel.computer.size === 5);
  await channel.open();
  held.forEach(done => done());
});

test('an opening whose TLS stood in time keeps its time for the hello', async () => {
  const f = fixture(), page = connect(f, { signer: () => new Promise(() => {}), expect: { memberId: f.a.id } });
  page.session.catch(() => {});
  f.clock.mono += 9_000;
  await waitUntil(() => page.signs.count === 1);
  // A whole session after it: by then the last message of its TLS has arrived too.
  await connect(f, { who: f.b }).session;
  f.clock.mono += 2_000;
  assert.equal(f.server.giveWay(), false);
  assert.equal(f.server.sessions(), 2);
});

test('an opening on a direct connection does not give way to one over the relay', () => {
  const f = fixture(), [near, far] = carrierPair({ kind: 'direct' });
  live.carriers.push(near, far);
  f.server.accept(far, { mode: 'session', memberId: f.a.id });
  f.clock.mono += 10_000;
  assert.equal(f.server.giveWay({ memberId: f.a.id }), false);
  assert.equal(f.server.sessions(), 1);
});

test('an opening gives way to a device that has proved itself over the fixed port when this computer is full', async () => {
  const f = fixture({ limits: { sessionsTotal: 1 } }), left = await channelOf(f).leave(), local = { memberId: f.a.id, address: '192.168.1.20' };
  await assert.rejects(connect(f, { kind: 'direct', local }).session);
  assert.equal(left.ended, false);
  f.clock.mono += 10_000;
  await connect(f, { kind: 'direct', local }).session;
  await waitUntil(() => left.ended);
});

test('an opening does not give way to another device, nor on another way, but to anybody once this computer is full', async () => {
  const f = fixture({ limits: { sessionsTotal: 2 } }), channel = channelOf(f), left = await channel.leave();
  f.clock.mono += 10_000;
  assert.equal(f.server.giveWay({ memberId: f.b.id }), false);
  assert.equal(f.server.giveWay({ inviteId: 'invite' }), false);
  await connect(f, { who: f.b }).session;
  assert.equal(left.ended, false);
  await connect(f, { who: f.b }).session;
  await waitUntil(() => left.ended);
  await assert.rejects(connect(f, { who: f.b }).session);
});

test('an opening that was left ends with its channel, and a session whose TLS took long does not give way', async () => {
  const f = fixture(), slow = connect(f);
  f.clock.mono += 11_000;
  const session = await slow.session;
  assert.equal(f.server.giveWay(), false);
  assert.equal((await session.unlock(unlockWith(f.pk))).unlocked, true);
  let expected = true;
  const removed = pageStreams(f.server, async frame => { setImmediate(() => client.receive(frame)); }, () => expected ? { mode: 'session', memberId: f.a.id } : undefined);
  const client: RelayStreamMux = new RelayStreamMux({ publish: async frame => { setImmediate(() => removed.receive(frame)); } });
  const carrier = relayCarrier(await client.openWhenReady()); let ended = false;
  carrier.onClose(() => { ended = true; }); await carrier.write(new Uint8Array([0x16]));
  assert.equal(f.server.sessions(), 2);
  expected = false; await removed.close();
  await waitUntil(() => ended && f.server.sessions() === 1);
});

/** A page that can be ended the way a phone does it: from then on it neither hears nor says anything, and nobody is told. */
async function page(f: Fixture, options: Parameters<typeof connect>[1] = {}) {
  const state = { gone: false, asked: 0 };
  const [near, far] = carrierPair({ kind: options.kind });
  live.carriers.push(near, far);
  const carrier: ByteCarrier = {
    kind: near.kind, onClose: listener => near.onClose(listener), close: () => near.close(),
    write: bytes => state.gone ? Promise.resolve() : near.write(bytes),
    onData: listener => near.onData(bytes => { if (state.gone) state.asked++; else listener(bytes); }),
  };
  const session = await connect(f, { ...options, carrier, peer: far }).session;
  if (session.unlockState.unlocked) await session.ping(); // The answer about parts is in: what comes later is a question for the place.
  let ended = false; session.onClose(() => { ended = true; });
  return { session, state, end() { state.gone = true; }, get ended() { return ended; } };
}
const settled = async (session: Promise<BrowserSession>) => {
  let result = 'waits'; session.then(() => { result = 'taken'; }, error => { result = String(error.message); });
  return { get result() { return result; } };
};

test('a place for a page that is opened again: four sessions of ended pages, the fifth is taken after one question', async () => {
  const f = fixture(), pages = [];
  for (let i = 0; i < 4; i++) pages.push(await page(f));
  const other = await page(f, { who: f.b });
  for (const p of pages) p.end();
  const fifth = connect(f).session, state = await settled(fifth);
  await waitUntil(() => pages.every(p => p.state.asked > 0));
  f.pass(9_000); await sleep(20); assert.equal(state.result, 'waits'); assert.equal(f.server.sessions(f.a.id), 4);
  f.pass(1_000);
  const session = await fifth;
  assert.equal(f.server.sessions(f.a.id), 4); assert.equal(pages.filter(p => p.ended).length, 1); assert.equal(other.ended, false);
  await session.unlock(unlockWith(f.pk)); assert.equal(session.unlockState.unlocked, true);
  await connect(f).session;
  assert.equal(pages.filter(p => p.ended).length, 2);
});

test('a place: four pages that live answer by themselves, the fifth is refused and nothing of theirs ends', async () => {
  const f = fixture(), pages = [];
  for (let i = 0; i < 4; i++) pages.push(await page(f));
  await assert.rejects(connect(f).session, /refused: unknown/);
  f.pass(60_000); await sleep(20);
  assert.equal(pages.some(p => p.ended), false);
  assert.equal(f.server.sessions(f.a.id), 4);
  await pages[0].session.unlock(unlockWith(f.pk)); await pages[0].session.ping();
});

test('a place: the question also reaches pages that are still locked, and an unlocked one goes on working', async () => {
  const f = fixture(), first = await page(f);
  await first.session.unlock(unlockWith(f.pk));
  const socket = await first.session.openSocket('one'), got: string[] = []; socket.onMessage(data => got.push(data));
  for (let i = 0; i < 3; i++) await page(f);
  await assert.rejects(connect(f).session, /refused: unknown/);
  await socket.send('a'); await waitUntil(() => got.length === 1); assert.deepEqual(got, ['echo:a']);
});

test('a place: a device that is removed, changed or out of its lease meanwhile gets none, and nobody is let go for it', async () => {
  const changes: [string, (f: Fixture) => void, RegExp][] = [
    ['removed, and told', f => { f.snap = { ...f.snap, revoked: [f.a.id] } as WorkspaceSnapshot; f.fire(); }, /closed|refused/i],
    ['generation, not told yet', f => { f.snap = { ...f.snap, generation: 2 } as WorkspaceSnapshot; }, /refused: unknown/],
    ['lease', f => { f.snap = { ...f.snap, leaseUntil: 1 } as WorkspaceSnapshot; }, /refused: unknown/],
  ];
  for (const [name, change, expected] of changes) {
    const f = fixture(), pages = [];
    for (let i = 0; i < 4; i++) { const p = await page(f); p.end(); pages.push(p); }
    const fifth = connect(f).session; const rejected = assert.rejects(fifth, expected, name);
    await waitUntil(() => pages.every(p => p.state.asked > 0));
    change(f);
    if (name === 'removed, and told') assert.equal(f.server.sessions(), 0, 'the waiting one ends at once');
    f.pass(10_000); await rejected;
    if (name !== 'removed, and told') assert.equal(pages.some(p => p.ended), false, name);
    assert.equal(f.calls.rpc.length, 0);
  }
});

test('a place: the welcome shows the roster of now, not the one from before the wait', async () => {
  const f = fixture(), pages = [];
  for (let i = 0; i < 4; i++) { const p = await page(f); p.end(); pages.push(p); }
  const fifth = connect(f).session; await waitUntil(() => pages.every(p => p.state.asked > 0));
  const head = newId(); f.snap = { ...f.snap, revision: 4, head } as WorkspaceSnapshot;
  f.pass(10_000);
  const view = (await fifth).view; assert.equal(view.revision, 4); assert.equal(view.head, head);
});

test('a place: one that says anything before its welcome is ended, and its place goes to nobody', async () => {
  const f = fixture(), pages = [];
  for (let i = 0; i < 4; i++) { const p = await page(f); p.end(); pages.push(p); }
  const twice = tamperingEngine(bytes => decode(bytes).t === 'hello' ? Buffer.concat([bytes, encodeMessage({ t: 'ping', id: 'early' })]) : bytes);
  await assert.rejects(connect(f, { tls: twice }).session, error => !/timed out/.test(String(error)));
  f.pass(10_000); await sleep(20);
  assert.equal(pages.some(p => p.ended), false); assert.equal(f.server.sessions(f.a.id), 4);
});

test('a place: the wait ends before the page gives up, and closing the computer ends it too', async () => {
  const f = fixture(), pages = [];
  for (let i = 0; i < 4; i++) { const p = await page(f); await p.session.unlock(unlockWith(f.pk)); pages.push(p); }
  // Each has much output on its way, so its silence proves nothing yet.
  for (const p of pages) { const socket = await p.session.openSocket('one'); p.end(); void socket; }
  for (const holder of f.server.places('relay')['options'].of(f.a.id)) holder.life.sent(500_000);
  const fifth = connect(f).session; const refused = assert.rejects(fifth, /refused: unknown/);
  await waitUntil(() => pages.every(p => p.state.asked > 0)); f.pass(18_000); await refused;
  assert.equal(pages.some(p => p.ended), false);
  const sixth = connect(f).session; const ended = assert.rejects(sixth); await waitUntil(() => f.server.sessions() === 5);
  f.server.close(); await ended;
});

test('a place: a question at the same time as a stop of the computer does not touch what is held', async () => {
  const f = fixture(), first = await page(f);
  await first.session.unlock(unlockWith(f.pk));
  const socket = await first.session.openSocket('one');
  for (let i = 0; i < 3; i++) await page(f);
  f.stops++;
  const sent = socket.send('letter');
  await assert.rejects(connect(f).session, /refused: unknown/);
  await sent; await waitUntil(() => f.taken.includes('letter'));
  assert.deepEqual(f.taken, ['letter']); assert.equal(first.ended, false);
});

test('a place: one that becomes free is taken at once', async () => {
  const f = fixture(), pages = [];
  for (let i = 0; i < 4; i++) { const p = await page(f); p.end(); pages.push(p); }
  const fifth = connect(f).session; await waitUntil(() => pages.every(p => p.state.asked > 0));
  pages[0].session.close(); await fifth; assert.equal(pages.slice(1).some(p => p.ended), false);
});

test('a place: what was sent to a page counts, so its silence behind much output proves nothing yet', async () => {
  const f = fixture(), pages = [];
  for (let i = 0; i < 4; i++) pages.push(await page(f));
  await pages[0].session.unlock(unlockWith(f.pk));
  const socket = await pages[0].session.openSocket('one'); let got = 0; socket.onMessage(() => { got++; });
  await socket.send('x'.repeat(100_000)); await waitUntil(() => got === 1 && f.server.places('relay')['options'].of(f.a.id)[0].queued === 0); pages[0].end();
  const fifth = connect(f).session, refused = assert.rejects(fifth, /refused: unknown/);
  await waitUntil(() => pages[0].state.asked > 0);
  f.pass(12_000); await sleep(20); assert.equal(pages[0].ended, false); f.pass(6_000); await refused;
});

test('a place: the wait has a time of its own, longer than the one for the hello', async () => {
  const f = fixture({ limits: { helloMs: 1_500 } }), pages = [];
  for (let i = 0; i < 4; i++) { const p = await page(f); p.end(); pages.push(p); }
  const fifth = connect(f).session; await waitUntil(() => pages.every(p => p.state.asked > 0));
  await sleep(1_600); f.pass(10_000); await fifth;
});

test('four pages that each hold the relay and a direct connection all get in, a fifth does not', async () => {
  const f = fixture(), got: string[] = [];
  for (const tab of [1, 2, 3, 4, 5]) for (const kind of ['relay', 'direct'] as const) {
    got.push(`${tab} ${kind}: ${await connect(f, { kind }).session.then(() => 'in', error => String(error.message))}`);
  }
  assert.deepEqual(got, [1, 2, 3, 4].flatMap(tab => [`${tab} relay: in`, `${tab} direct: in`]).concat('5 relay: Session refused: unknown', '5 direct: Session refused: unknown'));
});

/** Four unlocked pages of one device, each with both ways. */
async function fourPages(f: Fixture) {
  const relay = [await page(f)], direct = [];
  await relay[0].session.unlock(unlockWith(f.pk)); await relay[0].session.ping();
  for (let n = 0; n < 4; n++) { if (n) relay.push(await page(f)); direct.push(await page(f, { kind: 'direct' })); }
  return { relay, direct };
}

for (const [way, other] of [['relay', 'direct'], ['direct', 'relay']] as const) {
  test(`a place (${way}): silent sessions of the other way are neither asked nor let go`, async () => {
    const f = fixture(), pages = await fourPages(f);
    for (const p of pages[other]) p.end();
    await assert.rejects(connect(f, { kind: way }).session, /refused: unknown/);
    f.pass(60_000);
    await assert.rejects(connect(f, { kind: way }).session, /refused: unknown/);
    assert.deepEqual(pages[other].map(p => [p.state.asked, p.ended]), Array(4).fill([0, false]));
    assert.equal(f.server.sessions(f.a.id), 8);
  });

  test(`a place (${way}): one that becomes free is taken at once, one of the other way is not`, async () => {
    const f = fixture(), pages = await fourPages(f);
    for (const p of pages[way]) p.end();
    const next = connect(f, { kind: way }).session, state = await settled(next);
    await waitUntil(() => pages[way].every(p => p.state.asked > 0));
    pages[other][0].session.close();
    await waitUntil(() => f.server.sessions(f.a.id) === 7);
    await pages[other][1].session.ping();
    assert.equal(state.result, 'waits');
    pages[way][0].session.close();
    await next;
    assert.equal(f.server.sessions(f.a.id), 7);
    assert.equal(pages[way].slice(1).some(p => p.ended), false);
  });
}

test('a place: all relay sessions of four pages die at once; the pages come back and their direct sessions work without a gap', async () => {
  const f = fixture(), pages = await fourPages(f);
  const socket = await pages.direct[0].session.openSocket('one'), got: string[] = []; socket.onMessage(data => got.push(data));
  for (const p of pages.relay) p.end();
  const back = [1, 2, 3, 4].map(() => connect(f).session);
  const waiting = await Promise.all(back.map(settled));
  await waitUntil(() => pages.relay.every(p => p.state.asked > 0));
  await socket.send('a'); await waitUntil(() => got.length === 1);
  f.pass(10_000);
  await Promise.all(back);
  assert.deepEqual(waiting.map(w => w.result), Array(4).fill('taken'));
  await socket.send('b'); await waitUntil(() => got.length === 2); assert.deepEqual(got, ['echo:a', 'echo:b']);
  assert.deepEqual([pages.relay.filter(p => p.ended).length, pages.direct.filter(p => p.ended).length], [4, 0]);
});

test('a place: two new sessions at the same time, one of each way, each take one of their own way', async () => {
  const f = fixture(), pages = await fourPages(f);
  for (const p of [pages.relay[0], pages.direct[0]]) p.end();
  const both = [connect(f).session, connect(f, { kind: 'direct' }).session];
  await waitUntil(() => pages.relay[0].state.asked > 0 && pages.direct[0].state.asked > 0);
  await Promise.all([...pages.relay, ...pages.direct].filter(p => !p.state.gone).map(p => p.session.ping()));
  f.pass(10_000);
  await Promise.all(both);
  assert.deepEqual([pages.relay, pages.direct].map(way => way.map(p => p.ended)), Array(2).fill([true, false, false, false]));
  assert.deepEqual([pages.relay[0].state.asked, pages.direct[0].state.asked], [1, 1]);
});

test('a place: removing the device ends its sessions of both ways and both waits', async () => {
  const f = fixture(), pages = await fourPages(f), all = [...pages.relay, ...pages.direct];
  for (const p of all) p.end();
  const waits = [connect(f).session, connect(f, { kind: 'direct' }).session].map(session => assert.rejects(session));
  await waitUntil(() => all.every(p => p.state.asked > 0));
  f.snap = { ...f.snap, revoked: [f.a.id] } as WorkspaceSnapshot; f.fire();
  await Promise.all(waits);
  assert.equal(f.server.sessions(f.a.id), 0); assert.equal(f.calls.rpc.length, 0);
});

test('a place for a direct connection: the silent one is let go for a later offer', async () => {
  const f = fixture(), relay = await page(f), direct = await page(f, { kind: 'direct' });
  await relay.session.unlock(unlockWith(f.pk));
  direct.end();
  assert.equal(f.server.freeDirect(f.a.id), false);
  await waitUntil(() => direct.state.asked > 0); await relay.session.ping();
  f.pass(10_000);
  assert.equal(f.server.freeDirect(f.a.id), true); assert.equal(f.server.sessions(f.a.id), 1); assert.equal(relay.ended, false);
});

test('limits: output flood against a stalled carrier hits the queue cap', async () => {
  const f = fixture({ limits: { outboundQueueBytes: 512 * 1024 } });
  const c = connect(f);
  const s = await c.session;
  await s.unlock(unlockWith(f.pk));
  const socket = await s.openSocket('flood');
  c.control.inject('b', 'stall');
  const ended = closed(s);
  await socket.send('flood');
  await waitUntil(() => f.server.sessions() === 0);
  s.close();
  await ended;
  f.server.close();
});

// 8
test('pairing: refused when not the writer or the invitation is inactive; ops forwarded; bundle after approval', async () => {
  const f = fixture();
  const writer = { memberId: f.bridgeId, spkiSha256: new Uint8Array(createHash('sha256').update(bridgeIdentity.spki).digest()) };
  const pair = (inviteId = randomUUID(), tls: TlsEngine = lib) => {
    const [client, server] = carrierPair();
    live.carriers.push(client, server);
    f.server.accept(server, { mode: 'pair' });
    return connectPairingSession({ tls, carrier: client, workspaceId: f.workspaceId, writer, inviteId, timeoutMs: 5000 });
  };
  f.writer = false;
  await assert.rejects(pair(), /refused: unknown/);
  f.writer = true; f.inviteActive = false;
  await assert.rejects(pair(), /refused: unknown/);
  f.inviteActive = true;
  const p = await pair();
  assert.deepEqual(await p.request('begin', { a: 1 }), { result: { echo: 'begin', body: { a: 1 } } });
  f.pairResult = async () => { throw new Error('secret reason'); };
  await assert.rejects(p.request('proof', {}), /^Error: Pairing request refused$/);
  f.pairResult = async () => ({ status: 'pending' });
  assert.deepEqual(await p.request('receipt', {}), { result: { status: 'pending' } });
  f.pairResult = async () => ({ status: 'approved', memberId: 'm', state: f.bundle });
  assert.deepEqual(await p.request('receipt', { r: 1 }), { result: { status: 'approved', memberId: 'm' }, roster: f.bundle });
  assert.deepEqual(f.pairCalls.map(c => c.op), ['begin', 'proof', 'receipt', 'receipt']);
  p.close();
  // A session-mode message in pairing mode closes the session.
  let swap = false;
  const q = await pair(randomUUID(), tamperingEngine(bytes => (swap ? encodeMessage({ t: 'roster' }) : bytes)));
  swap = true;
  await assert.rejects(q.request('begin', {}));
  // Two pairing sessions per invitation.
  const invite = randomUUID();
  const one = await pair(invite), two = await pair(invite);
  await assert.rejects(pair(invite), /refused: unknown/);
  one.close(); two.close();
  // A pairing message in session mode closes the session.
  const s = await connect(f, { tls: tamperingEngine(bytes => (decode(bytes).t === 'ws-open' ? encodeMessage({ t: 'pair', id: 1, op: 'begin', body: {} }) : bytes)) }).session;
  const ended = closed(s);
  void s.openSocket('x').catch(() => undefined);
  await ended;
  f.server.close();
});

// 9
for (const fault of ['drop', 'duplicate', 'corrupt'] as const) {
  test(`carrier fault (${fault}) ends the session on both sides without delivering altered data`, async () => {
    const f = fixture();
    const c = connect(f);
    const s = await c.session;
    await s.unlock(unlockWith(f.pk));
    const ended = closed(s);
    c.control.inject('a', fault);
    const first = s.rpc('envelope', { n: 1 }).catch(e => e);
    const second = s.rpc('envelope', { n: 2 }).catch(e => e);
    const error = await ended;
    assert.ok(error instanceof Error);
    await first; await second;
    await waitUntil(() => f.server.sessions() === 0);
    // Only an unaltered, first-delivered record may reach the application: the original copy of a duplicate.
    if (fault === 'duplicate') assert.deepEqual(f.calls.rpc.map(call => call.packet), [{ n: 1 }]);
    else assert.equal(f.calls.rpc.length, 0);
    f.server.close();
  });
}

test('pipelined application messages in the hello write never reach the application before proof and unlock', async () => {
  const f = fixture();
  const extra = Buffer.concat([
    encodeMessage({ t: 'rpc', id: 7, path: 'envelope', packet: { early: true } }),
    encodeMessage({ t: 'ws-open', id: 'early' }), encodeMessage({ t: 'rtc-offer', id: 'early', sdp: 'v=0' }),
  ]);
  const pipeline = (hello: Record<string, unknown>) => new Uint8Array(Buffer.concat([encodeMessage(hello), extra]));
  // Bad proof: refused, nothing processed.
  await assert.rejects(connect(f, { signer: async m => new Uint8Array(sign(null, m, f.b.privateKey)), tls: rewriteHello(pipeline) }).session, /refused: unknown/);
  // Valid proof but locked: the pipelined messages get error locked (the client treats the unknown rpc id as a violation).
  await connect(f, { tls: rewriteHello(pipeline) }).session.then(s => s.close(), () => undefined);
  await sleep(100);
  assert.equal(f.calls.rpc.length, 0);
  assert.equal(f.calls.sockets, 0);
  assert.equal(f.calls.offers, 0);
});

test('fifth unlock refusal is delivered before the session closes', async () => {
  const f = fixture();
  const s = await connect(f).session;
  for (let i = 0; i < 4; i++) await assert.rejects(s.unlock(unlockWith(f.pkOther)), /Unlock refused/);
  const ended = closed(s);
  await assert.rejects(s.unlock(unlockWith(f.pkOther)), /Unlock refused/);
  await ended;
  await waitUntil(() => f.server.sessions() === 0);
});

test('a v1 passkey unlock on an upgraded bridge receives a 12-hour deadline and the v1 response shape', async () => {
  const f = fixture();
  const tls = tamperingEngine(bytes => {
    const message = decode(bytes);
    if (message.t !== 'unlock') return bytes;
    // The deployed v1 client never requests a portable receipt.
    return encodeMessage({ t: 'unlock', credentialId: message.credentialId, assertion: message.assertion });
  });
  const session = await connect(f, { tls }).session;
  const state = await session.unlock(unlockWith(f.pk));
  assert.deepEqual(state, { unlocked: true, until: f.clock.wall + 12 * 3_600_000 });
  assert.equal((await session.rpc('events', {})).status, 200);
});

test('a client uses a local passkey unlock for a bridge without workspace unlock support', async () => {
  const f = fixture();
  // A generation outside the capability encoding uses the original 32-byte random nonce.
  f.snap = { ...f.snap, generation: 2 ** 32 };
  const localMessages: string[] = [];
  const tls = tamperingEngine(bytes => {
    const message = decode(bytes);
    localMessages.push(message.t);
    if (message.t === 'unlock') assert.deepEqual(Object.keys(message).sort(), ['assertion', 'credentialId', 't']);
    return bytes;
  });
  const session = await connect(f, { tls }).session;
  const receipt = {
    body: { workspace: f.workspaceId, issuer: f.bridgeId, member: f.a.id, account: f.account, credentialId: f.pk.credentialId,
      generation: f.snap.generation, binding: newId(), nonce: newId(), expiresAt: f.clock.wall + 1000,
      assertion: assertion(f.pk, randomBytes(32)) },
    signature: 'A'.repeat(6170),
  };
  assert.equal(await session.resumeUnlock(receipt), false);
  assert.equal((await session.unlock(unlockWith(f.pk))).unlocked, true);
  assert.deepEqual(localMessages, ['hello', 'unlock']);
});

/** A page whose answers to the computer's questions are kept back until `answer`. */
function silentPage() {
  const kept: string[] = [];
  let next: string | undefined, silent = true;
  const tls = tamperingEngine(bytes => {
    const message = decode(bytes) as { t: string; id?: string };
    if (message.t === 'pong' && silent) { kept.push(message.id!); return encodeMessage({ t: 'pong', id: 'another' }); }
    if (next === undefined) return bytes;
    const id = next;
    next = undefined;
    return encodeMessage({ t: 'pong', id });
  });
  return { tls, kept, speak() { silent = false; },
    /** Sends the kept answer in place of a message of `session`. */
    answer(session: BrowserSession, id: string) { next = id; void session.rpc('events', 'replaced').catch(() => {}); } };
}

test('after a stop of the computer nothing of a session that ended meanwhile is taken in, and an answer with another ID proves nothing', async () => {
  const f = fixture(), page = silentPage();
  const { session } = await unlocked(f, { tls: page.tls });
  const socket = await session.openSocket('shell');
  f.stops++;
  for (const key of 'secret') void socket.send(key);
  void session.rpc('envelope', 'a ticket').catch(() => {});
  await waitUntil(() => page.kept.length === 1);
  session.close();
  await waitUntil(() => f.server.sessions() === 0);
  assert.deepEqual(f.taken, []);
});

test('after a stop of the computer everything of a session that goes on arrives, in its order', async () => {
  const f = fixture();
  const { session } = await unlocked(f);
  const socket = await session.openSocket('shell');
  await socket.send('before');
  await waitUntil(() => f.taken.length === 1);
  f.stops++;
  void socket.send('a'); void socket.send('b');
  const reply = session.rpc('envelope', 'a ticket');
  void socket.send('c');
  assert.equal((await reply).status, 200);
  await waitUntil(() => f.taken.length === 5);
  assert.deepEqual(f.taken, ['before', 'a', 'b', 'a ticket', 'c']);
  await session.rpc('envelope', 'later');
  assert.equal(f.taken.at(-1), 'later');
});

test('a second stop while the computer waits needs a new answer; the one before proves nothing', async () => {
  const f = fixture(), page = silentPage();
  const { session } = await unlocked(f, { tls: page.tls });
  const socket = await session.openSocket('shell');
  f.stops++;
  void socket.send('a');
  await waitUntil(() => page.kept.length === 1);
  f.stops++;
  page.answer(session, page.kept[0]);
  await waitUntil(() => page.kept.length === 2);
  assert.deepEqual(f.taken, []);
  page.answer(session, page.kept[1]);
  await waitUntil(() => f.taken.length === 1);
  assert.deepEqual(f.taken, ['a']);
});

for (const [what, limits] of [['too much', { heldBytes: 1_000 }], ['too long', { proofMs: 50 }]] as const) {
  test(`a session that waits ${what} for the answer ends, and nothing of it is taken in`, async () => {
    const f = fixture({ limits }), page = silentPage();
    const { session } = await unlocked(f, { tls: page.tls });
    const socket = await session.openSocket('shell');
    const ended = closed(session);
    f.stops++;
    void socket.send('x'.repeat(2_000)).catch(() => {});
    await ended;
    await waitUntil(() => f.server.sessions() === 0);
    assert.deepEqual(f.taken, []);
  });
}

test('a stop before the welcome does not disturb the handshake', async () => {
  const f = fixture();
  const connecting = connect(f);
  f.stops++;
  const session = await connecting.session;
  await session.unlock(unlockWith(f.pk));
  assert.equal((await session.rpc('envelope', 1)).status, 200);
});

/** A connection over the fixed port on which nothing is said. */
function silentLocal(f: Fixture, address: string, memberId = f.a.id) {
  const [client, server] = carrierPair({ kind: 'direct' });
  live.carriers.push(client, server);
  const state = { ended: false };
  client.onClose(() => { state.ended = true; });
  f.server.acceptLocal(server, { memberId, address });
  return state;
}
const knock = (f: Fixture, who = f.a, address = '192.168.1.20') => ({ who, kind: 'direct' as const, local: { memberId: who.id, address } });

test('local: a session over the fixed port is the same session, with the same unlock', async () => {
  const f = fixture();
  const { session } = await unlocked(f, knock(f));
  assert.deepEqual(await session.rpc('envelope', { n: 1 }), { status: 200, body: { echo: { n: 1 } } });
  assert.equal(f.calls.rpc[0].ctx.carrier, 'direct');
  assert.equal(f.calls.rpc[0].ctx.memberId, f.a.id);
});

test('local: unknown, removed and other devices, a wrong key and an invitation are refused; a locked one does nothing', async () => {
  const f = fixture(), stranger = device();
  await assert.rejects(connect(f, knock(f, stranger)).session, /refused/);
  // The one that proves itself must be the one that knocked.
  await assert.rejects(connect(f, { ...knock(f, f.b), local: { memberId: f.a.id, address: '192.168.1.20' } }).session, /refused/);
  await assert.rejects(connect(f, { ...knock(f), signer: async m => new Uint8Array(sign(null, m, f.b.privateKey)) }).session, /refused/);
  const [client, server] = carrierPair({ kind: 'direct' });
  live.carriers.push(client, server);
  f.server.acceptLocal(server, { memberId: f.a.id, address: '192.168.1.20' });
  await assert.rejects(connectPairingSession({ tls: lib, carrier: client, workspaceId: f.workspaceId, inviteId: newId(),
    writer: { memberId: f.bridgeId, spkiSha256: new Uint8Array(createHash('sha256').update(bridgeIdentity.spki).digest()) } }));
  assert.equal(f.pairCalls.length, 0);
  const locked = await connect(f, knock(f)).session;
  await assert.rejects(locked.rpc('envelope', {}));
  assert.equal(f.calls.rpc.length, 0);
  f.snap = { ...f.snap, revoked: [f.a.id] } as WorkspaceSnapshot;
  await assert.rejects(connect(f, knock(f)).session, /refused/);
});

test('local: what has not proved itself has places of its own; the relay and standing sessions notice nothing', async () => {
  const f = fixture({ limits: { sessionsTotal: 3 } });
  const standing = await unlocked(f, { who: f.b });
  const silent = Array.from({ length: 8 }, (_, n) => silentLocal(f, `192.168.1.${20 + n}`));
  const ninth = silentLocal(f, '192.168.1.90');
  await waitUntil(() => ninth.ended);
  await connect(f).session;
  await standing.session.ping();
  assert.deepEqual(silent.map(s => s.ended), Array<boolean>(8).fill(false));
});

test('local: the ninth, and the fourth of one address, are closed at once', async () => {
  const f = fixture();
  const same = Array.from({ length: 4 }, () => silentLocal(f, '192.168.1.20'));
  await waitUntil(() => same[3].ended);
  assert.deepEqual(same.map(s => s.ended), [false, false, false, true]);
  const others = Array.from({ length: 6 }, (_, n) => silentLocal(f, `192.168.1.${30 + n}`));
  await waitUntil(() => others[5].ended);
  assert.deepEqual(others.map(s => s.ended), [false, false, false, false, false, true]);
});

test('local: one time limit up to the proof, after it the place is free again', async () => {
  const f = fixture({ limits: { localProofMs: 200 } });
  const silent = [1, 2, 3].map(() => silentLocal(f, '192.168.1.20'));
  await waitUntil(() => silent.every(s => s.ended));
  await connect(f, knock(f)).session;
  // Slow in the proof itself: the limit counts from the beginning, not anew for each step.
  await assert.rejects(connect(f, { ...knock(f), signer: async m => { await sleep(300); return new Uint8Array(sign(null, m, f.a.privateKey)); } }).session);
});

test('local: a proven session leaves its place to the next one and counts among the four direct ones of its device', async () => {
  const f = fixture(), pages = [];
  // Three pages of one device, without internet: each has only this way. A fourth was offered its direct connection.
  for (let n = 0; n < 3; n++) pages.push(await page(f, knock(f)));
  pages.push(await page(f, { kind: 'direct' }));
  assert.equal(f.server.sessions(f.a.id), 4);
  await assert.rejects(connect(f, knock(f)).session, /refused: unknown/);
  await assert.rejects(connect(f, { kind: 'direct' }).session, /refused: unknown/);
  await connect(f).session;
  assert.equal(pages.some(p => p.ended), false);
});

test('local: with the internet back, a page without a relay session gets one beside three pages that hold both', async () => {
  const f = fixture(), near = await page(f, knock(f));
  await near.session.unlock(unlockWith(f.pk));
  for (let n = 0; n < 3; n++) { await page(f); await page(f, { kind: 'direct' }); }
  await connect(f).session; await near.session.ping();
  assert.equal(f.server.sessions(f.a.id), 8);
});

test('local: standing sessions over the fixed port have a limit of their own, and the relay is not affected by it', async () => {
  const f = fixture({ limits: { localTotal: 2 } });
  await connect(f, knock(f)).session; await connect(f, knock(f, f.b)).session;
  await assert.rejects(connect(f, knock(f)).session, /refused: unknown/);
  await connect(f).session;
});

test('local: a removal ends the standing session, and so does the end of the lease', async () => {
  const f = fixture(), { session } = await unlocked(f, knock(f)), other = await unlocked(f, knock(f, f.b));
  const ended = closed(session);
  f.snap = { ...f.snap, revoked: [f.a.id] } as WorkspaceSnapshot; f.fire();
  await ended;
  await other.session.ping();
  f.snap = { ...f.snap, leaseUntil: 1 } as WorkspaceSnapshot;
  await assert.rejects(connect(f, knock(f, f.b)).session, /refused/);
});

/** The whole way with real packets: a computer with its fixed port, and a page that knows address, port, fingerprint and ticket. */
async function realDoor(t: test.TestContext, f: Fixture) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-local-door-'));
  dirs.push(dir);
  const dtls = loadOrCreateDtlsIdentity(dir), port = await freePort();
  const listener = new AddressedListener({ port, identity: dtls, log: () => {}, adopt: () => false });
  t.after(() => listener.stop());
  const door = openLocalDoor(dir, listener, () => f.server);
  async function dial(ticket: string, openMs = 5_000): Promise<ByteCarrier> {
    const pc = new PeerConnection('page', { iceServers: [], bindAddress: '127.0.0.1', disableAutoNegotiation: true });
    t.after(() => pc.close());
    const channel: DataChannel = pc.createDataChannel('', { negotiated: true, id: 0 });
    const offer = await new Promise<string>(resolve => { pc.onLocalDescription(sdp => resolve(sdp)); pc.setLocalDescription('offer'); });
    const name = localName(ticket, /a=ice-ufrag:(\S+)/.exec(offer)![1], /a=ice-pwd:(\S+)/.exec(offer)![1]);
    return new Promise((resolve, reject) => {
      carryLocal(pc, channel, { openMs, onCarrier: resolve, onEnd: () => reject(new Error('not let in')) });
      pc.setRemoteDescription(['v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=ice-lite', `m=application ${port} UDP/DTLS/SCTP webrtc-datachannel`,
        'c=IN IP4 127.0.0.1', 'a=mid:0', 'a=setup:passive', `a=ice-ufrag:${name}`, `a=ice-pwd:${name}`, `a=fingerprint:sha-256 ${dtls.fingerprint}`,
        'a=sctp-port:5000', 'a=max-message-size:262144', `a=candidate:1 1 UDP 1 127.0.0.1 ${port} typ host`, 'a=end-of-candidates', ''].join('\r\n'), 'answer');
    });
  }
  const session = async (who = f.a, ticket = door.ticket(who.id)!) => connectBrowserSession({ tls: lib, carrier: await dial(ticket), hooks, workspaceId: f.workspaceId,
    bridge: { memberId: f.bridgeId, spki: bridgeIdentity.spki, certSha256: bridgeIdentity.certSha256 },
    device: { memberId: who.id, accountId: f.account, sign: async message => new Uint8Array(sign(null, message, who.privateKey)) },
    view: { generation: 1, revision: 3, head: f.snap.head }, timeoutMs: 8_000 });
  return { door, dial, session, dir, listener };
}

test('local, real packets: a page gets its session with no signaling, unlocks it and works', { timeout: 30_000 }, async t => {
  const f = fixture(), { session } = await realDoor(t, f);
  const s = await session();
  await s.unlock(unlockWith(f.pk));
  assert.deepEqual(await s.rpc('envelope', { big: 'x'.repeat(100_000) }), { status: 200, body: { echo: { big: 'x'.repeat(100_000) } } });
  s.close();
  await waitUntil(() => f.server.sessions() === 0);
});

test('local, real packets: no connection without a ticket of this computer, with the ticket of a removed device or of another device', { timeout: 30_000 }, async t => {
  const f = fixture(), { door, dial, session } = await realDoor(t, f);
  assert.equal(door.ticket(device().id), null);
  await assert.rejects(dial(randomBytes(32).toString('base64').replace(/=/g, ''), 1_000), /not let in/);
  // Two devices exchange their tickets: the door opens, the session does not.
  await assert.rejects(session(f.a, door.ticket(f.b.id)!), /refused/);
  const ticket = door.ticket(f.a.id)!;
  f.snap = { ...f.snap, revoked: [f.a.id] } as WorkspaceSnapshot; f.fire();
  assert.equal(door.ticket(f.a.id), null);
  await assert.rejects(dial(ticket, 1_000), /not let in/);
  assert.equal(f.server.sessions(), 0);
});

test('local, real packets: the ticket still works after a restart of the computer', { timeout: 30_000 }, async t => {
  const f = fixture(), { door, dir, listener } = await realDoor(t, f);
  assert.equal(openLocalDoor(dir, listener, () => f.server).ticket(f.a.id), door.ticket(f.a.id));
});

test('local: time that the beginning took is missing for the proof', async () => {
  const f = fixture({ limits: { localProofMs: 500 } }), [near, far] = carrierPair({ kind: 'direct' });
  live.carriers.push(near, far);
  let first = true;
  const carrier: ByteCarrier = { kind: 'direct', onClose: l => near.onClose(l), onData: l => near.onData(l), close: () => near.close(),
    async write(bytes) { if (first) { first = false; await sleep(300); } return near.write(bytes); } };
  await assert.rejects(connect(f, { ...knock(f), carrier, peer: far, signer: async m => { await sleep(350); return new Uint8Array(sign(null, m, f.a.privateKey)); } }).session);
});

test('local: a silent one is not ended to make room for an offered connection, since it takes none of those places', async () => {
  const f = fixture(), local = await page(f, knock(f)), offered = await page(f, { kind: 'direct' });
  local.end(); offered.end();
  assert.equal(f.server.freeDirect(f.a.id), false);
  await waitUntil(() => local.state.asked > 0 && offered.state.asked > 0);
  f.pass(10_000);
  assert.equal(f.server.freeDirect(f.a.id), true);
  await waitUntil(() => offered.ended || local.ended);
  assert.deepEqual([offered.ended, local.ended], [true, false]);
  assert.equal(f.server.freeDirect(f.a.id), false);
  assert.equal(local.ended, false);
});

test('local: the door tells the session server who knocked and from where, and an answered name is used up', { timeout: 30_000 }, async t => {
  const f = fixture(), from: unknown[] = [], accept = f.server.acceptLocal.bind(f.server);
  f.server.acceptLocal = (carrier, info) => { from.push(info); accept(carrier, info); };
  const { session, dir } = await realDoor(t, f);
  (await session()).close();
  assert.deepEqual(from, [{ memberId: f.a.id, address: '127.0.0.1' }]);

  let opened: AddressedDoor<string> | undefined;
  const { ticket } = openLocalDoor(dir, { open: door => { opened = door as unknown as AddressedDoor<string>; } }, () => f.server);
  const password = 'abcdefghijklmnopqrstuvwx', request = { ufrag: 'Ab+/', localUfrag: localName(ticket(f.a.id)!, 'Ab+/', password), host: '192.168.1.20', port: 5000 };
  const read = opened!.read(request as never)!;
  assert.equal(read.who, f.a.id);
  assert.ok(opened!.read(request as never));
  opened!.answered!(read);
  assert.equal(opened!.read(request as never), null);
});

test('local: without a place for its secret the door opens all the same', async () => {
  const f = fixture(), warn = console.warn, said: string[] = [];
  console.warn = (...args: unknown[]) => { said.push(String(args[0])); };
  try { assert.ok(openLocalDoor(join(tmpdir(), 'ftown-no-such-folder', 'x'), { open() {} }, () => f.server).ticket(f.a.id)); } finally { console.warn = warn; }
  assert.equal(said.length, 1);
});

test('the reason of a refusal arrives also on a direct connection, where closing drops what is still on its way', async () => {
  const f = fixture(), [near, far] = carrierPair({ kind: 'direct' });
  live.carriers.push(near, far);
  let gone = false;
  const slow: ByteCarrier = { kind: 'direct', onClose: l => far.onClose(l), onData: l => far.onData(l), close() { gone = true; far.close(); },
    // Accepted at once, there a little later.
    async write(bytes) { const copy = new Uint8Array(bytes); setTimeout(() => { if (!gone) void far.write(copy); }, 30); } };
  const started = Date.now();
  await assert.rejects(connect(f, { who: device(), carrier: near, peer: slow, kind: 'direct' }).session, /refused: unknown/);
  // The page closes when it has read it; the computer does not wait out its whole second.
  await waitUntil(() => gone);
  assert.ok(Date.now() - started < 900);
});

test('TLS that begins together with the question for a stream: one trip less, and the same checks', async () => {
  const f = fixture();
  for (const wrong of [false, true]) {
    const sent: string[] = [];
    let answered = false;
    const page: RelayStreamMux = new RelayStreamMux({ publish: async frame => { if (!answered) sent.push(frame.t); setImmediate(() => computer.receive(frame)); } });
    const computer: RelayStreamMux = new RelayStreamMux({ accept: stream => f.server.accept(relayCarrier(stream), { mode: 'session', memberId: f.a.id }),
      publish: async frame => { setImmediate(() => { answered = true; page.receive(frame); }); } });
    const pins = { spki: bridgeIdentity.spki, certSha256: wrong ? new Uint8Array(32) : bridgeIdentity.certSha256 };
    const begun = beginTls(lib, pins), carrier = relayCarrier(await page.openWhenReady(begun.first));
    live.carriers.push(carrier);
    assert.deepEqual(sent, ['open', 'data']);
    const { session } = connect(f, { carrier, begun, certSha256: pins.certSha256 });
    if (wrong) { await assert.rejects(session); continue; }
    assert.equal((await (await session).unlock(unlockWith(f.pk))).unlocked, true);
    assert.equal((await (await session).rpc('envelope', {})).status, 200);
    (await session).close();
  }
  // Begun for another computer: refused before anything is sent, and freed.
  const begun = beginTls(lib, { spki: bridgeIdentity.spki, certSha256: new Uint8Array(32) }), sent: unknown[] = [];
  let ended = 0, closed = 0;
  const carrier: ByteCarrier = { kind: 'relay', write: async bytes => { sent.push(bytes); }, close() { closed++; }, onData() {}, onClose() {} };
  await assert.rejects(connect(f, { carrier, begun: { ...begun, end() { ended++; begun.end(); } } }).session, /Invalid bridge pins/);
  assert.deepEqual([sent.length, closed, ended], [0, 1, 1]);
});
