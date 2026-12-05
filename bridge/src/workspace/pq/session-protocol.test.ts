import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { ledgerChallenge } from './ledger-core.js';
import {
  FrameDecoder, MAX_MESSAGE_BYTES, ROSTER_CHUNK_CHARS, RosterAssembler, accountUnlockChallenge, deviceAuthChallenge,
  encodeMessage, exporterContext, pairReceiptApproved, parseClientPair, parseClientSession, parseHello, parseServerOpening,
  parseServerPair, parseServerSession, rosterChunks,
} from './session-protocol.js';

const hooks = { sha256: (b: Uint8Array) => new Uint8Array(createHash('sha256').update(b).digest()) };
const id = () => randomBytes(32).toString('base64url');

test('framing round-trips across arbitrary splits', () => {
  const messages = [{ t: 'ping', id: 'a' }, { t: 'ws', id: 'b', data: 'é'.repeat(1000) }, { t: 'pong', id: 'c' }];
  const wire = Buffer.concat(messages.map(m => encodeMessage(m)));
  for (const step of [1, 3, 7, 4096]) {
    const decoder = new FrameDecoder();
    const out: unknown[] = [];
    for (let offset = 0; offset < wire.length; offset += step) out.push(...decoder.push(wire.subarray(offset, offset + step)));
    assert.deepEqual(out, messages);
    assert.ok(decoder.idle);
  }
});

test('framing rejects oversize, non-object, malformed JSON and UTF-8, and stays failed', () => {
  assert.throws(() => encodeMessage({ data: 'x'.repeat(MAX_MESSAGE_BYTES) }), /too large/);
  const withLength = (length: number, body: Uint8Array) => { const b = Buffer.alloc(4); b.writeUInt32BE(length); return Buffer.concat([b, body]); };
  for (const input of [
    withLength(MAX_MESSAGE_BYTES + 1, Buffer.alloc(0)),
    withLength(0, Buffer.alloc(0)),
    withLength(2, Buffer.from('[]')),
    withLength(4, Buffer.from('null')),
    withLength(3, Buffer.from('"x"')),
    withLength(5, Buffer.from('{"a":')),
    withLength(4, Buffer.from([0x7b, 0xff, 0xfe, 0x7d])),
  ]) {
    const decoder = new FrameDecoder();
    assert.throws(() => decoder.push(input));
    assert.throws(() => decoder.push(encodeMessage({ t: 'ping', id: 'a' })), /failed/);
  }
});

test('challenges are bound to every field and match the ledger challenge construction', () => {
  const input = { workspaceId: id(), bridge: id(), member: id(), binding: randomBytes(32) };
  const base = deviceAuthChallenge(hooks, input);
  assert.deepEqual(base, ledgerChallenge(hooks, 'pq-browser-auth', { ...input, binding: Buffer.from(input.binding).toString('base64url') }));
  for (const change of [{ workspaceId: id() }, { bridge: id() }, { member: id() }, { binding: randomBytes(32) }]) {
    assert.notDeepEqual(deviceAuthChallenge(hooks, { ...input, ...change }), base);
  }
  assert.throws(() => deviceAuthChallenge(hooks, { ...input, binding: randomBytes(31) }));
  const unlock = { ...input, account: id(), nonce: id() };
  const u = accountUnlockChallenge(hooks, unlock);
  assert.notDeepEqual(u, base);
  for (const change of [{ account: id() }, { nonce: id() }, { binding: randomBytes(32) }, { member: id() }]) {
    assert.notDeepEqual(accountUnlockChallenge(hooks, { ...unlock, ...change }), u);
  }
  assert.throws(() => accountUnlockChallenge(hooks, { ...unlock, nonce: 'short' }));
  assert.equal(Buffer.from(exporterContext('w', 'b')).toString(), 'w\nb');
});

test('hello validation: exact keys and bounded fields', () => {
  const view = { generation: 1, revision: 2, head: id() };
  const good = { t: 'hello', v: 1, mode: 'session', workspace: id(), member: id(), proof: 'A'.repeat(6170), view };
  assert.equal(parseHello(good).mode, 'session');
  for (const bad of [
    { ...good, extra: 1 }, { ...good, v: 2 }, { ...good, proof: 'A'.repeat(6169) }, { ...good, member: 'x' },
    { ...good, view: { ...view, extra: 1 } }, { ...good, view: { ...view, generation: -1 } }, { ...good, mode: 'pair' },
  ]) assert.throws(() => parseHello(bad as Record<string, unknown>));
  const pair = { t: 'hello', v: 1, mode: 'pair', workspace: id(), invite: '0b6f6c1e-8d2a-4c4f-9f7e-1a2b3c4d5e6f' };
  assert.equal(parseHello(pair).mode, 'pair');
  assert.throws(() => parseHello({ ...pair, invite: 'nope' }));
  assert.throws(() => parseHello({ ...pair, proof: good.proof }));
});

