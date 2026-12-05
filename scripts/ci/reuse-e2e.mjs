import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// PR runs expose the branch head in the API, but Actions checks out the
// synthetic merge commit. Each shard records that checkout SHA on its test step.
const testedStep = /^Run E2E at ([0-9a-f]{40})$/;
const shards = ['1/3', '2/3', '3/3'];

export async function reusableRun(api, repo, branch, pushedSha, pushedTree) {
  const pulls = await api(`commits/${pushedSha}/pulls`);
  const pr = pulls.find(p => p.merged_at && p.merge_commit_sha === pushedSha && p.base.ref === branch &&
    p.base.repo.full_name === repo && p.head.repo?.full_name === repo);
  if (!pr) return;

  const { workflow_runs } = await api(`actions/workflows/e2e.yml/runs?event=pull_request&head_sha=${pr.head.sha}`);
  const run = workflow_runs.find(r => r.head_repository?.full_name === repo && r.head_branch === pr.head.ref);
  if (run?.conclusion !== 'success') return;

  const { jobs } = await api(`actions/runs/${run.id}/jobs?filter=latest`);
  const tested = new Set();
  for (const shard of shards) {
    const job = jobs.find(j => j.name === `direct-transport-e2e (${shard})`);
    const step = job?.steps?.find(s => s.conclusion === 'success' && testedStep.test(s.name));
    if (job?.conclusion !== 'success' || !step) return;
    tested.add(step.name.match(testedStep)[1]);
  }
  if (tested.size !== 1) return;
  const [sha] = tested;
  const commit = await api(`git/commits/${sha}`);
  if (commit.parents[1]?.sha === pr.head.sha && commit.tree.sha === pushedTree) return run.id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: branch, GITHUB_SHA: sha } = process.env;
  try {
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    const api = path => JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8', timeout: 20_000 }));
    const id = await reusableRun(api, repo, branch, sha, tree);
    if (id) {
      const url = `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${id}`;
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Reused all three E2E shards from [PR run ${id}](${url}) for Git tree \`${tree}\`.\n`);
      appendFileSync(process.env.GITHUB_OUTPUT, 'reuse=true\n');
    } else console.log('No matching successful PR run. Running E2E.');
  } catch (error) {
    console.warn('Could not verify a previous E2E run. Running E2E.', error.message);
  }
}
