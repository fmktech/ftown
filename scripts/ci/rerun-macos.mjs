import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { layerAbove, pullsOn } from './macos-stack.mjs';

/** The first attempt and four re-runs. */
export const MAX_ATTEMPTS = 5;

/** GitHub cancels a job after about 15 minutes in which it found no machine for it: no runner, and no step has started. */
const gotNoRunner = job => job.conclusion === 'cancelled' && !job.runner_id && job.steps.length === 0;

/**
 * Whether to repeat this run, and why. `newestRunId` is the newest run for the same pull request branch: repeating an older
 * one would cancel it. `above` is the number of a pull request that is based on this one: macOS runs only on the top of a stack.
 */
export function decide(run, jobs, newestRunId, above) {
  const skip = reason => ({ rerun: false, reason });
  if (run.head_repository?.id !== run.repository.id) return skip('The run belongs to a fork.');
  if (run.status !== 'completed') return skip('The run has already been started again.');
  // A run that a person or a newer push cancelled ends as "cancelled"; one that got no machine ends as "failure".
  // Tools count a cancelled job as failed. The repeated run finds the layer on top and shows macos as skipped; it asks for no Mac.
  if (run.conclusion === 'cancelled' && run.event === 'pull_request' && above && newestRunId === run.id && run.run_attempt < MAX_ATTEMPTS
    && jobs.some(job => job.name === 'macos' && job.conclusion === 'cancelled')) {
    return { rerun: true, reason: `#${above} is based on this pull request and ended its Mac. The repeated run shows macos as skipped.` };
  }
  if (run.conclusion !== 'failure') return skip(`The run ended as ${run.conclusion}.`);
  const unsuccessful = jobs.filter(job => job.conclusion !== 'success' && job.conclusion !== 'skipped');
  if (!unsuccessful.length || !unsuccessful.every(gotNoRunner)) return skip('A job ran and failed. That needs a fix, not a re-run.');
  if (run.event === 'pull_request' && newestRunId !== run.id) return skip('A newer push has its own run.');
  if (run.event === 'pull_request' && above) return skip(`#${above} is based on this pull request. macOS runs only on the top of a stack.`);
  if (run.run_attempt >= MAX_ATTEMPTS) return skip(`GitHub had no Mac in any of ${run.run_attempt} attempts. This was the last one.`);
  return { rerun: true, reason: 'GitHub had no Mac for the job: it was cancelled without a runner and before its first step.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repo, RUN_ID: id, GITHUB_STEP_SUMMARY: summary } = process.env;
  if (!/^\d+$/.test(id ?? '')) throw new Error('RUN_ID must be a number');
  const api = (path, ...options) => execFileSync('gh', ['api', `repos/${repo}/${path}`, ...options], { encoding: 'utf8', timeout: 30_000 });
  const read = path => JSON.parse(api(path));

  const { jobs } = read(`actions/runs/${id}/jobs?filter=latest&per_page=100`);
  const run = read(`actions/runs/${id}`);
  const { workflow_runs: runs } = read(`actions/workflows/${run.workflow_id}/runs?event=pull_request&per_page=100&branch=${encodeURIComponent(run.head_branch)}`);
  const newest = runs.filter(other => other.head_repository?.id === run.repository.id).reduce((max, other) => Math.max(max, other.id), 0);
  let above;
  try {
    above = layerAbove(read(pullsOn(run.head_branch)), run.repository.id, run.head_branch);
  } catch (error) {
    // The repeated run looks again and decides for itself.
    console.error(error);
  }
  const { rerun, reason } = decide(run, jobs, newest, above);
  if (rerun) api(`actions/runs/${id}/rerun`, '--method', 'POST');
  const outcome = rerun ? `Started attempt ${run.run_attempt + 1} of ${MAX_ATTEMPTS}` : `Not re-run after attempt ${run.run_attempt}`;
  const text = `${outcome} of [macos run ${id}](https://github.com/${repo}/actions/runs/${id}). ${reason}`;
  console.log(text);
  if (summary) appendFileSync(summary, `${text}\n`);
}
