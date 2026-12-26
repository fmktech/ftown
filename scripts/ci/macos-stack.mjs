import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The open pull requests that are based on this branch. */
export const pullsOn = branch => `pulls?state=open&per_page=100&base=${encodeURIComponent(branch)}`;

/** The number of an open pull request of this repository that is based on `branch`. One from a fork is no layer of a stack. */
export const layerAbove = (pulls, repositoryId, branch) =>
  pulls.find(other => other.state === 'open' && other.base.ref === branch && other.head.repo?.id === repositoryId)?.number;

/** Whether macOS runs for this pull request, why, and the branch of the layer below, whose macOS run is no longer needed. */
export function decide(pull, pulls) {
  const { repo: repository, ref: base } = pull.base;
  const internal = pull.head.repo?.id === repository.id;
  const below = internal && pull.state === 'open' && base !== repository.default_branch ? base : '';
  // Every pull request is based on the default branch, so for one that comes from there this says nothing.
  const above = internal && pull.head.ref !== repository.default_branch ? layerAbove(pulls, repository.id, pull.head.ref) : undefined;
  if (above) return { mac: false, below, reason: `#${above} is based on this pull request. macOS runs only on the top of a stack.` };
  return { mac: true, below, reason: 'No open pull request is based on this one.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repo, PR_NUMBER: number, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } = process.env;
  const read = path => JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8', timeout: 30_000 }));
  let result, notice;
  try {
    const pull = read(`pulls/${number}`);
    result = decide(pull, read(pullsOn(pull.head.ref)));
    notice = result.mac ? 'notice title=macOS runs' : 'notice title=macOS does not run here';
  } catch (error) {
    console.error(error);
    result = { mac: true, below: '', reason: 'GitHub did not say whether another pull request is based on this one, so macOS runs to be safe.' };
    notice = 'warning title=macOS runs';
  }
  console.log(`::${notice}::${result.reason}`);
  if (summary) appendFileSync(summary, `${result.reason}\n`);
  appendFileSync(output, `mac=${result.mac}\nbelow=${result.below}\n`);
}
