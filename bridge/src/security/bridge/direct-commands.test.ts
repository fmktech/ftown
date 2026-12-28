import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { generateEndpoint, open, parseSecureEnvelope, seal } from '../crypto.js';
import type { ApplicationJson, InboundTransportContext, SecureApplication, VerifiedApplication } from '../protocol.js';
import { BridgeSecurityService } from './security.js';
import { EncryptedPeerChannel, type DirectCommands } from './direct.js';
import type { SecureExecutionObserver } from './execution-observer.js';
import { BridgeStartingError } from './errors.js';
import type { DirectMessage } from '../../direct-transport/contract.js';
import { FrameAssembler, isFrame } from '../../direct-transport/framing.js';

const owner = '7bac2a7f-c58e-4845-856f-8283fb07ad96';

type Dispatch = DirectCommands['dispatch'];
async function fixture(t: { after(fn: () => Promise<void>): void }, dispatch?: Dispatch, transport: 'webrtc' | 'loopback-ws' = 'webrtc', observer?: SecureExecutionObserver,
  gate?: { stops(): number; deliver(frame: DirectMessage): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-direct-commands-'));
  const identity = await generateEndpoint(owner, 'bridge');
  const client = await generateEndpoint(owner, 'local-cli');
  // Advance between clock reads so reply lifetimes also cover a millisecond boundary.
  let clock = Date.now();
  const security = new BridgeSecurityService(identity, 'bridge', dir, { relayUserId: 'owner@example.test', now: () => ++clock });
  t.after(async () => { await security.close(); await rm(dir, { recursive: true, force: true }); });
  await security.policy.provisionLocalEndpoint(client.endpoint);
  const pairId = randomUUID();
  const route: InboundTransportContext = { transport, bridgeId: 'bridge', pairId, channel: `direct:${transport}:bridge:${pairId}` };
  const wire: string[] = [];
  let closures = 0, fail = false;
  // Resolves each time something is written to the wire, so tests wait on the answer itself.
  let wake: (() => void) | null = null;
  const channel = new EncryptedPeerChannel(security, route, json => {
    if (fail) { fail = false; throw new Error('not open'); }
    wire.push(json); wake?.();
  },
    frame => { gate?.deliver(frame); wake?.(); }, () => {}, () => { closures++; wake?.(); }, dispatch ? { dispatch, observer } : undefined, gate?.stops);
  t.after(async () => channel.close());
  const envelope = (purpose: 'hello' | 'application', body: unknown, receiverEpoch: string | null, messageId: string = randomUUID()) => seal(client, identity.endpoint, {
    type: 'ftown_encrypted', version: 1, senderId: client.endpoint.id, recipientId: identity.endpoint.id, ownerId: owner, bridgeId: 'bridge', channel: route.channel,
    purpose, messageId, createdAt: Date.now(), expiresAt: Date.now() + 60000, receiverEpoch }, new TextEncoder().encode(JSON.stringify(body)));
  /** Everything the bridge wrote, reassembled and opened by the client (the welcome is skipped). */
  const received = async (): Promise<SecureApplication[]> => {
    const assembler = new FrameAssembler();
    const applications: SecureApplication[] = [];
    for (const item of wire) {
      const whole = isFrame(item) ? assembler.push(item) : item;
      if (whole === null) continue;
      const packet = parseSecureEnvelope(JSON.parse(whole));
      if (packet.purpose !== 'application') continue;
      const bytes = await open(client, identity.endpoint, packet, { ownerId: owner, bridgeId: 'bridge', recipientId: client.endpoint.id,
        channel: route.channel, purpose: 'application' });
      applications.push(JSON.parse(new TextDecoder().decode(bytes)) as SecureApplication);
    }
    return applications;
  };
  const until = async (done: () => Promise<boolean> | boolean): Promise<void> => {
    while (!(await done())) await new Promise<void>(resolve => { wake = resolve; });
    wake = null;
  };
  await channel.receive(JSON.stringify(await envelope('hello', { type: 'hello', challenge: randomUUID() }, null)));
  const command = async (type: string, payload: { [key: string]: ApplicationJson }): Promise<string> => {
    const requestId = randomUUID();
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : null;
    await channel.receive(JSON.stringify(await envelope('application', { type: 'application', route: { kind: 'command', requestId, command: type, sessionId },
      data: { type, requestId, payload: { ...payload, bridgeId: 'bridge' } }, mcp: null }, security.receiverEpoch, requestId)));
    return requestId;
  };
  const answer = async (requestId: string) => (await received()).find(app => app.route.kind === 'response' && app.route.requestId === requestId);
  const frame = async (data: DirectMessage): Promise<void> => channel.receive(JSON.stringify(await envelope('application', { type: 'application',
    route: { kind: 'terminal', sessionId: 'sessionId' in data ? data.sessionId : '', frameType: data.kind, pairId }, data, mcp: null }, security.receiverEpoch)));
  const pings = async () => (await received()).filter(app => (app.data as { kind?: string }).kind === 'ping').length;
  return { channel, command, frame, pings, failNextSend: () => { fail = true; },
    /** Answers are sealed only after the returned function was called. */
    holdSeal: () => {
      const seal = security.sealTo.bind(security), open = Promise.withResolvers<void>();
      security.sealTo = async (...args: Parameters<typeof seal>) => { await open.promise; return seal(...args); };
      return () => { security.sealTo = seal; open.resolve(); };
    }, received, answer, until, wire, pairId, closures: () => closures };
}

const sessions = (count: number): Dispatch => async (message: VerifiedApplication) => ({ type: 'command_response',
  response: { requestId: message.envelope.messageId, success: true, data: { sessions: Array.from({ length: count }, (_, index) => ({ id: `s${index}`, title: 'x'.repeat(200) })) } } });

test('an authorized channel that serves commands says so; one that does not stays silent', async t => {
  const serving = await fixture(t, sessions(1));
  await serving.until(async () => (await serving.received()).length === 1);
  assert.deepEqual((await serving.received())[0].data, { kind: 'capabilities', commands: true });
  assert.deepEqual((await serving.received())[0].route, { kind: 'terminal', sessionId: '', frameType: 'capabilities', pairId: serving.pairId });

  const plain = await fixture(t);
  await plain.channel.drain();
  assert.deepEqual(await plain.received(), []);
});

for (const transport of ['webrtc', 'loopback-ws'] as const) {
  test(`a read command is answered on the ${transport} channel`, async t => {
    const seen: string[] = [];
    const f = await fixture(t, async message => {
      const route = message.application.route;
      seen.push(route.kind === 'command' ? route.command : route.kind);
      return sessions(2)(message);
    }, transport);
    const requestId = await f.command('list_sessions', {});
    await f.until(async () => !!(await f.answer(requestId)));
    const reply = (await f.answer(requestId))!.data as { type: string; response: { success: boolean; data: { sessions: unknown[] } } };
    assert.equal(reply.type, 'command_response');
    assert.equal(reply.response.data.sessions.length, 2);
    assert.deepEqual(seen, ['list_sessions']);
    assert.equal(f.closures(), 0);
  });
}

test('an answer too large for one message is framed and reassembles', async t => {
  const f = await fixture(t, sessions(1200));
  const requestId = await f.command('list_sessions', {});
  await f.until(async () => !!(await f.answer(requestId)));
  assert.ok(f.wire.filter(isFrame).length > 1, 'the answer was split');
  assert.ok(f.wire.every(item => item.length <= 32_100), 'every message fits a data channel');
  const reply = (await f.answer(requestId))!.data as { response: { data: { sessions: unknown[] } } };
  assert.equal(reply.response.data.sessions.length, 1200);
});

test('a command that changes something is served too, and the update observer hears the whole exchange', async t => {
  const heard: string[] = [];
  const observer: SecureExecutionObserver = { admitted: () => { heard.push('admitted'); }, sealed: () => { heard.push('sealed'); },
    delivered: () => { heard.push('delivered'); }, failed: () => { heard.push('failed'); } };
  const seen: string[] = [];
  const f = await fixture(t, async message => {
    const route = message.application.route;
    seen.push(route.kind === 'command' ? `${route.command}:${route.sessionId}` : route.kind);
    return { type: 'command_response', response: { requestId: message.envelope.messageId, success: true } };
  }, 'webrtc', observer);
  const requestId = await f.command('stop_session', { sessionId: 's1' });
  await f.until(async () => !!(await f.answer(requestId)) && heard.includes('delivered'));
  const envelope = f.wire.map(json => parseSecureEnvelope(JSON.parse(json))).find(packet => packet.messageId === requestId);
  assert.ok(envelope);
  assert.equal(envelope.expiresAt - envelope.createdAt, 120_000);
  assert.deepEqual(seen, ['stop_session:s1']);
  assert.deepEqual(heard, ['admitted', 'sealed', 'delivered']);
  assert.equal(f.closures(), 0);
});

test('a failed dispatch is answered as outcome unknown, never silently', async t => {
  const f = await fixture(t, async () => { throw new Error('boom'); });
  const requestId = await f.command('stop_session', { sessionId: 's1' });
  await f.until(async () => !!(await f.answer(requestId)));
  assert.deepEqual((await f.answer(requestId))!.data, { status: 500, body: { error: 'outcome_unknown', code: 'outcome_unknown', outcomeUnknown: true } });
  assert.equal(f.closures(), 0);
});

test('connection setup commands are not accepted on a direct channel', async t => {
  let dispatched = 0;
  const f = await fixture(t, async message => { dispatched++; return sessions(0)(message); });
  await f.command('terminal_watch', { sessionId: 's1' });
  await f.until(() => f.closures() > 0);
  assert.equal(dispatched, 0);
});

test('a bridge that is still starting answers so, and the channel stays up', async t => {
  const f = await fixture(t, async () => { throw new BridgeStartingError(); });
  const requestId = await f.command('list_sessions', {});
  await f.until(async () => !!(await f.answer(requestId)));
  assert.deepEqual((await f.answer(requestId))!.data, { type: 'command_response',
    response: { requestId, success: false, error: 'Bridge is starting', data: { code: 'bridge_starting', retryable: true } } });
  assert.equal(f.closures(), 0);
});

test('without a dispatcher a command goes unanswered and terminal traffic is unaffected', async t => {
  const f = await fixture(t);
  const requestId = await f.command('list_sessions', {});
  await f.channel.drain();
  assert.equal(await f.answer(requestId), undefined);
  assert.equal(f.closures(), 0);
});

async function stopped(t: { after(fn: () => Promise<void>): void }) {
  const state = { stops: 0, admitted: 0, onTaken() {} }, taken: string[] = [];
  const f = await fixture(t, async message => { taken.push('command'); return sessions(1)(message); }, 'loopback-ws',
    { admitted: () => { state.admitted++; }, sealed() {}, delivered() {}, failed() {} }, { stops: () => state.stops,
    deliver: frame => { taken.push(frame.kind === 'input' ? frame.data : frame.kind); state.onTaken(); } });
  const key = (data: string) => f.frame({ kind: 'input', sessionId: 's1', data });
  return { ...f, state, taken, key };
}

test('after a stop of the computer a channel takes in nothing until the other side answers a ping sent after it', async t => {
  const f = await stopped(t);
  await f.key('before');
  f.state.stops++;
  await f.key('a'); await f.command('list_sessions', {}); await f.frame({ kind: 'ping' }); await f.key('b');
  await f.until(async () => await f.pings() === 1);
  // The ping of the other side waits too: its answer would prove input that may still be dropped.
  assert.deepEqual(f.taken, ['before']);
  await f.frame({ kind: 'pong' });
  assert.deepEqual(f.taken, ['before', 'a', 'command', 'ping', 'b']);
  await f.key('c');
  assert.equal(f.taken.at(-1), 'c');
  assert.equal(await f.pings(), 1);
});

test('answers to pings from before the stop prove nothing, and go on to the one who asked', async t => {
  const f = await stopped(t);
  f.channel.send({ kind: 'ping' }); f.channel.send({ kind: 'ping' });
  await f.until(async () => await f.pings() === 2);
  f.state.stops++;
  await f.key('a');
  await f.until(async () => await f.pings() === 3);
  await f.frame({ kind: 'pong' }); await f.frame({ kind: 'pong' });
  assert.deepEqual(f.taken, ['pong', 'pong']);
  // Only its own answer is kept from the one who counts them.
  await f.frame({ kind: 'pong' });
  assert.deepEqual(f.taken, ['pong', 'pong', 'a']);
});

test('tells of the answer to a question, but not while something is held that was sent before it', async t => {
  const f = await stopped(t), read: string[] = [];
  f.channel.send({ kind: 'ping' }); f.channel.send({ kind: 'ping' }, undefined, () => read.push('one')); f.channel.send({ kind: 'ping' }, undefined, () => read.push('two'));
  await f.until(async () => await f.pings() === 3);
  await f.frame({ kind: 'pong' }); assert.deepEqual(read, []); // to the question before
  await f.frame({ kind: 'pong' }); assert.deepEqual(read, ['one']);
  f.state.stops++; await f.key('a'); await f.until(async () => await f.pings() === 4);
  await f.frame({ kind: 'pong' }); await f.frame({ kind: 'pong' }); assert.equal(f.taken.at(-1), 'a'); assert.deepEqual(read, ['one']);
});

test('an answer to a question inside output from before the stop proves nothing either', async t => {
  const f = await stopped(t);
  f.channel.send({ kind: 'output', sessionId: 's', data: 'x', seq: 1 }); f.channel.send({ kind: 'output', sessionId: 's', data: 'x', seq: 2, ask: true });
  await f.channel.drain(); f.state.stops++;
  await f.key('a');
  await f.until(async () => await f.pings() === 1);
  await f.frame({ kind: 'pong' }); assert.deepEqual(f.taken, ['pong']);
  await f.frame({ kind: 'pong' }); assert.deepEqual(f.taken, ['pong', 'a']);
});

test('after a second stop only the answer to the newest ping counts; neither answer reaches the one who counts them', async t => {
  const f = await stopped(t);
  f.state.stops++;
  await f.key('a');
  await f.until(async () => await f.pings() === 1);
  f.state.stops++;
  await f.key('b');
  await f.until(async () => await f.pings() === 2);
  await f.frame({ kind: 'pong' });
  assert.deepEqual(f.taken, []);
  await f.frame({ kind: 'pong' });
  assert.deepEqual(f.taken, ['a', 'b']);
});

test('the answer to the ping before proves nothing while the new ping is still on its way out', async t => {
  const f = await stopped(t);
  f.state.stops++;
  await f.key('a');
  await f.until(async () => await f.pings() === 1);
  f.state.stops++;
  // Both wait in the socket; the new ping is not even sealed when the old answer is read.
  const release = f.holdSeal();
  await f.key('b');
  await f.frame({ kind: 'pong' });
  release();
  assert.deepEqual(f.taken, []);
  await f.until(async () => await f.pings() === 2);
  await f.frame({ kind: 'pong' });
  assert.deepEqual(f.taken, ['a', 'b']);
});

test('pings that were never sent are not counted', async t => {
  const f = await stopped(t);
  await f.channel.drain();
  f.failNextSend(); f.channel.send({ kind: 'ping' });
  await f.channel.drain();
  f.state.stops++;
  await f.key('a');
  await f.until(async () => await f.pings() === 1);
  await f.frame({ kind: 'pong' });
  assert.deepEqual(f.taken, ['a']);
});

test('what waits when the channel closes is dropped', async t => {
  const f = await stopped(t);
  f.state.stops++;
  await f.key('a');
  await f.until(async () => await f.pings() === 1);
  f.channel.close();
  await f.frame({ kind: 'pong' });
  assert.deepEqual(f.taken, []);
});

test('a channel that closes while the waiting messages go on takes in no more of them', async t => {
  const f = await stopped(t);
  f.state.stops++;
  await f.key('a'); await f.key('b'); await f.command('list_sessions', {});
  await f.until(async () => await f.pings() === 1);
  f.state.onTaken = () => f.channel.close();
  await f.frame({ kind: 'pong' });
  assert.deepEqual(f.taken, ['a']);
  assert.equal(f.state.admitted, 0);
});

for (const closed of [false, true]) {
  test(`without an answer the channel ends after a minute${closed ? '; one that is closed already is left alone' : ''}`, async t => {
    const f = await stopped(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    f.state.stops++;
    await f.key('a');
    t.mock.timers.tick(59_000);
    assert.equal(f.closures(), 0);
    if (closed) f.channel.close();
    t.mock.timers.tick(1_000);
    assert.equal(f.closures(), closed ? 0 : 1);
    assert.deepEqual(f.taken, []);
  });
}
