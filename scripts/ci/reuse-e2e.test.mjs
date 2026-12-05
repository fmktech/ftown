import assert from 'node:assert/strict';
import test from 'node:test';
import { reusableRun } from './reuse-e2e.mjs';

const repo = 'org/tool';
const merge = 'b'.repeat(40);
const head = 'c'.repeat(40);
const push = 'd'.repeat(40);
const tree = 'a'.repeat(40);

function fixture() {
  const pr = { merged_at: '2026-01-01', merge_commit_sha: push, head: { sha: head, ref: 'topic', repo: { full_name: repo } },
    base: { ref: 'main', repo: { full_name: repo } } };
  const run = { id: 17, conclusion: 'success', head_repository: { full_name: repo }, head_branch: 'topic' };
  const jobs = [1, 2, 3].map(n => ({ name: `direct-transport-e2e (${n}/3)`, conclusion: 'success',
    steps: [{ name: `Run E2E at ${merge}`, conclusion: 'success' }] }));
  const commit = { tree: { sha: tree }, parents: [{ sha: 'previous' }, { sha: head }] };
  const pulls = [pr];
  const endpoints = new Map([
    [`commits/${push}/pulls`, pulls],
    [`actions/workflows/e2e.yml/runs?event=pull_request&head_sha=${head}`, { workflow_runs: [run] }],
    ['actions/runs/17/jobs?filter=latest', { jobs }],
    [`git/commits/${merge}`, commit],
  ]);
  const lookup = () => reusableRun(path => { assert.ok(endpoints.has(path), path); return endpoints.get(path); }, repo, 'main', push, tree);
  return { pr, pulls, run, jobs, commit, lookup };
}

test('reuses a green three-shard run when merge and push commits have identical trees', async () => {
  assert.equal(await fixture().lookup(), 17);
});
for (const [name, change] of [
  ['direct push', f => f.pulls.splice(0)],
  ['different final commit', f => { f.pr.merge_commit_sha = head; }],
  ['fork', f => { f.pr.head.repo.full_name = 'fork/tool'; }],
  ['failed latest run', f => { f.run.conclusion = 'failure'; }],
  ['in-progress run', f => { f.run.conclusion = null; }],
  ['missing shard', f => f.jobs.pop()],
  ['skipped shard', f => { f.jobs[1].conclusion = 'skipped'; }],
  ['skipped tests', f => { f.jobs[1].steps[0].conclusion = 'skipped'; }],
  ['older workflow without checkout evidence', f => { f.jobs[0].steps[0].name = 'Run tests'; }],
  ['shards on different commits', f => { f.jobs[0].steps[0].name = 'Run E2E at ' + head; }],
  ['unrelated PR parent', f => { f.commit.parents[1].sha = push; }],
  ['different integrated tree', f => { f.commit.tree.sha = 'e'.repeat(40); }],
]) test('runs E2E for ' + name, async () => {
  const f = fixture();
  change(f);
  assert.equal(await f.lookup(), undefined);
});
