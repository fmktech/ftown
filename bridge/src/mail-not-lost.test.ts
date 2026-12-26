import '../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MailDeliveryService, MAX_INBOX_RESPONSE_BYTES, MAX_MAIL_BODY_LENGTH } from './mail-delivery.js';
import { createMailMessage, MailStore } from './mail-store.js';
import type { MailMessage, Session } from './types.js';

const session = { id: 'reader', name: 'Reader', status: 'running', shellType: 'pi', command: '', bridgeId: 'b', createdAt: '', updatedAt: '' } as unknown as Session;

function fixture(t: TestContext, shell: Partial<Session> = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'ftown-mail-not-lost-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const dir = join(folder, session.id);
  mkdirSync(dir);
  const reader = { ...session, ...shell } as Session;
  const mail = new MailStore(() => dir);
  const timers = new Map<object, { fn: () => void; ms: number }>();
  const service = () => new MailDeliveryService({ mailStore: mail, store: { loadSession: async () => reader, listSessions: async () => [reader] },
    runner: { isRunning: () => true, write: () => true },
    setTimeout: (fn, ms) => { const handle = {}; timers.set(handle, { fn, ms }); return handle; }, clearTimeout: handle => { timers.delete(handle); } });
  let marking: { begun: Promise<void>; go: () => void } | undefined;
  const mark = mail.markDelivered.bind(mail);
  /** The next marking stands still until `go`. */
  const holdMarking = () => {
    let begin!: () => void, go!: () => void;
    const begun = new Promise<void>(resolve => { begin = resolve; }), gate = new Promise<void>(resolve => { go = resolve; });
    mail.markDelivered = async (...args) => { mail.markDelivered = mark; begin(); await gate; return mark(...args); };
    return marking = { begun, go };
  };
  t.after(() => marking?.go());
  const first = service();
  return { dir, reader, mail, timers, holdMarking, service, first,
    fire: (ms: number) => { for (const [handle, timer] of [...timers]) if (timer.ms === ms) { timers.delete(handle); timer.fn(); } },
    add: async (...bodies: string[]) => { const ids: string[] = []; for (const body of bodies) { const message = createMailMessage({ from: 'x', fromName: 'X', to: session.id, type: 'message', body }); ids.push(message.id); await mail.append(message); } return ids; },
    send: (body: string, on = first) => on.acceptMail(reader, { body, from: 'x' }),
    unread: async () => (await mail.listUndelivered(session.id)).map(message => message.body),
    read: async (wait = 0, receipt?: Promise<boolean>, on = first) => {
      const result = await on.readMail(reader, { wait, peek: false, all: false, limit: 50 }, receipt);
      return { ...result, bodies: async () => (await result.messages).map((message: MailMessage) => message.body) };
    } };
}
const turns = async () => { for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve)); };
const until = async (done: () => Promise<boolean> | boolean) => { while (!await done()) await new Promise(resolve => setImmediate(resolve)); };
const report = () => { let tell!: (received: boolean) => void; const receipt = new Promise<boolean>(resolve => { tell = resolve; }); return { receipt, tell }; };
const same = async (f: ReturnType<typeof fixture>, bodies: string[]) => until(async () => JSON.stringify(await f.unread()) === JSON.stringify(bodies));

test('mail whose answer did not arrive goes to the next reader, once and in its order', async t => {
  const f = fixture(t);
  await f.add('a', 'b');
  assert.deepEqual(await (await f.read(0, Promise.resolve(false))).bodies(), ['a', 'b']);
  await f.add('c');
  await same(f, ['a', 'b', 'c']);
  assert.deepEqual(await (await f.read(0, Promise.resolve(true))).bodies(), ['a', 'b', 'c']);
  await turns();
  assert.deepEqual(await (await f.read()).bodies(), []);
});

test('the report that nobody is there may come before the marking has ended', async t => {
  const f = fixture(t), { receipt, tell } = report();
  await f.add('a');
  const { begun, go } = f.holdMarking(), reading = f.read(0, receipt);
  await begun;
  tell(false);
  await turns();
  go();
  await reading;
  await same(f, ['a']);
});

