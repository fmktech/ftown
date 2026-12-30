import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MailStore, createMailMessage } from './mail-store.js';
import type { PullRequestObservation } from './pull-request-status.js';

const url = 'https://github.com/owner/repo/pull/1';
const observation = (state: PullRequestObservation['state'], headOid = 'abc'): PullRequestObservation => ({ url, state, checkedAt: '2026-01-01T00:00:00.000Z', stale: false, attempt: 1, headOid });
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-pr-mail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 's'));
  return { dir, store: new MailStore(id => join(dir, id)) };
}
test('atomically commits observed transitions and survives restart and delivered pruning', async t => {
  const { dir, store } = await fixture(t);
  const first = await store.commitPullRequestObservation('s', 'link', observation('failed'));
  assert.equal(first.enqueued, true);
  assert.equal((await store.commitPullRequestObservation('s', 'link', observation('failed'))).enqueued, false);
  const mail = await store.listAll('s', 0); assert.equal(mail.length, 1);
  assert.match(mail[0].body, /rollup checks failed/); assert.match(mail[0].body, /Observed head: abc/);
  assert.equal((await store.commitPullRequestObservation('s', 'link', observation('unknown'))).enqueued, false);
  assert.equal((await store.commitPullRequestObservation('s', 'link', { ...observation('passed'), stale: true })).enqueued, false);
  assert.equal((await store.commitPullRequestObservation('s', 'link', observation('in_progress'))).enqueued, false);
  assert.equal((await store.commitPullRequestObservation('s', 'link', observation('failed'))).enqueued, true);
  assert.equal((await store.commitPullRequestObservation('s', 'link', observation('passed'))).enqueued, true);
  assert.equal((await store.commitPullRequestObservation('s', 'link', observation('passed', 'def'))).enqueued, true);
  assert.equal((await store.commitPullRequestObservation('s', 'link', observation('merged'))).enqueued, true);
  assert.equal((await store.commitPullRequestObservation('s', 'link', observation('merged'))).enqueued, false);
  const messages = await store.listAll('s', 0); assert.equal(messages.length, 5);
  assert.deepEqual(messages.map(m => m.type), ['message', 'message', 'fyi', 'fyi', 'message']);
  assert.equal((await store.listUnnudgedWaking('s')).length, 3);
  for (let i = 0; i < 505; i++) await store.append(createMailMessage({ from: 'other', to: 's', type: 'message', body: `message-${i}` }));
  await store.markDelivered('s', (await store.listAll('s', 0)).map(item => item.id), 'poll');
  const restarted = new MailStore(id => join(dir, id));
  assert.equal((await restarted.commitPullRequestObservation('s', 'link', observation('merged'))).enqueued, false);
  assert.equal((await restarted.listAll('s', 0)).length, 500);
  assert.equal((await restarted.commitPullRequestObservation('s', 'new-link', observation('merged'))).enqueued, true);
});
test('a retry after its original was compacted is still a duplicate, for as long as a sender may retry', async t => {
  const { dir } = await fixture(t);
  let now = Date.now();
  const io = { stat: (path: string) => stat(path, { bigint: true }), readFile: (path: string) => readFile(path, 'utf8'), now: () => now };
  const store = new MailStore(id => join(dir, id), io);
  const send = (body: string, idempotencyKey?: string) => store.append(createMailMessage({ from: 'peer', to: 's', type: 'fyi', body, idempotencyKey }));
  const compact = async () => {
    for (let i = 0; i < 501; i++) await send(`filler ${i}`);
    await store.markDelivered('s', (await store.listAll('s', 0)).map(item => item.id), 'poll');
  };
  assert.equal(await send('original', 'key'), true);
  assert.equal(await send('original', 'key'), false);
  await compact();
  assert.equal((await store.listAll('s', 0)).some(item => item.body === 'original'), false);
  assert.equal(await send('original', 'key'), false);
  now += 7 * 24 * 60 * 60_000;
  await compact();
  assert.equal(await send('original', 'key'), false);
  now += 8 * 24 * 60 * 60_000;
  await compact();
  assert.doesNotMatch(await readFile(join(dir, 's', 'inbox.jsonl'), 'utf8'), /mail-receipt/);
});
test('preserves legacy and concurrent ordinary mail and rejects malformed checkpoint without creating directories', async t => {
  const { dir, store } = await fixture(t);
  await writeFile(join(dir, 's', 'inbox.jsonl'), '{broken ordinary line\n');
  await Promise.all([store.append(createMailMessage({ from: 'a', to: 's', type: 'message', body: 'ordinary' })), store.commitPullRequestObservation('s', 'link', observation('passed'))]);
  assert.equal((await store.listAll('s', 0)).length, 2);
  await assert.rejects(store.commitPullRequestObservation('missing', 'link', observation('failed')));
  await assert.rejects(readFile(join(dir, 'missing', 'inbox.jsonl')));
  await writeFile(join(dir, 's', 'inbox.jsonl'), '{"_ftown":"pr-event-checkpoint","version":2}\n');
  await assert.rejects(store.commitPullRequestObservation('s', 'link', observation('failed')), /Invalid PR event checkpoint/);
  await assert.rejects(store.listAll('s', 0), /Invalid PR event checkpoint/);
});

