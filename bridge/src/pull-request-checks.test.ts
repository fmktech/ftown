import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checksState } from './pull-request-checks.js';
import { PullRequestStatusService, toPage } from './pull-request-status.js';

const url = 'https://github.com/owner/repo/pull/1';
/** What GitHub said about three pull requests of this repository on 2026-12-30, cut to the fields that are asked for. */
const real = JSON.parse(readFileSync(new URL('./fixtures/pull-request-checks-0.30.157.json', import.meta.url), 'utf8')) as Record<string, { oid: string; statusCheckRollup: { state: string; contexts: { totalCount: number; nodes: unknown[] } } }>;

type Check = { name?: string; word: string | null; run?: number | null; at?: number | null; event?: string; workflow?: number; status?: string };
let suite = 0;
/** `word`: the result, or null while it runs. `at`: the second in which it started; null: it waits and has no start yet. */
const check = ({ name = 'check', word, run = 1, at = run ?? 0, event = 'pull_request', workflow = 7, status = word === null ? 'IN_PROGRESS' : 'COMPLETED' }: Check) => ({ name, status, conclusion: word, startedAt: at === null ? null : new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString(),
  checkSuite: { databaseId: ++suite, workflowRun: run === null ? null : { event, runNumber: run, workflow: { databaseId: workflow } } } });
const says = (...checks: Check[]) => { const nodes = checks.map(check); assert.equal(checksState([...nodes].reverse(), nodes.length), checksState(nodes, nodes.length), 'the order in the answer does not matter'); return checksState(nodes, nodes.length); };

test('a cancelled check that a newer one replaced does not count, whatever the newer one says', () => {
  const old: Check = { word: 'CANCELLED', run: 1 };
  assert.equal(says(old, { word: 'SUCCESS', run: 2 }), 'passed');
  assert.equal(says(old, { word: 'SKIPPED', run: 2 }), 'passed');
  assert.equal(says(old, { word: null, run: 2 }), 'in_progress');
  assert.equal(says(old, { word: null, run: 2, at: null, status: 'QUEUED' }), 'in_progress');
  assert.equal(says(old, { word: 'FAILURE', run: 2 }), 'failed');
  assert.equal(says(old, { word: 'CANCELLED', run: 2 }), 'cancelled');
  assert.equal(says(old, { word: 'CANCELLED', run: 2 }, { word: 'SUCCESS', run: 3 }), 'passed');
  // Two cancelled ones do not do away with each other, also when the number and the start disagree about which is newer.
  assert.equal(says({ ...old, at: 9 }, { word: 'CANCELLED', run: 2, at: 5 }), 'cancelled');
  // A job that is cancelled while it waits bears the time of its cancelling, later than the start of the one that replaced it.
  assert.equal(says({ ...old, at: 9 }, { word: 'SUCCESS', run: 2, at: 5 }), 'passed');
  // Someone repeats the older run: it keeps its lower number.
  assert.equal(says({ word: 'SUCCESS', run: 1, at: 60 }, { word: 'CANCELLED', run: 2, at: 5 }), 'passed');
});

test('a cancelled check that nothing replaced is neither green nor failed', () => {
  assert.equal(says({ word: 'CANCELLED' }), 'cancelled');
  assert.equal(says({ word: 'SUCCESS', run: 1 }, { word: 'CANCELLED', run: 2 }), 'cancelled', 'an older green one does not take its place');
  assert.equal(says({ word: 'CANCELLED' }, { name: 'unit', word: 'SUCCESS', run: 2 }), 'cancelled', 'another name');
  assert.equal(says({ word: 'CANCELLED' }, { word: 'SUCCESS', run: 2, event: 'push' }), 'cancelled', 'another event');
  assert.equal(says({ word: 'CANCELLED' }, { word: 'SUCCESS', run: 2, workflow: 8 }), 'cancelled', 'another workflow');
  assert.equal(says({ word: 'CANCELLED' }, { word: 'SUCCESS', run: 1, at: 9 }), 'cancelled', 'a check of the same name in the same run');
  assert.equal(says({ word: 'CANCELLED', run: null, at: 1 }, { word: 'SUCCESS', run: null, at: 9 }), 'cancelled', 'checks of another app have no run');
  assert.equal(says({ word: 'CANCELLED' }, { name: 'unit', word: null }), 'in_progress');
  assert.equal(says({ word: 'CANCELLED' }, { name: 'unit', word: 'FAILURE' }), 'failed');
});

