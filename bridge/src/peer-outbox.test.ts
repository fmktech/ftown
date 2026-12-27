import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { TEAM_EVENT_PATH, teamEvent } from './coordination/peer-team.js';
import { TreeEventLog } from './coordination/tree-events.js';
import { parseMailInput } from './mail-delivery.js';
import { MailStore, createMailMessage } from './mail-store.js';
import { PeerTargetError } from './peer-control.js';
import { MAX_QUEUED_MAIL_PER_BRIDGE, PEER_MAIL_EXPIRY_MS, PeerOutbox, type PeerOutboxDeps } from './peer-outbox.js';
import { CHILD_PLAN_PATH } from './remote-child-plan.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import type { ApplicationJson } from './security/protocol.js';

type Reply = { status: number; body: ApplicationJson };
interface Attempt { path: string; discovery: string; body: Record<string, unknown> }

const mailInput = (body: string, extra: Record<string, unknown> = {}) => {
  const parsed = parseMailInput({ body, from: 'worker', ...extra });
  assert.ok(parsed.ok);
  return parsed.mail;
};

/** Peer bridge B with a real inbox and event log, behind a link the test opens, closes and breaks. */
async function world(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-peer-outbox-'));
  const path = join(dir, 'outbox.sqlite');
  const inbox = new MailStore(id => join(dir, 'peer', id));
  const events = new TreeEventLog({ sessionDir: id => join(dir, 'peer', id), now: Date.now });
  const w = {
    path, inbox, events,
    online: true, rosterCurrent: true, now: Date.now(),
    roster: [{ bridgeId: 'B', label: 'Travel laptop', endpoint: { id: 'B-key' } }],
    attempts: [] as Attempt[], plans: [] as unknown[], notices: [] as { to: string; body: string; idempotencyKey: string }[],
    /** Answers instead of the peer's inbox when it returns a value. */
    answer: undefined as ((sessionId: string) => Reply | Promise<Reply> | undefined) | undefined,
    /** The peer applies this many requests, each time dropping the link before its answer. */
    loseReplies: 0,
    notify: undefined as PeerOutboxDeps['notify'] | undefined,
    outbox: undefined as unknown as PeerOutbox,
    async restart() { await w.outbox.close(); w.outbox = openOutbox(); },
    bodies: async (session: string) => (await inbox.listAll(session, 0)).map(message => message.body),
  };
  const openOutbox = () => new PeerOutbox(path, {
    now: () => w.now,
    rosterCurrent: () => w.rosterCurrent,
    notify: async (to, notice) => {
      if (w.notify) return w.notify(to, notice);
      w.notices.push({ to, ...notice });
      return true;
    },
    peers: {
      resolve(target) {
        const peer = w.roster.find(item => item.bridgeId === target || item.label === target);
        if (!peer) throw new PeerTargetError(404, `Unknown bridge "${target}"`);
        return peer as unknown as LedgerBridge;
      },
      async http(_owner, method, route, body, _timeout, discovery = 'on-demand') {
        assert.equal(method, 'POST');
        w.attempts.push({ path: route, discovery, body: body as Record<string, unknown> });
        if (!w.online) throw new PeerTargetError(503, 'No data connection to Travel laptop; request not sent');
        let reply: Reply = { status: 200, body: { ok: true } };
        if (route === TEAM_EVENT_PATH) {
          const packet = teamEvent.parse(body);
          await events.append(packet.manager, { ...packet.event, deliveryId: packet.deliveryId });
        } else if (route === CHILD_PLAN_PATH) w.plans.push(body);
        else {
          const session = /^\/api\/sessions\/([^/]+)\/inbox$/.exec(route)![1];
          const custom = await w.answer?.(session);
          if (custom) reply = custom;
          else {
            const message = createMailMessage({ ...body as ReturnType<typeof mailInput>, to: session });
            await inbox.append(message);
            reply = { status: 201, body: { id: message.id } };
          }
        }
        if (w.loseReplies > 0) {
          w.loseReplies--;
          w.online = false;
          throw new PeerTargetError(504, 'Direct link lost before confirmation');
        }
        return reply;
      },
    },
  });
  w.outbox = openOutbox();
  t.after(async () => { await w.outbox.close(); await rm(dir, { recursive: true, force: true }); });
  return w;
}