for (const how of ['the computer stops', 'the reader goes away', 'the stop is an orderly one'] as const) for (const at of ['new mail', 'the end of the wait'] as const) {
  test(`${how} while ${at} is marked for a waiting reader`, async t => {
    const f = fixture(t);
    const waiting = await f.read(30, how === 'the reader goes away' ? undefined : Promise.resolve(true));
    assert.equal(waiting.kind, 'longpoll');
    if (at !== 'new mail') await f.add('a');
    const { begun, go } = f.holdMarking();
    const sending = at === 'new mail' ? f.send('a') : f.fire(30_000);
    await begun;
    let stopped: Promise<void> | undefined;
    if (how === 'the computer stops') f.first.stop();
    else if (how === 'the reader goes away') { assert(waiting.kind === 'longpoll'); waiting.abandon(); }
    else stopped = f.first.finish();
    go();
    await sending;
    if (how === 'the stop is an orderly one') {
      await stopped;
      assert.deepEqual(await waiting.bodies(), ['a']);
      assert.deepEqual(await f.unread(), []);
    } else await same(f, ['a']);
  });
}

test('mail taken back goes to a reader that waits already', async t => {
  const f = fixture(t), { receipt, tell } = report();
  await f.add('a');
  await f.read(0, receipt);
  const waiting = await f.read(30, Promise.resolve(true));
  tell(false);
  assert.deepEqual(await waiting.bodies(), ['a']);
  assert.deepEqual(await f.unread(), []);
});

test('mail taken back wakes its agent again, also after a restart and although it was announced before', async t => {
  const f = fixture(t, { shellType: 'claude' });
  const [id] = await f.add('a');
  await f.mail.markNudged(session.id, [id]);
  await f.read(0, Promise.resolve(false));
  await same(f, ['a']);
  assert.equal((await f.mail.listUnnudgedWaking(session.id)).length, 1);
  await until(() => f.timers.size > 0);
});

test('one answer takes what fits, and the rest wakes the agent again', async t => {
  const f = fixture(t, { shellType: 'claude' });
  const bodies = Array.from({ length: 6 }, (_, index) => String(index) + 'x'.repeat(60_000));
  await f.mail.markNudged(session.id, await f.add(...bodies));
  const answer = await f.read(), first = await answer.bodies();
  assert.deepEqual(first, bodies.slice(0, 3));
  assert.ok(Buffer.byteLength(JSON.stringify({ messages: await answer.messages })) <= MAX_INBOX_RESPONSE_BYTES);
  assert.equal((await f.mail.listUnnudgedWaking(session.id)).length, 3);
  await until(() => f.timers.size > 0);
  assert.deepEqual(await (await f.read()).bodies(), bodies.slice(3));
});

for (const at of ['new mail', 'the end of the wait']) test(`a waiting reader too gets only what fits: ${at}`, async t => {
  const f = fixture(t), bodies = Array.from({ length: 4 }, (_, index) => String(index) + 'x'.repeat(60_000));
  const waiting = await f.read(30);
  await f.add(...bodies.slice(0, 3));
  if (at === 'new mail') await f.send(bodies[3]); else { await f.add(bodies[3]); f.fire(30_000); }
  assert.deepEqual(await waiting.bodies(), bodies.slice(0, 3));
  assert.deepEqual(await f.unread(), bodies.slice(3));
});

test('every mail of allowed length in ordinary letters fits whole', async t => {
  const f = fixture(t), body = '漢'.repeat(MAX_MAIL_BODY_LENGTH);
  await f.add(body);
  assert.deepEqual(await (await f.read()).bodies(), [body]);
});

const huge = '\u0001'.repeat(MAX_MAIL_BODY_LENGTH);
test('a mail that never fits is announced once, holds nothing up, and stays unread', async t => {
  const f = fixture(t);
  await f.add(huge, 'small');
  const [notice, small, ...more] = await (await f.read(30)).bodies();
  assert.match(notice, /too large.*ftown harness mail read/);
  assert.deepEqual([small, more], ['small', []]);
  assert.deepEqual(await f.unread(), [huge]);
  assert.equal((await f.mail.listUnnudgedWaking(session.id)).length, 0);
  for (const service of [f.first, f.service()]) {
    const waiting = await f.read(30, undefined, service);
    assert.equal(waiting.kind, 'longpoll');
    await f.send('next', service);
    assert.deepEqual(await waiting.bodies(), ['next']);
  }
});

test('what waits behind notices alone wakes the agent again too', async t => {
  const f = fixture(t, { shellType: 'claude' }), body = '漢'.repeat(MAX_MAIL_BODY_LENGTH);
  await f.add(huge, huge, huge, huge);
  await f.mail.markNudged(session.id, await f.add(body));
  assert.equal((await (await f.read()).bodies()).length, 4);
  assert.deepEqual((await f.mail.listUnnudgedWaking(session.id)).map(message => message.body), [body]);
  assert.deepEqual(await (await f.read()).bodies(), [body]);
});