test('retries before-rename and ambiguous after-rename failures without losing or duplicating a transition', async t => {
  const { store } = await fixture(t);
  const internal = store as unknown as { replaceInbox(id: string, inbox: unknown): Promise<void> };
  const replace = internal.replaceInbox.bind(store);
  internal.replaceInbox = async () => { throw new Error('before rename'); };
  await assert.rejects(store.commitPullRequestObservation('s', 'link', observation('failed')), /before rename/);
  assert.equal((await store.listAll('s', 0)).length, 0);
  let fail = true;
  internal.replaceInbox = async (id, inbox) => { await replace(id, inbox); if (fail) { fail = false; throw new Error('after rename'); } };
  await assert.rejects(store.commitPullRequestObservation('s', 'link', observation('failed')), /after rename/);
  assert.equal((await store.listAll('s', 0)).length, 1);
  assert.equal((await store.commitPullRequestObservation('s', 'link', observation('failed'))).enqueued, false);
  assert.equal((await store.listAll('s', 0)).length, 1);
});

test('markNudged, listUnnudgedWaking, and unreadCount persist across restarts and ignore fyi for waking', async t => {
  const { dir, store } = await fixture(t);
  assert.equal(await store.unreadCount('s'), 0);
  assert.deepEqual(await store.listUnnudgedWaking('s'), []);

  const mTask = createMailMessage({ from: 'a', to: 's', type: 'task', body: 'do work' });
  const mFyi = createMailMessage({ from: 'a', to: 's', type: 'fyi', body: 'just fyi' });
  const mMsg = createMailMessage({ from: 'b', to: 's', type: 'message', body: 'hello' });
  await store.append(mTask);
  await store.append(mFyi);
  await store.append(mMsg);

  assert.equal(await store.unreadCount('s'), 3);
  assert.deepEqual((await store.listUnnudgedWaking('s')).map(m => m.id), [mTask.id, mMsg.id]);

  // Empty markNudged is a no-op
  assert.deepEqual(await store.markNudged('s', []), []);

  const stamped = await store.markNudged('s', [mTask.id], '2026-01-01T00:00:00.000Z#tok1');
  assert.equal(stamped.length, 1);
  assert.equal(stamped[0].nudgedAt, '2026-01-01T00:00:00.000Z#tok1');

  // Re-stamping already stamped id is a no-op and does not overwrite token
  assert.deepEqual(await store.markNudged('s', [mTask.id], '2026-01-01T00:00:00.000Z#tok2'), []);

  // unreadCount still includes nudged (undelivered) and fyi messages
  assert.equal(await store.unreadCount('s'), 3);
  assert.deepEqual((await store.listUnnudgedWaking('s')).map(m => m.id), [mMsg.id]);

  // Survives store restart
  const restarted = new MailStore(id => join(dir, id));
  assert.equal(await restarted.unreadCount('s'), 3);
  assert.deepEqual((await restarted.listUnnudgedWaking('s')).map(m => m.id), [mMsg.id]);
  const allAfterRestart = await restarted.listAll('s', 0);
  assert.equal(allAfterRestart.find(m => m.id === mTask.id)?.nudgedAt, stamped[0].nudgedAt);

  // unmarkNudged with mismatched token is a no-op
  assert.deepEqual(await restarted.unmarkNudged('s', [], '2026-01-01T00:00:00.000Z#tok1'), []);
  assert.deepEqual(await restarted.unmarkNudged('s', [mTask.id], '2026-01-01T00:00:00.000Z#wrong'), []);
  assert.deepEqual((await restarted.listUnnudgedWaking('s')).map(m => m.id), [mMsg.id]);

  // unmarkNudged with matching token removes nudgedAt durably
  const unstamped = await restarted.unmarkNudged('s', [mTask.id], stamped[0].nudgedAt!);
  assert.equal(unstamped.length, 1);
  assert.equal(unstamped[0].nudgedAt, undefined);
  assert.deepEqual(await restarted.unmarkNudged('s', [mTask.id], stamped[0].nudgedAt!), []);
  assert.deepEqual((await restarted.listUnnudgedWaking('s')).map(m => m.id), [mTask.id, mMsg.id]);
  await restarted.markNudged('s', [mTask.id]);

  // Delivering messages decrements unreadCount and removes from listUnnudgedWaking
  await restarted.markDelivered('s', [mTask.id, mFyi.id], 'drain');
  assert.equal(await restarted.unreadCount('s'), 1);
  await restarted.markDelivered('s', [mMsg.id], 'drain');
  assert.equal(await restarted.unreadCount('s'), 0);
  assert.deepEqual(await restarted.listUnnudgedWaking('s'), []);
});