test('mail to an online bridge is delivered at once, under the id its sender is told', async t => {
  const w = await world(t);
  const result = await w.outbox.sendMail('Travel laptop', 'parent', mailInput('done', { type: 'result', fromName: 'Worker' }));
  assert.equal(result.state, 'delivered');
  assert.deepEqual(result.bridge, { id: 'B', label: 'Travel laptop' });
  const [message] = await w.inbox.listAll('parent', 0);
  assert.deepEqual([message.id, message.from, message.fromName, message.type, message.body], [result.id, 'worker', 'Worker', 'result', 'done']);
  assert.equal(w.attempts[0].discovery, 'on-demand');
  assert.equal((await stat(w.path)).mode & 0o077, 0, 'queued mail is readable only by its owner');
});

test('mail to an offline bridge is queued across a restart and arrives once, in order, when a link opens', async t => {
  const w = await world(t);
  w.online = false;
  const results = [];
  for (const body of ['one', 'two', 'three']) results.push(await w.outbox.sendMail('B', 'parent', mailInput(body)));
  assert.deepEqual(results.map(r => r.state === 'queued' && r.reason), ['offline', 'offline', 'offline']);
  await w.restart();
  await w.outbox.flush();
  assert.deepEqual(await w.bodies('parent'), []);
  w.online = true;
  w.outbox.linkOpened('B');
  await w.outbox.flush();
  assert.deepEqual(await w.bodies('parent'), ['one', 'two', 'three']);
  assert.deepEqual((await w.inbox.listAll('parent', 0)).map(m => m.id), results.map(r => r.id));
  const settled = w.attempts.length;
  await w.restart();
  await w.outbox.flush();
  assert.equal(w.attempts.length, settled, 'delivered mail left the queue');
  assert.deepEqual(w.notices, []);
});

test('retries back off and never ask for hosted signaling', async t => {
  const w = await world(t);
  w.online = false;
  await w.outbox.sendMail('B', 'parent', mailInput('hello'));
  await w.outbox.sendMail('B', 'other', mailInput('hi'));
  w.attempts.length = 0;
  // An hour of 30-second maintenance ticks, then a restart.
  for (let tick = 0; tick < 120; tick++) { w.now += 30_000; await w.outbox.flush(); }
  assert.ok(w.attempts.length > 0 && w.attempts.length <= 40, `${w.attempts.length} attempts in an hour`);
  await w.restart();
  await w.outbox.flush();
  assert.deepEqual([...new Set(w.attempts.map(a => a.discovery))], ['queued']);
});

test('a link lost after the peer applied the mail leaves exactly one message, even after the inbox was compacted', async t => {
  const w = await world(t);
  w.loseReplies = 1;
  const result = await w.outbox.sendMail('B', 'parent', mailInput('once'));
  assert.deepEqual([result.state, result.state === 'queued' && result.reason], ['queued', 'unconfirmed']);
  assert.deepEqual(await w.bodies('parent'), ['once']);
  // The recipient reads it, and enough later mail arrives to push the original out.
  for (let i = 0; i < 501; i++) await w.inbox.append(createMailMessage({ from: 'x', to: 'parent', type: 'fyi', body: `later ${i}` }));
  await w.inbox.markDelivered('parent', (await w.inbox.listAll('parent', 0)).map(m => m.id), 'poll');
  assert.equal((await w.bodies('parent')).includes('once'), false);
  await w.restart();
  w.online = true;
  await w.outbox.flush();
  assert.equal(w.attempts.length, 2);
  assert.equal(w.attempts[0].body.idempotencyKey, w.attempts[1].body.idempotencyKey);
  assert.equal((await w.bodies('parent')).includes('once'), false, 'the late retry was recognized');
  await w.outbox.flush();
  assert.equal(w.attempts.length, 2);
});

