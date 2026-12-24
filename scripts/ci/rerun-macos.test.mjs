import assert from 'node:assert/strict';
import { test } from 'node:test';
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

test('stops at the attempt limit', () => {
  const at = run_attempt => decide({ ...noRunnerRun, run_attempt }, [noRunnerJob], noRunnerRun.id);
  assert.equal(at(MAX_ATTEMPTS - 1).rerun, true);
  assert.equal(at(MAX_ATTEMPTS).rerun, false);
  assert.match(at(MAX_ATTEMPTS).reason, /no Mac in any of 5 attempts/);
});
