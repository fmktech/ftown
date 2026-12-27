import assert from 'node:assert/strict';
import test from 'node:test';
import { PullRequestStatusService } from './pull-request-status.js';

const url = (n: number) => `https://github.com/owner/repo/pull/${n}`;
const pr = (state = 'SUCCESS', count = 1, oid = 'head') => ({ state: 'OPEN', merged: false, headRefOid: 'head', commits: { nodes: [{ commit: { oid, statusCheckRollup: { state, contexts: { totalCount: count } } } }] } });
const reply = (items: unknown[], rate = { cost: 1, remaining: 5000, resetAt: '2030-01-01T00:00:00Z' }) => ({ stdout: JSON.stringify({ data: { ...Object.fromEntries(items.map((item, i) => [`r${i}`, { pullRequest: item }])), rateLimit: rate } }), stderr: '', exitCode: 0 });

test('maps head checks, merged and closed without treating no checks as passed', async () => {
  let calls = 0, now = 940_000;
  const items = [pr('PENDING'), pr('FAILURE'), pr('ERROR'), pr('EXPECTED'), pr(), pr('SUCCESS', 0), pr('SUCCESS', 1, 'old'), { state: 'CLOSED', merged: false }, { state: 'MERGED', merged: true }];
  const service = new PullRequestStatusService(() => now, async () => { calls++; return reply(items.filter((_, i) => calls === 1 || ![1, 2, 6, 7, 8].includes(i))); });
  const all = items.map((_, i) => url(i + 1));
  await service.get(all); now += 60_000;
  const statuses = (await service.get(all)).statuses;
  assert.deepEqual(statuses.map(s => s.state), ['in_progress', 'failed', 'failed', 'in_progress', 'passed', 'unknown', 'unknown', 'closed', 'merged']);
  assert.equal(statuses[5].reason, 'no_checks'); assert.equal(statuses[6].reason, 'unavailable');
  await service.get([url(9)]); assert.equal(calls, 2);
});

test('single flight serves each caller and deduplicates canonical URL, with minimum cadence and TTLs', async () => {
  let now = 1_000_000, calls = 0; let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const service = new PullRequestStatusService(() => now, async () => { calls++; await gate; return reply([pr('PENDING')]); });
  const first = service.get([url(1)]); const second = service.get([url(2), 'https://github.com/OWNER/REPO/pull/1']);
  release(); const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1); assert.deepEqual(a.statuses.map(s => s.url), [url(1)]); assert.deepEqual(b.statuses.map(s => s.url), [url(2), url(1)]);
  await service.get([url(2)]); assert.equal(calls, 1);
  now += 60_000; await service.get([url(2)]); assert.equal(calls, 2);
  assert.equal(new Date((await service.get([url(2)])).nextRefreshAt).getTime(), now + 60_000);
});