test('a session that cannot take its mail does not hold up another session on the same bridge', async t => {
  const w = await world(t);
  const stalled = Promise.withResolvers<Reply>();
  const reached = Promise.withResolvers<void>();
  w.answer = session => {
    if (session !== 'stuck') return undefined;
    reached.resolve();
    return stalled.promise;
  };
  const first = w.outbox.sendMail('B', 'stuck', mailInput('a'));
  await reached.promise;
  const second = w.outbox.sendMail('B', 'stuck', mailInput('b'));
  assert.equal((await w.outbox.sendMail('B', 'free', mailInput('c'))).state, 'delivered');
  stalled.resolve({ status: 503, body: { error: 'Mail store not ready' } });
  assert.deepEqual((await Promise.all([first, second])).map(r => r.state === 'queued' && r.reason), ['waiting', 'waiting']);
  w.answer = undefined;
  assert.equal((await w.outbox.sendMail('B', 'stuck', mailInput('d'))).state, 'queued', 'later mail may not overtake');
  w.now += 60_000;
  await w.outbox.flush();
  assert.deepEqual(await w.bodies('stuck'), ['a', 'b', 'd']);
});

for (const code of ['peer_unavailable', 'bridge_updating']) test(`mail to a bridge that answers ${code} is retried shortly, without a maintenance tick`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await world(t);
  w.answer = () => ({ status: 503, body: { error: 'Not now', code } });
  assert.equal((await w.outbox.sendMail('B', 'parent', mailInput('hello'))).state, 'queued');
  await w.outbox.flush();
  assert.equal(w.attempts.length, 1, 'not due yet');
  w.answer = undefined;
  w.now += 6_000;
  t.mock.timers.tick(6_000);
  await w.outbox.close();
  assert.deepEqual(await w.bodies('parent'), ['hello']);
});

test('a retry runs when its wait is over, although the computer\'s clock was set back meanwhile', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await world(t);
  w.answer = () => ({ status: 503, body: { error: 'bridge starting' } });
  const first = await w.outbox.sendMail('B', 'parent', mailInput('soon'));
  await w.outbox.flush(); // the first attempt is over
  assert.deepEqual([first.state, w.attempts.length], ['queued', 1]);
  w.answer = undefined; w.now -= 1_000;
  t.mock.timers.tick(5_050);
  await w.outbox.close();
  assert.deepEqual([w.attempts.length, await w.bodies('parent')], [2, ['soon']]);
});

test('a queue file that cannot be used for a moment, when a wait is over or an attempt has ended, does not end the bridge', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(console, 'warn', () => {});
  const w = await world(t);
  w.answer = () => ({ status: 503, body: { error: 'bridge starting' } });
  await w.outbox.sendMail('B', 'parent', mailInput('soon'));
  await w.outbox.flush();
  w.answer = undefined;
  const { db } = w.outbox as unknown as { db: DatabaseSync }, prepare = db.prepare;
  const broken = () => { throw new Error('unable to open database file'); };
  db.prepare = broken;
  t.mock.timers.tick(5_050); // the wait is over
  assert.equal(warn.mock.callCount(), 2);
  db.prepare = prepare;
  w.now += 6_000;
  w.answer = () => { db.prepare = broken; return undefined; };
  void w.outbox.flush().catch(() => {});
  for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); // an unhandled rejection would fail this test
  db.prepare = prepare; w.answer = undefined; w.now += 60 * 60_000;
  await w.outbox.flush();
  assert.deepEqual(await w.bodies('parent'), ['soon']);
});

test('an attempt that fails while the outbox closes leaves nothing behind that runs later', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await world(t);
  const answer = Promise.withResolvers<Reply>();
  w.answer = () => answer.promise;
  const sending = w.outbox.sendMail('B', 'parent', mailInput('late'));
  while (!w.attempts.length) await new Promise(resolve => setImmediate(resolve));
  const closing = w.outbox.close();
  answer.resolve({ status: 503, body: { error: 'Bridge is starting', code: 'peer_unavailable' } });
  await closing;
  assert.equal((await sending).state, 'queued');
  assert.equal((w.outbox as unknown as { timers: Set<unknown> }).timers.size, 0);
  t.mock.timers.tick(6_000); // a timer that is still there would use the closed database
  assert.equal(w.attempts.length, 1);
});