test('commitPullRequestObservation uses fyi for passed and message for failed and merged', async t => {
  const { store } = await fixture(t);
  await store.commitPullRequestObservation('s', 'link', observation('passed', 'h1'));
  await store.commitPullRequestObservation('s', 'link', observation('failed', 'h2'));
  await store.commitPullRequestObservation('s', 'link', observation('merged'));

  const all = await store.listAll('s', 0);
  assert.equal(all.length, 3);
  assert.equal(all[0].type, 'fyi');
  assert.equal(all[1].type, 'message');
  assert.equal(all[2].type, 'message');

  // Only failed and merged are waking
  const waking = await store.listUnnudgedWaking('s');
  assert.deepEqual(waking.map(m => m.id), [all[1].id, all[2].id]);
});
test('a cancelled check is told in words of its own, and a failure after it is news', async t => {
  const ways: PullRequestObservation['state'][][] = [['cancelled', 'cancelled', 'failed', 'failed'], ['cancelled', 'passed'], ['failed', 'cancelled'], ['cancelled', 'in_progress', 'cancelled']];
  for (const [way, states] of ways.entries()) {
    const { store } = await fixture(t), said: boolean[] = [];
    for (const state of states) said.push((await store.commitPullRequestObservation('s', 'link', observation(state))).enqueued);
    assert.deepEqual(said, [[true, false, true, false], [true, true], [true, true], [true, false, true]][way], states.join(', '));
    const mail = await store.listAll('s', 0); assert.equal(new Set(mail.map(m => m.id)).size, mail.length);
    const cancelled = mail[states[0] === 'failed' ? 1 : 0];
    assert.match(cancelled.body, /^A check was cancelled and has not run again\.\n/); assert.match(cancelled.body, /If a newer layer or push took its place, nothing is to be done; otherwise run it again\./);
    assert.doesNotMatch(cancelled.body, /failed|reproduce/); assert.equal(cancelled.type, 'message');
  }
});
test('an older version can read the mailbox after a cancelled check, and the way back tells a failure once', async t => {
  const { dir, store } = await fixture(t), file = join(dir, 's', 'inbox.jsonl');
  await store.commitPullRequestObservation('s', 'link', observation('cancelled'));
  const line = () => readFile(file, 'utf8').then(text => text.split('\n').filter(Boolean).map(entry => JSON.parse(entry) as Record<string, unknown>).find(entry => entry._ftown === 'pr-event-checkpoint')!);
  // The four words that 0.30.157 accepts; any other makes it refuse the whole mailbox.
  assert.ok(['in_progress', 'failed', 'passed', 'merged'].includes(String((await line()).state))); assert.equal((await line()).version, 1);
  // The older one saw the failure and wrote its own record, without the mark.
  const { cancelled, ...older } = await line(); assert.equal(cancelled, true);
  await writeFile(file, JSON.stringify({ ...older, ordinal: 2 }) + '\n');
  const again = new MailStore(id => join(dir, id));
  assert.equal((await again.commitPullRequestObservation('s', 'link', observation('failed'))).enqueued, false);
  assert.equal((await again.commitPullRequestObservation('s', 'link', observation('cancelled'))).enqueued, true);
});