test('a failed check is replaced only by a newer one that has really run', () => {
  const old: Check = { word: 'FAILURE', run: 1 };
  assert.equal(says(old, { word: 'SUCCESS', run: 2 }), 'passed');
  assert.equal(says(old, { word: null, run: 2 }), 'in_progress');
  assert.equal(says(old, { word: 'TIMED_OUT', run: 2 }), 'failed');
  for (const word of ['SKIPPED', 'NEUTRAL', 'CANCELLED']) assert.equal(says(old, { word, run: 2 }), 'failed', word);
  assert.equal(says(old, { word: null, run: 2, at: null, status: 'QUEUED' }), 'failed', 'it waits and has no start yet');
  assert.equal(says(old, { word: 'SUCCESS', run: 2, at: 0 }), 'failed', 'a higher number, but it started before');
  assert.equal(says({ word: 'SUCCESS', run: 1 }, { word: 'FAILURE', run: 2 }), 'failed');
  assert.equal(says({ word: 'FAILURE', run: 1 }, { word: 'SUCCESS', run: 1, at: 9 }), 'failed', 'a matrix may use a name twice in one run');
});

test('passed only for words that are known to be good, and no answer of its own when something is not understood', () => {
  assert.equal(says({ word: 'SUCCESS' }, { name: 'a', word: 'NEUTRAL' }, { name: 'b', word: 'SKIPPED' }), 'passed');
  for (const word of ['TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'SOMETHING_NEW']) assert.equal(says({ word: 'SUCCESS' }, { name: 'a', word }), 'failed', word);
  assert.equal(says({ word: null, status: 'COMPLETED' }), undefined, 'done, without a result');
  const one = check({ word: 'SUCCESS' });
  for (const [nodes, total] of [[[one], 2], [[one, null], 2], [[], 0], [undefined, 1], [[{}], 1]] as const) assert.equal(checksState(nodes, total), undefined);
  assert.equal(checksState([one, { context: 'Vercel', state: 'PENDING' }], 2), 'in_progress');
  assert.equal(checksState([one, { context: 'Vercel', state: 'ERROR' }], 2), 'failed');
  assert.equal(checksState([one, { context: 'Vercel', state: 'SUCCESS' }], 2), 'passed');
});

type Answer = { state: string; oid?: string; commit?: string; checks?: ReturnType<typeof check>[]; rollup?: unknown; errors?: unknown[] };
/** One look a minute; `?` marks a result that is not settled yet. */
async function looks(...answers: Answer[]): Promise<string[]> {
  let now = 1_000_000, at = 0;
  const service = new PullRequestStatusService(() => now, async () => {
    const { state, oid = 'head', commit = oid, checks = [], rollup, errors } = answers[at];
    const pullRequest = { state: 'OPEN', merged: false, headRefOid: oid, commits: { nodes: [{ commit: { oid: commit, statusCheckRollup: rollup ?? { state, contexts: { totalCount: checks.length, nodes: checks } } } }] } };
    return { stdout: JSON.stringify({ data: { r0: { pullRequest }, rateLimit: { cost: 1, remaining: 5000, resetAt: '2030-01-01T00:00:00Z' } }, ...(errors ? { errors } : {}) }), stderr: '', exitCode: errors ? 1 : 0 };
  });
  service.setBackgroundUrls([url]);
  const said: string[] = [];
  for (; at < answers.length; at++, now += 60_000) {
    const { observations: [item] } = await service.getObservations([url]);
    said.push(item.state + (item.unsettled ? '?' : '') + (item.reason ? `(${item.reason})` : ''));
  }
  return said;
}
const answer = (n: string): Answer => ({ state: real[n].statusCheckRollup.state, oid: real[n].oid, rollup: real[n].statusCheckRollup });

test('the real answers: two pull requests with a replaced check are green, one with a failed test is not', async () => {
  for (const n of ['619', '621', '623']) assert.equal(real[n].statusCheckRollup.state, 'FAILURE');
  assert.deepEqual(await looks(answer('619'), answer('619')), ['in_progress?', 'passed']);
  assert.deepEqual(await looks(answer('621'), answer('621')), ['in_progress?', 'passed']);
  assert.deepEqual(await looks(answer('623')), ['failed']);
  // Without the one test that had failed, only the Mac that nobody had started again is left.
  const nodes = real['623'].statusCheckRollup.contexts.nodes.filter(node => (node as { conclusion?: string }).conclusion !== 'FAILURE');
  const stack = { ...answer('623'), rollup: { state: 'FAILURE', contexts: { totalCount: nodes.length, nodes } } };
  assert.deepEqual(await looks(stack, stack), ['in_progress?', 'cancelled']);
});

test('GitHub\'s word stands when it does not tell the runs', async () => {
  const checks = [check({ word: 'CANCELLED', run: null }), check({ word: 'SUCCESS', run: null })], path = ['r0', 'pullRequest', 'commits', 'nodes', 0, 'commit', 'statusCheckRollup', 'contexts', 'nodes', 0, 'checkSuite', 'workflowRun'];
  const refused = { state: 'FAILURE', checks, errors: [{ type: 'FORBIDDEN', path, message: 'Resource not accessible by personal access token' }] };
  assert.deepEqual(await looks(refused, refused), ['in_progress?', 'failed'], 'as before, and not lost');
  const green = { ...refused, state: 'SUCCESS', checks: [check({ word: 'SUCCESS', run: null })] };
  assert.deepEqual(await looks(green, green), ['in_progress?', 'passed']);
  assert.deepEqual(await looks({ ...green, errors: [{ path: ['r0', 'pullRequest', 'commits'], message: 'no' }] }), ['unknown(unavailable)'], 'any other error is one');
});

test('after a push the old result is gone at the next look, a minute later, whatever it was', async () => {
  const runs: Record<string, Answer> = { failed: { state: 'FAILURE', checks: [check({ word: 'FAILURE' })] }, passed: { state: 'SUCCESS', checks: [check({ word: 'SUCCESS' })] }, cancelled: { state: 'FAILURE', checks: [check({ word: 'CANCELLED' })] } };
  for (const [state, old] of Object.entries(runs)) {
    const next = { state: 'PENDING', oid: 'next', checks: [check({ word: null })] };
    assert.deepEqual((await looks(old, old, next)).slice(1), [state, 'in_progress']);
    // GitHub names the new head and still gives the commit of the old one.
    const late = { ...old, oid: 'next', commit: 'head' };
    assert.deepEqual((await looks(old, old, late, late, next)).slice(1), [state, 'in_progress?', 'in_progress?', 'in_progress']);
  }
});

test('a head without its commit is no running check for ever', async () => {
  const old = { state: 'SUCCESS', checks: [check({ word: 'SUCCESS' })] }, late = { ...old, oid: 'next', commit: 'head' };
  const said = await looks(old, old, ...Array<Answer>(14).fill(late));
  assert.deepEqual(said.slice(2, 12), Array(10).fill('in_progress?'));
  assert.deepEqual([...new Set(said.slice(12))], ['unknown(unavailable)']);
});

test('a settled result is looked at again after a minute and out of date after five', async () => {
  for (const [word, state] of [['SUCCESS', 'passed'], ['FAILURE', 'failed'], ['CANCELLED', 'cancelled']]) {
    let now = 1_000_000, calls = 0;
    const nodes = [check({ word })];
    const service = new PullRequestStatusService(() => now, async () => {
      calls++;
      return { stdout: JSON.stringify({ data: { r0: { pullRequest: { state: 'OPEN', merged: false, headRefOid: 'head', commits: { nodes: [{ commit: { oid: 'head', statusCheckRollup: { state: word === 'SUCCESS' ? word : 'FAILURE', contexts: { totalCount: 1, nodes } } } }] } } }, rateLimit: { remaining: 5000 } } }), stderr: '', exitCode: 0 };
    });
    await service.get([url]); now += 60_000;
    assert.equal((await service.get([url])).statuses[0].state, state); assert.equal(calls, 2);
    now += 59_999; await service.get([url]); assert.equal(calls, 2);
    now += 1; await service.get([url]); assert.equal(calls, 3);
    // Others are looked at meanwhile, so this one waits: its result is still good.
    for (let i = 0; i < 4; i++) { now += 59_000; service.setBackgroundUrls([]); assert.equal((await service.getObservations([url])).observations[0].stale, false); }
    now += 64_000; assert.equal((await service.getObservations([url])).observations[0].stale, true); assert.equal(calls, 3);
  }
});

test('an older page gets a state it knows, a newer one the word beside it', () => {
  const status = { url, checkedAt: '2026-01-01T00:00:00.000Z', stale: false };
  assert.deepEqual(toPage({ ...status, state: 'cancelled' }), { ...status, state: 'unknown', checks: 'cancelled' });
  assert.deepEqual(toPage({ ...status, state: 'failed' }), { ...status, state: 'failed' });
});

test('who waits for a fresh look gets "in progress" while GitHub is behind, and one look answers it', async () => {
  let now = 1_000_000, calls = 0, behind = false;
  const nodes = [check({ word: 'SUCCESS' })];
  const service = new PullRequestStatusService(() => now, async () => { calls++; return { stdout: JSON.stringify({ data: { r0: { pullRequest: { state: 'OPEN', merged: false, headRefOid: behind ? 'next' : 'head', commits: { nodes: [{ commit: { oid: 'head', statusCheckRollup: { state: 'SUCCESS', contexts: { totalCount: 1, nodes } } } }] } } }, rateLimit: { remaining: 5000 } } }), stderr: '', exitCode: 0 }; },
    async ms => { now += ms; });
  await service.get([url]); now += 60_000; assert.equal((await service.get([url])).statuses[0].state, 'passed');
  // The last look is half a minute old, so this one waits for the next.
  now += 30_000; behind = true;
  const asked = (await service.getFresh(url))!;
  assert.deepEqual([asked.status.state, asked.fresh, calls], ['in_progress', true, 3]);
  // Nothing is owed any more: asking for another pull request without a look starts none for this one.
  now += 60_000; await service.getObservations(['https://github.com/owner/repo/pull/2']);
  assert.equal(calls, 3);
});
