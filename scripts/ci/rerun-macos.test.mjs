import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_ATTEMPTS, decide } from './rerun-macos.mjs';

// Shapes recorded from the API of this repository; the comments name the runs.
const repository = { id: 1186295974 };
const recordedRun = (id, conclusion, more = {}) =>
  ({ id, status: 'completed', conclusion, event: 'pull_request', run_attempt: 1, repository, head_repository: repository, ...more });
const step = (name, conclusion) => ({ name, conclusion });

// Run 43886627114: cancelled after 15 minutes, "The job was not acquired by Runner of type hosted".
const noRunnerRun = recordedRun(43886627114, 'failure');
const noRunnerJob = { name: 'unit-macos', status: 'completed', conclusion: 'cancelled', runner_id: 0, steps: [] };
// Run 51065748508, attempt 3: a test failed.
const failedJob = { name: 'unit-macos', status: 'completed', conclusion: 'failure', runner_id: 1000016867,
  steps: [step('Set up job', 'success'), step('Install tmux', 'success'), step('Bridge unit tests', 'failure'), step('UI unit tests', 'skipped')] };
// Run 47327422331: a person cancelled it while a step ran.
const cancelledJob = { name: 'docker-solo', status: 'completed', conclusion: 'cancelled', runner_id: 1000015447,
  steps: [step('Set up job', 'success'), step('Build arm64 image', 'cancelled')] };

test('re-runs a pull request and a commit on main when GitHub had no Mac', () => {
  const result = decide(noRunnerRun, [noRunnerJob], noRunnerRun.id);
  assert.equal(result.rerun, true);
  assert.match(result.reason, /GitHub had no Mac/);
  // The newest pull request run says nothing about main.
  assert.equal(decide({ ...noRunnerRun, event: 'push' }, [noRunnerJob], 0).rerun, true);
});

const refused = [
  ['a person cancelled it while a step ran', recordedRun(47327422331, 'cancelled'), [cancelledJob], /ended as cancelled/],
  ['a person or a newer push cancelled it while it waited for a Mac', recordedRun(47327422331, 'cancelled'), [noRunnerJob], /ended as cancelled/],
  ['a test failed', recordedRun(51065748508, 'failure', { run_attempt: 3 }), [failedJob], /needs a fix/],
  ['a step was cancelled but the run counts as failed', recordedRun(1, 'failure'), [cancelledJob], /needs a fix/],
  ['the job ran into its time limit', recordedRun(1, 'failure'), [{ ...failedJob, conclusion: 'timed_out' }], /needs a fix/],
  ['one job got no runner but another one failed', recordedRun(1, 'failure'), [noRunnerJob, failedJob], /needs a fix/],
  ['it lists no job', recordedRun(1, 'failure'), [], /needs a fix/],
  ['it was started again in the meantime', recordedRun(1, null, { status: 'queued' }), [noRunnerJob], /already been started/],
  ['it belongs to a fork', recordedRun(1, 'failure', { head_repository: { id: 2 } }), [noRunnerJob], /fork/],
  ['its fork was deleted', recordedRun(1, 'failure', { head_repository: null }), [noRunnerJob], /fork/],
];
for (const [when, run, jobs, reason] of refused) test(`does not re-run when ${when}`, () => {
  const result = decide(run, jobs, run.id);
  assert.equal(result.rerun, false);
  assert.match(result.reason, reason);
});

test('does not re-run an older push, which would cancel the newer run', () => {
  const result = decide(noRunnerRun, [noRunnerJob], noRunnerRun.id + 1);
  assert.equal(result.rerun, false);
  assert.match(result.reason, /newer push/);
});