test('a refusal is returned to a waiting sender and is not mailed as well', async t => {
  const w = await world(t);
  w.answer = () => ({ status: 404, body: { error: 'Session not found' } });
  const result = await w.outbox.sendMail('B', 'gone', mailInput('hello'));
  assert.deepEqual(result.state === 'failed' && [result.status, result.error], [404, 'Session not found']);
  await w.outbox.flush();
  assert.equal(w.attempts.length, 1);
  assert.deepEqual(w.notices, []);
});

test('queued mail for a session that is gone is reported once per sender, even when the notice is interrupted', async t => {
  const w = await world(t);
  w.online = false;
  await w.outbox.sendMail('B', 'gone', mailInput('first'));
  await w.outbox.sendMail('B', 'gone', mailInput('second'));
  await w.outbox.sendMail('B', 'gone', mailInput('from another sender', { from: 'colleague' }));
  w.online = true;
  w.answer = () => ({ status: 404, body: { error: 'Session not found' } });
  const keys: string[] = [];
  w.notify = async (_to, notice) => { keys.push(notice.idempotencyKey); return false; };
  w.outbox.linkOpened('B');
  await w.outbox.flush();
  w.notify = undefined;
  await w.restart();
  await w.outbox.flush();
  assert.deepEqual(w.notices.map(n => n.to), ['worker', 'colleague']);
  assert.deepEqual(w.notices.map(n => n.idempotencyKey), [...new Set(keys)], 'the inbox recognizes a repeated notice');
  assert.match(w.notices[0].body, /session gone on bridge Travel laptop was not delivered: that session no longer exists there/);
  assert.match(w.notices[0].body, /"first"\n.*"second"$/);
  await w.restart();
  await w.outbox.flush();
  assert.equal(w.notices.length, 2);
  assert.equal(w.attempts.filter(a => a.discovery === 'queued').length, 1, 'one refusal settles the whole destination');
});

test('a forbidden sender stops; a peer that only needs a new handshake is retried', async t => {
  const w = await world(t);
  w.online = false;
  await w.outbox.sendMail('B', 'parent', mailInput('kept'));
  w.online = true;
  w.answer = () => ({ status: 403, body: { error: 'epoch_changed', code: 'epoch_changed' } });
  w.outbox.linkOpened('B');
  await w.outbox.flush();
  assert.deepEqual(w.notices, []);
  w.answer = () => ({ status: 403, body: { error: 'permission_denied', code: 'permission_denied' } });
  w.now += 60_000;
  await w.outbox.flush();
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0].body, /refused it \(permission_denied\)/);
  const settled = w.attempts.length;
  w.now += 3_600_000;
  await w.outbox.flush();
  assert.equal(w.attempts.length, settled);
});

test('mail expires with one notice, which admits an unconfirmed attempt', async t => {
  const w = await world(t);
  w.loseReplies = 1;
  await w.outbox.sendMail('B', 'parent', mailInput('maybe'));
  await w.outbox.sendMail('B', 'other', mailInput('never sent'));
  w.now += PEER_MAIL_EXPIRY_MS - 1;
  await w.outbox.flush();
  assert.deepEqual(w.notices, []);
  w.now += 1;
  await w.outbox.flush();
  await w.outbox.flush();
  assert.equal(w.notices.length, 2);
  assert.match(w.notices[0].body, /expired[^]*may still have received it/);
  assert.doesNotMatch(w.notices[1].body, /may still have received it/);
});

test('a removed or re-enrolled bridge never receives queued mail; an unreadable roster keeps it', async t => {
  const w = await world(t);
  const [laptop] = w.roster;
  w.online = false;
  await w.outbox.sendMail('B', 'parent', mailInput('secret'));
  w.online = true;
  w.attempts.length = 0;
  w.roster = [];
  w.rosterCurrent = false;
  await w.outbox.flush();
  assert.deepEqual(w.notices, []);
  // Another bridge labeled like the removed one's id is not the destination either.
  w.roster = [{ ...laptop, bridgeId: 'C', label: 'B' }];
  w.rosterCurrent = true;
  await w.outbox.flush();
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0].body, /no longer paired/);
  assert.deepEqual(w.attempts, []);

  w.roster = [laptop];
  w.online = false;
  await w.outbox.sendMail('B', 'parent', mailInput('secret too'));
  w.online = true;
  w.attempts.length = 0;
  w.roster = [{ ...laptop, endpoint: { id: 'new-key' } }];
  w.outbox.linkOpened('B');
  await w.outbox.flush();
  assert.equal(w.notices.length, 2);
  assert.deepEqual(w.attempts, []);
});