test('client and server message validation', () => {
  const ok = [
    { t: 'roster' }, { t: 'rpc', id: 1, path: 'envelope', packet: { a: 1 } }, { t: 'ws-open', id: 'a_b-1' },
    { t: 'ws', id: 'a', data: 'x' }, { t: 'rtc-offer', id: 'o1', sdp: 'v=0' }, { t: 'ping', id: 'k1' },
    { t: 'unlock', credentialId: 'abc', assertion: { authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' } },
  ];
  for (const m of ok) parseClientSession(m);
  for (const bad of [
    { t: 'rpc', id: 0, path: 'envelope', packet: 1 }, { t: 'rpc', id: 2 ** 31, path: 'envelope', packet: 1 },
    { t: 'rpc', id: 1, path: 'other', packet: 1 }, { t: 'rpc', id: 1, path: 'events' }, { t: 'ws-open', id: 'a'.repeat(129) },
    { t: 'ws', id: 'a', data: 'x'.repeat(200_001) }, { t: 'rtc-offer', id: 'o', sdp: 'é'.repeat(10_001) }, { t: 'roster', x: 1 },
    { t: 'hello' }, { t: 'pair', id: 1, op: 'begin', body: 1 },
    { t: 'unlock', credentialId: 'a', assertion: { authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'A'.repeat(97) } },
  ]) assert.throws(() => parseClientSession(bad as Record<string, unknown>), JSON.stringify(bad).slice(0, 60));
  parseClientPair({ t: 'pair', id: 1, op: 'receipt', body: null });
  assert.throws(() => parseClientPair({ t: 'pair', id: 1, op: 'approve', body: null }));
  assert.throws(() => parseClientPair({ t: 'roster' }));

  const view = { generation: 1, revision: 1, head: id(), leaseUntil: 5 };
  parseServerOpening({ t: 'welcome', v: 1, mode: 'session', view, unlock: { nonce: id() } }, 'session');
  parseServerOpening({ t: 'welcome', v: 1, mode: 'session', view, unlock: { until: 5 } }, 'session');
  parseServerOpening({ t: 'refused', reason: 'expired' }, 'session');
  assert.throws(() => parseServerOpening({ t: 'refused', reason: 'expired' }, 'pair'));
  assert.throws(() => parseServerOpening({ t: 'welcome', v: 1, mode: 'session', view, unlock: { until: 5, nonce: id() } }, 'session'));
  assert.throws(() => parseServerOpening({ t: 'welcome', v: 1, mode: 'pair' }, 'session'));
  assert.throws(() => parseServerOpening({ t: 'refused', reason: 'revoked' }, 'session'));
  parseServerSession({ t: 'error', id: 3, code: 'locked' });
  parseServerSession({ t: 'error', code: 'locked' });
  assert.throws(() => parseServerSession({ t: 'error', code: 'other' }));
  assert.throws(() => parseServerSession({ t: 'rpc', id: 1, status: 99 }));
  assert.throws(() => parseServerSession({ t: 'roster', seq: 0, last: true, data: 'x'.repeat(ROSTER_CHUNK_CHARS + 1) }));
  parseServerPair({ t: 'pair', id: 1, ok: false });
  assert.throws(() => parseServerPair({ t: 'pair', id: 1, ok: false, result: 1 }));
  assert.throws(() => parseServerPair({ t: 'unlocked', until: 1 }));
  assert.ok(pairReceiptApproved('receipt', { status: 'approved' }));
  assert.ok(!pairReceiptApproved('proof', { status: 'approved' }));
  assert.ok(!pairReceiptApproved('receipt', { status: 'pending' }));
});

test('portable unlock messages constrain the signed receipt and embedded assertion', () => {
  const body = { workspace: id(), issuer: id(), member: id(), account: id(), credentialId: 'abc', generation: 1,
    nonce: id(), binding: id(), expiresAt: 100, assertion: { authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' } };
  const receipt = { body, signature: 'A'.repeat(6170) };
  parseClientSession({ t: 'resume-unlock', receipt });
  parseServerSession({ t: 'unlocked', until: 100, receipt });
  for (const bad of [
    { ...receipt, signature: 'A'.repeat(6171) }, { ...receipt, body: { ...body, extra: 1 } },
    { ...receipt, body: { ...body, expiresAt: NaN } }, { ...receipt, body: { ...body, binding: 'short' } },
    { ...receipt, body: { ...body, assertion: { ...body.assertion, clientDataJSON: 'A'.repeat(5463) } } },
  ]) {
    assert.throws(() => parseClientSession({ t: 'resume-unlock', receipt: bad }));
    assert.throws(() => parseServerSession({ t: 'unlocked', until: 100, receipt: bad }));
  }
});

test('roster chunks fit the frame limit, keep surrogate pairs, and reassemble in order only', () => {
  for (const text of [
    JSON.stringify({ a: 'x'.repeat(400_000) }),
    JSON.stringify(Array.from({ length: 60_000 }, () => '"')),
    JSON.stringify({ s: '😀'.repeat(150_000), c: '\u0001'.repeat(50_000) }),
    '{}',
  ]) {
    const chunks = rosterChunks(text);
    for (const chunk of chunks) {
      assert.ok(encodeMessage(chunk).length <= MAX_MESSAGE_BYTES + 4);
      parseServerSession(chunk as unknown as Record<string, unknown>);
    }
    const assembler = new RosterAssembler();
    let result: { value: unknown } | null = null;
    for (const chunk of chunks) result = assembler.push(chunk);
    assert.deepEqual(result!.value, JSON.parse(text));
  }
  const chunks = rosterChunks(JSON.stringify({ a: 'x'.repeat(300_000) }));
  assert.ok(chunks.length > 1);
  const assembler = new RosterAssembler();
  assert.throws(() => assembler.push(chunks[1]), /Unexpected/);
  assert.throws(() => rosterChunks('x'.repeat(32 * 1024 * 1024 + 1)), /too large/);
});