test('caps batches and fairly rotates inaccessible items; rejects invalid URLs and GraphQL integer overflow', async () => {
  let now = 1_000_000; const queries: string[] = [];
  const service = new PullRequestStatusService(() => now, async input => { queries.push(input); return reply(Array(20).fill(null)); });
  const urls = Array.from({ length: 25 }, (_, i) => url(i + 1));
  await service.get([...urls, 'https://evil.example/x', url(2_147_483_648)]);
  assert.equal((queries[0].match(/repository\(/g) ?? []).length, 20);
  now += 60_000; await service.get(urls);
  assert.match(queries[1], /pullRequest\(number: 21\)/); assert.doesNotMatch(queries[1], /pullRequest\(number: 1\)/);
});

test('enforces rolling 60 per hour and cooldown on failures and reported rate limits', async () => {
  let now = 1_000_000, calls = 0;
  const service = new PullRequestStatusService(() => now, async () => { calls++; return reply([pr('PENDING')]); });
  for (let i = 0; i < 60; i++) { await service.get([url(i + 1)]); now += 60_000; }
  assert.equal(calls, 60); now -= 1; await service.get([url(100)]); assert.equal(calls, 60);
  now += 1; await service.get([url(100)]); assert.equal(calls, 61);
  let failures = 0; now = 10_000_000;
  const limited = new PullRequestStatusService(() => now, async () => { failures++; return { stdout: 'HTTP/2 429\r\nRetry-After: 900\r\n\r\n{}', stderr: '', exitCode: 1 }; });
  const blocked = await limited.get([url(1)]); assert.equal(blocked.statuses[0].reason, 'rate_limited'); assert.equal(Date.parse(blocked.nextRefreshAt), now + 900_000);
  now += 899_999; await limited.get([url(2)]); assert.equal(failures, 1);
  now += 1; await limited.get([url(2)]); assert.equal(failures, 2);
});

test('retains last known result stale on authentication errors and honors low remaining', async () => {
  let now = 1_000_000, calls = 0;
  const service = new PullRequestStatusService(() => now, async () => { calls++; return calls <= 2 ? reply([pr()]) : { stdout: 'HTTP/2 401\r\n\r\n{}', stderr: 'private error', exitCode: 1 }; });
  await service.get([url(1)]); now += 60_000; await service.get([url(1)]); now += 300_000;
  const status = (await service.get([url(1)])).statuses[0];
  assert.equal(status.state, 'passed'); assert.equal(status.stale, true); assert.equal(status.reason, 'unauthenticated');
  now += 60_000; await service.get([url(2)]); assert.equal(calls, 3);
  now = 1_000_000; calls = 0; const reset = new Date(now + 600_000).toISOString();
  const low = new PullRequestStatusService(() => now, async () => { calls++; return reply([pr()], { cost: 1, remaining: 100, resetAt: reset }); });
  const snapshot = await low.get([url(1)]); assert.equal(Date.parse(snapshot.nextRefreshAt), Date.parse(reset));
  now += 300_000; await low.get([url(2)]); assert.equal(calls, 1);
});

test('open results refresh after five minutes, closed after one hour, merged never', async () => {
  let now = 1_000_000, calls = 0;
  const values = [pr(), { state: 'CLOSED', merged: false }, { state: 'MERGED', merged: true }];
  const service = new PullRequestStatusService(() => now, async () => { calls++; return reply(values); });
  await service.get([url(1), url(2), url(3)]);
  now += 60_000; await service.get([url(1)]); assert.equal(calls, 2, 'the second look at a passed result');
  now += 299_999; await service.get([url(1)]); assert.equal(calls, 2);
  now += 1; await service.get([url(1)]); assert.equal(calls, 3);
  now += 60_000; await service.get([url(2), url(3)]); assert.equal(calls, 3);
  now = 4_600_000; await service.get([url(2)]); assert.equal(calls, 4);
  now += 10_000_000; await service.get([url(3)]); assert.equal(calls, 4);
});

test('HTTP 403 exhausted rate headers honor reset without leaking response body', async () => {
  const now = 1_000_000; let calls = 0;
  const service = new PullRequestStatusService(() => now, async () => { calls++; return { stdout: 'HTTP/2 403\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1900\r\n\r\n{"message":"secret"}', stderr: '', exitCode: 1 }; });
  const result = await service.get([url(1)]);
  assert.equal(result.statuses[0].reason, 'rate_limited'); assert.equal(Date.parse(result.nextRefreshAt), 1_900_000);
  assert.doesNotMatch(JSON.stringify(result), /secret/); await service.get([url(2)]); assert.equal(calls, 1);
});

test('partial GraphQL resolver errors preserve last known alias while healthy aliases update', async () => {
  let now = 1_000_000, calls = 0;
  const service = new PullRequestStatusService(() => now, async () => {
    calls++;
    if (calls <= 2) return reply([pr(), pr()]);
    const broken = pr(); broken.commits.nodes[0].commit.statusCheckRollup = null as unknown as typeof broken.commits.nodes[0].commit.statusCheckRollup;
    return { stdout: JSON.stringify({ data: { r0: { pullRequest: broken }, r1: { pullRequest: pr('PENDING') }, rateLimit: { remaining: 5000 } },
      errors: [{ message: 'resolver failed', path: ['r0', 'pullRequest', 'commits', 'nodes', 0, 'commit', 'statusCheckRollup'] }] }), stderr: 'GraphQL error', exitCode: 1 };
  });
  await service.get([url(1), url(2)]); now += 60_000;
  const previous = await service.get([url(1), url(2)]);
  now += 300_000;
  const result = await service.get([url(1), url(2)]);
  assert.equal(result.statuses[0].state, 'passed'); assert.equal(result.statuses[0].checkedAt, previous.statuses[0].checkedAt);
  assert.equal(result.statuses[0].stale, true); assert.equal(result.statuses[0].reason, 'unavailable');
  assert.equal(result.statuses[1].state, 'in_progress'); assert.equal(result.statuses[1].stale, false);
  now += 60_000; await service.get([url(1)]); assert.equal(calls, 3);
});

test('unscoped GraphQL errors conservatively preserve all aliases; rateLimit-only errors do not', async () => {
  let now = 1_000_000, call = 0;
  const service = new PullRequestStatusService(() => now, async () => {
    call++;
    if (call <= 2) return reply([pr()]);
    return { ...reply([pr('FAILURE')]), exitCode: 1, stdout: JSON.stringify({ data: { r0: { pullRequest: pr('FAILURE') } }, errors: [call === 3 ? { message: 'unknown error' } : { message: 'cannot fetch quota', path: ['rateLimit'] }] }) };
  });
  await service.get([url(1)]); now += 60_000; await service.get([url(1)]); now += 300_000;
  let status = (await service.get([url(1)])).statuses[0]; assert.equal(status.state, 'passed'); assert.equal(status.reason, 'unavailable');
  now += 300_000; status = (await service.get([url(1)])).statuses[0]; assert.equal(status.state, 'failed'); assert.equal(status.stale, false);
});

test('internal observations expose only verified head and keep the public wire unchanged', async () => {
  let now = 1_000_000;
  const service = new PullRequestStatusService(() => now, async () => reply([pr('FAILURE'), pr('SUCCESS', 1, 'wrong')]));
  service.setBackgroundUrls([url(1), url(2)]);
  const result = await service.getObservations([url(1), url(2)]);
  assert.equal(result.observations[0].headOid, 'head'); assert.equal(result.observations[0].state, 'failed');
  assert.equal(result.observations[1].headOid, undefined); assert.equal(result.observations[1].reason, 'unavailable');
  assert.ok(result.observations[0].attempt > 0); assert.ok(result.observations[1].attempt > 0);
  const wire = await service.get([url(1)]); assert.equal('headOid' in wire.statuses[0], false); assert.equal('attempt' in wire.statuses[0], false);
  now += 60_000; assert.equal((await service.getObservations([url(2)])).observations[0].attempt, result.observations[1].attempt);
});

test('reserves foreground and pinned background slots amid churn while retaining in-flight entries', async () => {
  let now = 1_000_000; const queries: string[] = []; let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); let first = true;
  const service = new PullRequestStatusService(() => now, async input => {
    queries.push(input); if (first) { first = false; await gate; }
    const count = (input.match(/repository\(/g) ?? []).length;
    return reply(Array(count).fill(pr('PENDING')));
  });
  service.setBackgroundUrls([url(900)]);
  const pending = service.get(Array.from({ length: 25 }, (_, i) => url(i + 1)));
  const churn = service.get(Array.from({ length: 600 }, (_, i) => url(i + 1000)));
  release(); await Promise.all([pending, churn]);
  assert.match(queries[0], /pullRequest\(number: 900\)/); assert.match(queries[0], /pullRequest\(number: 1\)/);
  const pinned = (await service.getObservations([url(900)])).observations[0];
  assert.equal(pinned.state, 'in_progress'); assert.equal(pinned.headOid, 'head');
  now += 60_000; service.setBackgroundUrls([url(901)]);
  await service.get(Array.from({ length: 30 }, (_, i) => url(i + 2000)));
  assert.match(queries[1], /pullRequest\(number: 901\)/);
});

test('contradictory merged flag and state never produce a fresh merge fact', async () => {
  const service = new PullRequestStatusService(() => 1_000_000, async () => reply([
    { state: 'OPEN', merged: true }, { state: 'CLOSED', merged: true },
    { state: 'MERGED', merged: false }, { state: 'MERGED', merged: null }, { state: 'MERGED', merged: true },
  ]));
  service.setBackgroundUrls([url(1), url(2), url(3), url(4), url(5)]);
  const { observations } = await service.getObservations([url(1), url(2), url(3), url(4), url(5)]);
  for (const item of observations.slice(0, 4)) { assert.equal(item.state, 'unknown'); assert.equal(item.reason, 'unavailable'); assert.equal(item.stale, true); }
  assert.equal(observations[4].state, 'merged'); assert.equal(observations[4].stale, false);
});

test('getFresh reuses a cache younger than 15s, refetches an older one, and reports unrefreshable status as not fresh', async () => {
  let now = 1_000_000, calls = 0, next = 'SUCCESS';
  const service = new PullRequestStatusService(() => now, async () => { calls++; return reply([pr(next)]); });
  await service.getFresh(url(1)); now += 60_000;
  assert.deepEqual([(await service.getFresh(url(1)))?.status.state, (await service.getFresh(url(1)))?.fresh, calls], ['passed', true, 2]);
  // Stale 'passed' (older than 15s but inside the 5 min TTL, past the 1 min spacing) is refetched and becomes failed.
  now += 61_000; next = 'FAILURE';
  const failed = await service.getFresh(url(1));
  assert.deepEqual([failed?.status.state, failed?.fresh, calls], ['failed', true, 3]);
  // A fixed PR is not kept refused by a stale 'failed'.
  now += 61_000; next = 'SUCCESS';
  assert.equal((await service.getFresh(url(1)))?.status.state, 'in_progress');
  now += 61_000;
  assert.equal((await service.getFresh(url(1)))?.status.state, 'passed');
});

test('getFresh waits for the next look when that is near, and is refused when it is not', async () => {
  let now = 1_000_000, calls = 0;
  const waited: number[] = [];
  const service = new PullRequestStatusService(() => now, async () => { calls++; return reply([pr(calls < 3 ? 'SUCCESS' : 'FAILURE')]); }, async ms => { waited.push(ms); now += ms; });
  await service.getFresh(url(1)); now += 61_000; await service.getFresh(url(1));
  // 26 s after a look its result is too old, and the next one is 34 s away.
  now += 14_000;
  assert.deepEqual([(await service.getFresh(url(1)))?.fresh, calls], [true, 2]);
  now += 12_000;
  const result = await service.getFresh(url(1));
  assert.deepEqual([result?.status.state, result?.fresh, calls, waited], ['failed', true, 3, [34_000]], 'never the old state');
  // Another pull request, right after that look: 60 s are too long for one request.
  assert.deepEqual([(await service.getFresh(url(2)))?.fresh, calls, waited.length], [false, 3, 1]);
});

test('a refused getFresh is part of the next look, so trying again a minute later always works, however busy it is', async () => {
  for (const later of [25_000, 45_000, 60_000, 84_000, 86_000, 119_000]) {
    let now = 1_000_000;
    const asked: string[] = [], busy = Array.from({ length: 20 }, (_, index) => url(index + 10));
    const service = new PullRequestStatusService(() => now, async input => {
      asked.push(input);
      return reply(Array.from({ length: input.split('pullRequest(').length - 1 }, () => pr('PENDING')));
    }, async ms => { await others(now + ms); });
    // Others use every look as soon as it is possible.
    service.setBackgroundUrls(busy);
    const others = async (until: number) => { while (now < until) { now = Math.min(until, now + 1_000); await service.getObservations(busy); } };
    await service.getObservations(busy);
    assert.equal((await service.getFresh(url(1)))?.fresh, false);
    await others(now + later);
    assert.equal((await service.getFresh(url(1)))?.fresh, true, `${later} ms later`);
  }
});

test('an ordinary look is fresh for 15 s, and one that was made for a refused request for 25 s', async () => {
  for (const [age, wanted, fresh] of [[15, false, true], [16, false, false], [25, true, true], [26, true, false]] as const) {
    let now = 1_000_000, calls = 0;
    // No wait: only what is there already counts.
    const service = new PullRequestStatusService(() => now, async input => { calls++; return reply(Array.from({ length: input.split('pullRequest(').length - 1 }, () => pr('PENDING'))); }, async () => { throw new Error('waits'); });
    service.setBackgroundUrls([url(2), ...(wanted ? [] : [url(1)])]);
    await service.getObservations([url(2)]);
    now += 20_000;
    if (wanted) assert.equal((await service.getFresh(url(1)))?.fresh, false);
    now += 40_000;
    await service.getObservations([url(2)]);
    now += age * 1_000;
    assert.equal(await service.getFresh(url(1)).then(result => result?.fresh, () => false), fresh, `${age} s, ${wanted}`);
    assert.equal(calls, 2);
  }
});

test('a timer that ends a little early does not cost the look', async () => {
  let now = 1_000_000, early = true;
  const service = new PullRequestStatusService(() => now, async () => reply([pr('PENDING')]), async ms => { now += early ? ms - 1 : ms; early = false; });
  await service.getFresh(url(1)); now += 30_000;
  assert.equal((await service.getFresh(url(1)))?.fresh, true);
});

test('a signal ends the wait and a slow look at once, as not fresh', async () => {
  let now = 1_000_000, slow: (() => void) | undefined;
  const waiting: Array<() => void> = [];
  const service = new PullRequestStatusService(() => now, () => new Promise(resolve => { const answer = () => resolve(reply([pr()])); if (now === 1_000_000) answer(); else { slow = answer; for (const go of waiting.splice(0)) go(); } }),
    (_ms, signal) => new Promise(resolve => { signal!.addEventListener('abort', () => resolve()); for (const go of waiting.splice(0)) go(); }));
  await service.getFresh(url(1)); now += 30_000;
  const stop = new AbortController(), begun = new Promise<void>(resolve => { waiting.push(resolve); }), result = service.getFresh(url(1), stop.signal);
  await begun; stop.abort();
  assert.equal((await result)?.fresh, false);
  now += 60_000;
  const second = new AbortController(), looking = new Promise<void>(resolve => { waiting.push(resolve); }), late = service.getFresh(url(1), second.signal);
  await looking; second.abort();
  assert.equal((await late)?.fresh, false);
  slow!();
  // The result of that look is there for the next try.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.getFresh(url(1)))?.fresh, true);
  assert.equal((await service.getFresh(url(1), AbortSignal.abort()))?.fresh, false);
});

test('getFresh does not wait while GitHub refuses, and nobody asks again for a request that was given up', async () => {
  let now = 1_000_000, calls = 0;
  const waited: number[] = [], sizes: number[] = [];
  const wait = async (ms: number) => { waited.push(ms); now += ms; };
  const limited = new PullRequestStatusService(() => now, async () => { calls++; return { stdout: 'HTTP/2 429\r\nRetry-After: 900\r\n\r\n{}', stderr: '', exitCode: 1 }; }, wait);
  assert.deepEqual([(await limited.getFresh(url(1)))?.fresh, (await limited.getFresh(url(1)))?.fresh, calls, waited], [false, false, 1, []]);
  const service = new PullRequestStatusService(() => now, async input => { const size = input.split('pullRequest(').length - 1; sizes.push(size); return reply(Array.from({ length: size }, () => pr('PENDING'))); }, wait);
  service.setBackgroundUrls([url(2)]);
  await service.getObservations([url(2)]);
  now += 10_000;
  assert.equal((await service.getFresh(url(1)))?.fresh, false);
  // It is part of one look only.
  for (let look = 0; look < 2; look++) { now += look ? 60_000 : 50_000; await service.getObservations([url(2)]); }
  assert.deepEqual(sizes, [1, 2, 1]);
  // Nobody looked for a while: it is not asked for any more.
  now += 10_000;
  assert.equal((await service.getFresh(url(1)))?.fresh, false);
  now += 121_000;
  await service.getObservations([url(2)]);
  assert.deepEqual(sizes, [1, 2, 1, 1]);
});

test('getFresh is not fresh when the refresh is rate limited', async () => {
  let now = 1_000_000;
  const limited = new PullRequestStatusService(() => now, async () => ({ stdout: 'HTTP/2 429\r\nRetry-After: 900\r\n\r\n{}', stderr: '', exitCode: 1 }));
  assert.equal((await limited.getFresh(url(1)))?.fresh, false);
});

type Node = { name: string; suite?: number; conclusion?: string | null };
const checks = (state: string, nodes: Node[], oid = 'head') => ({ state: 'OPEN', merged: false, headRefOid: oid, commits: { nodes: [{ commit: { oid, statusCheckRollup: { state, contexts: {
  totalCount: nodes.length, nodes: nodes.map(({ name, suite = 1, conclusion = 'SUCCESS' }) => ({ __typename: 'CheckRun', name, conclusion, checkSuite: { databaseId: suite } })) } } } }] } });
const unit = { name: 'unit' }, macos = { name: 'macos', suite: 2 };
/** Looks at one PR a minute apart and returns what each look said; `?` marks a result that is not settled yet. */
async function looks(...answers: ReturnType<typeof checks>[]): Promise<string[]> {
  let now = 1_000_000, look = 0;
  const service = new PullRequestStatusService(() => now, async () => reply([answers[look]]));
  service.setBackgroundUrls([url(1)]);
  const said: string[] = [];
  for (; look < answers.length; look++) {
    const { observations: [item] } = await service.getObservations([url(1)]);
    assert.equal((await service.get([url(1)])).statuses[0].state, item.state, 'the dashboard, the board and the mail see the same state');
    said.push(item.state + (item.unsettled ? '?' : ''));
    // Settled results are looked at again after five minutes.
    now += 300_000;
  }
  return said;
}

test('passed counts only after a second look, and not while a check that was there before is missing', async () => {
  const green = checks('SUCCESS', [unit, macos]), gap = checks('SUCCESS', [unit]);
  const waiting = checks('PENDING', [unit, { ...macos, conclusion: null }]);
  assert.deepEqual(await looks(green, green, green), ['in_progress?', 'passed', 'passed']);
  // GitHub repeats macos: its check is gone for a moment, and all others are green.
  assert.deepEqual(await looks(waiting, gap, waiting, green, green), ['in_progress', 'in_progress?', 'in_progress', 'in_progress?', 'passed']);
  // The first look of all falls into that moment.
  assert.deepEqual(await looks(gap, waiting, green, green), ['in_progress?', 'in_progress', 'in_progress?', 'passed']);
  // Someone repeats a check of a green pull request.
  assert.deepEqual(await looks(green, green, gap, waiting), ['in_progress?', 'passed', 'in_progress?', 'in_progress']);
  // Two checks may share a name; the missing one is still noticed.
  const twins = [{ name: 'scan', suite: 1 }, { name: 'scan', suite: 2 }];
  assert.deepEqual(await looks(checks('PENDING', twins), checks('SUCCESS', twins.slice(1))), ['in_progress', 'in_progress?']);
});

test('a cancelled check that GitHub may repeat is no failure until the second look, and a real failure is one at once', async () => {
  const cancelled = { ...macos, conclusion: 'CANCELLED' }, failed = { ...macos, conclusion: 'FAILURE' };
  const noMac = checks('FAILURE', [unit, cancelled]), gap = checks('SUCCESS', [unit]), green = checks('SUCCESS', [unit, macos]);
  const waiting = checks('PENDING', [unit, { ...macos, conclusion: null }]), broken = checks('FAILURE', [unit, failed]);
  assert.deepEqual(await looks(waiting, noMac, gap, waiting, green, green), ['in_progress', 'in_progress?', 'in_progress?', 'in_progress', 'in_progress?', 'passed']);
  assert.deepEqual(await looks(noMac, noMac, noMac), ['in_progress?', 'failed', 'failed'], 'nobody repeats it');
  assert.deepEqual(await looks(noMac, waiting, noMac, noMac), ['in_progress?', 'in_progress', 'in_progress?', 'failed'], 'every attempt gets its second look');
  assert.deepEqual(await looks(broken), ['failed']);
  assert.deepEqual(await looks(checks('FAILURE', [{ ...unit, conclusion: 'TIMED_OUT' }, cancelled])), ['failed'], 'one real failure is enough');
  // The second look finds the check at work again, and then it fails for real.
  for (const first of [noMac, gap, green]) assert.deepEqual(await looks(first, waiting, broken), ['in_progress?', 'in_progress', 'failed']);
});

test('a status of another service that failed is a failure at once, and so is one among more checks than one page names', async () => {
  const nodes = [{ name: 'macos', conclusion: 'CANCELLED', checkSuite: { databaseId: 1 } }];
  for (const contexts of [{ totalCount: 2, nodes: [...nodes, { context: 'Vercel', state: 'ERROR' }] }, { totalCount: 101, nodes }]) {
    const answer = pr('FAILURE'); Object.assign(answer.commits.nodes[0].commit.statusCheckRollup.contexts, contexts);
    const service = new PullRequestStatusService(() => 1_000_000, async () => reply([answer]));
    assert.equal((await service.get([url(1)])).statuses[0].state, 'failed');
  }
});

test('a push during the wait starts over without a result of the old commit', async () => {
  const green = checks('SUCCESS', [unit, macos]), noMac = checks('FAILURE', [unit, { ...macos, conclusion: 'CANCELLED' }]);
  for (const [old, settledAs] of [[green, 'passed'], [noMac, 'failed']] as const) {
    const pushed = checks(old === green ? 'SUCCESS' : 'FAILURE', old.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.map(({ name, conclusion, checkSuite }) => ({ name, conclusion, suite: checkSuite.databaseId + 10 })), 'next');
    assert.deepEqual(await looks(old, pushed, pushed), ['in_progress?', 'in_progress?', settledAs]);
    // Fewer checks on the new commit are not missing ones.
    assert.deepEqual(await looks(old, checks('PENDING', [{ ...unit, conclusion: null }], 'next'), checks('FAILURE', [{ ...unit, conclusion: 'FAILURE' }], 'next')), ['in_progress?', 'in_progress', 'failed']);
  }
});

test('a check is missing by its name, by its suite, or by the number of checks', async () => {
  const held = ['in_progress', 'in_progress?', 'in_progress?'];
  // As many checks as before, but another one is new.
  const other = checks('SUCCESS', [unit, { name: 'docs', suite: 3 }]);
  assert.deepEqual(await looks(checks('PENDING', [unit, macos]), other, other), held);
  // Two checks share a name. One is gone, and a third with that name is new.
  const twin = checks('SUCCESS', [unit, { name: 'unit', suite: 3 }]);
  assert.deepEqual(await looks(checks('PENDING', [unit, { name: 'unit', suite: 2 }]), twin, twin), held);
  // One answer names 100 checks. Beyond that only the number tells.
  const many = (state: string, totalCount: number) => {
    const answer = checks(state, Array.from({ length: 100 }, (_, i) => ({ name: `check ${i}` })));
    answer.commits.nodes[0].commit.statusCheckRollup.contexts.totalCount = totalCount;
    return answer;
  };
  assert.deepEqual(await looks(many('PENDING', 130), many('SUCCESS', 129), many('SUCCESS', 129)), held);
  assert.deepEqual(await looks(many('PENDING', 130), many('SUCCESS', 130), many('SUCCESS', 130)), ['in_progress', 'in_progress?', 'passed']);
});

test('another head commit starts over, and a check that stays away does not hold a pull request forever', async () => {
  const green = checks('SUCCESS', [unit, macos]), fewer = checks('SUCCESS', [unit]);
  assert.deepEqual(await looks(green, green, checks('SUCCESS', [unit], 'next'), checks('SUCCESS', [unit], 'next')), ['in_progress?', 'passed', 'in_progress?', 'passed']);
  assert.deepEqual(await looks(green, green, fewer, fewer, fewer, fewer), ['in_progress?', 'passed', 'in_progress?', 'in_progress?', 'in_progress?', 'passed']);
});

test('the second look comes at least a minute after the first', async () => {
  let now = 1_000_000, calls = 0;
  const service = new PullRequestStatusService(() => now, async () => { calls++; return reply([pr()]); });
  const state = async () => (await service.getFresh(url(1)))!;
  assert.deepEqual([(await state()).status.state, calls], ['in_progress', 1]);
  now += 60_000; assert.deepEqual([(await state()).status.state, (await state()).fresh, calls], ['passed', true, 2]);
});