test('a wait that ends just when the stop begins marks nothing', async t => {
  const f = fixture(t), waiting = await f.read(30);
  await f.add('a');
  f.fire(30_000);
  await f.first.finish();
  assert.deepEqual(await waiting.bodies(), []);
  assert.deepEqual(await f.unread(), ['a']);
});

test('a notice that did not arrive comes again', async t => {
  const f = fixture(t);
  await f.add(huge);
  assert.equal((await (await f.read(0, Promise.resolve(false))).bodies()).length, 1);
  await until(async () => !(await f.mail.listUndelivered(session.id))[0].nudgedAt);
  assert.equal((await (await f.read()).bodies()).length, 1);
});

test('a notice that cannot be remembered is not given, and the other mail still arrives', async t => {
  const f = fixture(t);
  await f.add(huge, 'small');
  f.mail.markNudged = async () => { throw new Error('disk full'); };
  assert.deepEqual(await (await f.read()).bodies(), ['small']);
});

test('the stop waits for an answer on its way', async t => {
  const f = fixture(t), { receipt, tell } = report();
  await f.add('a');
  await f.read(0, receipt);
  let over = false;
  const stopping = f.first.finish().then(() => { over = true; });
  await turns();
  assert.equal(over, false);
  tell(true);
  await stopping;
  assert.deepEqual(await f.unread(), []);
});

test('the stop does not wait longer than two seconds, and what has not arrived by then is unread when it ends', async t => {
  const f = fixture(t);
  await f.add('a');
  await f.read(0, new Promise(() => {}));
  const stopping = f.first.finish();
  await turns();
  assert.deepEqual([...f.timers.values()].map(timer => timer.ms), [1_500, 2_000]);
  f.fire(1_500);
  await stopping;
  assert.deepEqual(await f.unread(), ['a']);
  // A disk that stands still does not hold the stop either.
  const g = fixture(t);
  await g.add('a');
  const { begun } = g.holdMarking();
  void g.read(0, new Promise(() => {}));
  await begun;
  const stuck = g.first.finish();
  g.fire(1_500); g.fire(2_000);
  await stuck;
});

test('an answer that begins only at the end of the stop is taken back too', async t => {
  const f = fixture(t);
  await f.add('a');
  const { begun, go } = f.holdMarking();
  void f.read(0, new Promise(() => {}));
  await begun;
  const stopping = f.first.finish();
  f.fire(1_500);
  go();
  await stopping;
  assert.deepEqual(await f.unread(), ['a']);
});

test('during the stop a reader gets an empty answer at once, and nothing is marked', async t => {
  const f = fixture(t);
  await f.add('a');
  await f.first.finish();
  assert.deepEqual(await (await f.read(30)).bodies(), []);
  await f.send('b');
  assert.deepEqual(await f.unread(), ['a', 'b']);
});

test('mail is put back although it was tidied away meanwhile, but a removed session does not come back', async t => {
  const f = fixture(t);
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const old = { ...createMailMessage({ from: 'x', to: session.id, type: 'message', body: 'old' }), ts: at(0) };
  await f.mail.append(old);
  const marked = await f.mail.markDelivered(session.id, [old.id], 'drain');
  await f.mail.append({ ...createMailMessage({ from: 'x', to: session.id, type: 'message', body: 'new' }), ts: at(1) });
  const { messages } = await (f.mail as unknown as { readInbox(id: string): Promise<{ messages: MailMessage[] }> }).readInbox(session.id);
  await (f.mail as unknown as { replaceInbox(id: string, inbox: unknown): Promise<void> }).replaceInbox(session.id, { messages: messages.filter(message => message.id !== old.id) });
  await f.mail.unmarkDelivered(session.id, marked);
  assert.deepEqual(await f.unread(), ['old', 'new']);
  // Read again meanwhile, by somebody else: that mark stays.
  const [again] = await f.mail.markDelivered(session.id, [old.id], 'cli');
  await f.mail.unmarkDelivered(session.id, [{ ...again, deliveredAt: at(5) }]);
  assert.deepEqual(await f.unread(), ['new']);
  rmSync(f.dir, { recursive: true });
  await assert.rejects(f.mail.unmarkDelivered(session.id, marked), { code: 'ENOENT' });
});