test('does not re-run a layer of a stack that has another one on top, but a commit on main', () => {
  const result = decide(noRunnerRun, [noRunnerJob], noRunnerRun.id, 449);
  assert.equal(result.rerun, false);
  assert.match(result.reason, /#449 is based on this pull request/);
  assert.equal(decide({ ...noRunnerRun, event: 'push' }, [noRunnerJob], 0, 449).rerun, true);
});

test('does not re-run when macOS was left out because of the layer above', () => {
  // The deciding job ended well and the Mac job was skipped: the run counts as a success.
  const decided = { name: 'stack', conclusion: 'success', runner_id: 5, steps: [step('Decide', 'success')] };
  const skipped = { name: 'macos', conclusion: 'skipped', runner_id: 0, steps: [] };
  assert.equal(decide(recordedRun(1, 'success'), [decided, skipped], 1).rerun, false);
  // The deciding job alone does not keep a run without a Mac from its re-run.
  assert.equal(decide(noRunnerRun, [decided, noRunnerJob], noRunnerRun.id).rerun, true);
});

// Run 51992197408: its Mac was running when another pull request came on top.
const ended = { name: 'macos', conclusion: 'cancelled', runner_id: 1000019392, steps: [step('Bridge unit tests', 'cancelled')] };
const endedRun = recordedRun(51992197408, 'cancelled');
test('repeats a run that the layer above ended, so that macos is shown as skipped', () => {
  for (const job of [ended, { ...ended, runner_id: 0, steps: [] }]) {
    const result = decide(endedRun, [job], endedRun.id, 449);
    assert.equal(result.rerun, true);
    assert.match(result.reason, /#449 is based on this pull request.*skipped/);
  }
});
for (const [when, run, jobs, newest, above] of [
  ['nothing is based on it', endedRun, [ended], endedRun.id, undefined],
  ['a newer push has its own run', endedRun, [ended], endedRun.id + 1, 449],
  ['it is a commit on main', { ...endedRun, event: 'push' }, [ended], endedRun.id, 449],
  ['a person started it by hand', { ...endedRun, event: 'workflow_dispatch' }, [ended], endedRun.id, 449],
  ['it belongs to a fork', { ...endedRun, head_repository: { id: 2 } }, [ended], endedRun.id, 449],
  ['macos is already shown as skipped', endedRun, [{ ...ended, name: 'stack' }, { ...ended, conclusion: 'skipped' }], endedRun.id, 449],
  ['it was the last attempt', { ...endedRun, run_attempt: MAX_ATTEMPTS }, [ended], endedRun.id, 449],
]) test(`does not repeat a cancelled run when ${when}`, () => assert.equal(decide(run, jobs, newest, above).rerun, false));

test('stops at the attempt limit', () => {
  const at = run_attempt => decide({ ...noRunnerRun, run_attempt }, [noRunnerJob], noRunnerRun.id);
  assert.equal(at(MAX_ATTEMPTS - 1).rerun, true);
  assert.equal(at(MAX_ATTEMPTS).rerun, false);
  assert.match(at(MAX_ATTEMPTS).reason, /no Mac in any of 5 attempts/);
});

test('the script looks for a layer on top, and repeats the run when GitHub does not say', { skip: process.platform === 'win32' }, () => {
  const run = { ...noRunnerRun, workflow_id: 7, head_branch: 'fix/a' };
  const layers = 'repos/o/r/pulls?state=open&per_page=100&base=fix%2Fa';
  const answers = { [`repos/o/r/actions/runs/${run.id}`]: run, [`repos/o/r/actions/runs/${run.id}/rerun`]: {},
    [`repos/o/r/actions/runs/${run.id}/jobs?filter=latest&per_page=100`]: { jobs: [noRunnerJob] },
    'repos/o/r/actions/workflows/7/runs?event=pull_request&per_page=100&branch=fix%2Fa': { workflow_runs: [run] } };
  const layer = { number: 449, state: 'open', head: { ref: 'fix/b', repo: repository }, base: { ref: 'fix/a' } };
  for (const [more, repeated, text] of [[{ [layers]: [layer] }, false, /#449 is based on/], [{ [layers]: [] }, true, /Started attempt 2/], [{}, true, /Started attempt 2/]]) {
    const folder = mkdtempSync(join(tmpdir(), 'rerun-macos-'));
    try {
      const asked = join(folder, 'asked');
      writeFileSync(join(folder, 'gh'), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(asked)}, process.argv.slice(3).join(' ') + '\\n');
const answer = ${JSON.stringify({ ...answers, ...more })}[process.argv[3]];
if (!answer) { console.error('HTTP 502'); process.exit(1); }
console.log(JSON.stringify(answer));
`);
      chmodSync(join(folder, 'gh'), 0o755);
      const log = execFileSync(process.execPath, [fileURLToPath(new URL('rerun-macos.mjs', import.meta.url))], { encoding: 'utf8', stdio: 'pipe',
        env: { PATH: `${folder}${delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', RUN_ID: String(run.id) } });
      assert.match(log, text);
      assert.equal(readFileSync(asked, 'utf8').includes('/rerun --method POST'), repeated);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
});