test('the queue for one bridge is bounded, and refusing more mail keeps what is queued', async t => {
  const w = await world(t);
  w.online = false;
  for (let i = 0; i < MAX_QUEUED_MAIL_PER_BRIDGE; i++) await w.outbox.sendMail('B', 'parent', mailInput(`m${i}`));
  await assert.rejects(w.outbox.sendMail('B', 'parent', mailInput('too many')), /Mail queue for Travel laptop is full/);
  w.online = true;
  w.outbox.linkOpened('B');
  await w.outbox.flush();
  assert.equal((await w.bodies('parent')).length, MAX_QUEUED_MAIL_PER_BRIDGE);
});

test('a repeated key while the first copy is queued does not queue a second', async t => {
  const w = await world(t);
  w.online = false;
  const question = () => w.outbox.sendMail('B', 'parent', mailInput('Budget?', { idempotencyKey: 'parent-question:1' }));
  assert.equal((await question()).id, (await question()).id);
  w.online = true;
  w.outbox.linkOpened('B');
  await w.outbox.flush();
  assert.deepEqual(await w.bodies('parent'), ['Budget?']);
});

const child = { id: 'C', bridgeId: 'A', parentBridgeId: 'B', parentSessionId: 'middle' };

test('restarts after losing a manager receipt, with one event and its following plan completion', async t => {
  const w = await world(t);
  w.loseReplies = 1;
  w.outbox.event(child, { sessionId: 'C', sessionName: 'Worker', kind: 'status', summary: 'done' });
  w.outbox.plan(child, 'complete');
  await w.outbox.flush();
  assert.equal(await w.events.head('middle'), 1);
  assert.deepEqual(w.plans, []);
  await w.restart();
  w.online = true;
  await w.outbox.flush();
  assert.equal(await w.events.head('middle'), 1);
  assert.deepEqual(w.plans, [{ action: 'complete', parentId: 'middle', childId: 'C' }]);
});

test('child updates left pending by an earlier version are delivered once and in order', async t => {
  const w = await world(t);
  await w.outbox.close();
  const db = new DatabaseSync(w.path);
  db.exec('CREATE TABLE IF NOT EXISTS pending(seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL)');
  const legacy = (body: string) => db.prepare('INSERT INTO pending(owner, body) VALUES (?,?)').run('B', body);
  const event = (summary: string) => JSON.stringify({ event: { manager: 'middle', deliveryId: crypto.randomUUID(),
    event: { sessionId: 'C', sessionName: 'Worker', kind: 'status', summary } } });
  legacy(event('first'));
  legacy('not json');
  legacy(event('second'));
  legacy(JSON.stringify({ child, action: 'release' }));
  db.close();
  await w.restart();
  await w.restart();
  await w.outbox.flush();
  assert.deepEqual((await w.events.read('middle')).events.map(e => e.summary), ['first', 'second']);
  assert.deepEqual(w.plans, [{ action: 'release', parentId: 'middle', childId: 'C' }]);
  const reopened = new DatabaseSync(w.path);
  assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM pending').get()!.n, 0, 'the old table remains usable after a rollback');
  reopened.close();
});

test('after a restart everything waiting is tried at once, also when nobody told that the link had opened', async t => {
  const w = await world(t);
  w.online = false;
  await w.outbox.sendMail('B', 'parent', mailInput('waits'));
  for (let i = 0; i < 5; i++) { w.now += 6 * 60_000; await w.outbox.flush(); }
  w.online = true;
  await w.outbox.flush();
  assert.deepEqual(await w.bodies('parent'), [], 'the pause of that computer still runs');
  await w.restart();
  await w.outbox.flush();
  assert.deepEqual(await w.bodies('parent'), ['waits']);
});
