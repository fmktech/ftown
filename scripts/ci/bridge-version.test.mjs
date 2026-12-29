import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
/**
 * Runs the job in a real repository. Each commit is `{ on, version, change }`: it follows the commit named by `on`, and by default
 * changes the package. `main` names the commit that origin/main points to, `base` and `head` those of the pull request.
 */
function runFixture(t, scenario, { commits = { start: { version: '1.2.2' }, head: { on: 'start', version: '1.2.3' } }, main = 'start', base = 'start', head = 'head' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-version-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of ['scripts/ci', 'scripts/release', 'bridge/src', 'bridge/docs', 'bin']) mkdirSync(join(dir, path), { recursive: true });
  const git = (...args) => {
    const result = spawnSync(realGit, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  const ids = {};
  for (const [name, { on, version, change = 'src/runtime.ts' }] of Object.entries(commits)) {
    if (on) git('checkout', '-q', '--detach', ids[on]);
    writeFileSync(join(dir, 'bridge/package.json'), JSON.stringify({ name: 'ftown-bridge', version }));
    writeFileSync(join(dir, 'bridge/package-lock.json'), JSON.stringify({ packages: { '': { version } } }));
    writeFileSync(join(dir, 'bridge', change), name);
    git('add', 'bridge'); git('commit', '-q', '-m', name);
    ids[name] = git('rev-parse', 'HEAD');
  }
  if (main) git('update-ref', 'refs/remotes/origin/main', ids[main]);
  git('checkout', '-q', '--detach', ids[head]);
  for (const path of ['scripts/ci/run-job.sh', 'scripts/ci/again.sh', 'scripts/release/package-changes.mjs', 'scripts/release/publish-packages.mjs']) copyFileSync(join(root, path), join(dir, path));
  writeFileSync(join(dir, 'scripts/ci/setup-runtime.sh'), '#!/bin/sh\n');
  const logged = `#!/bin/sh\nprintf 'git %s\\n' "$*" >> "$FIXTURE_LOG"\nexec '${realGit}' "$@"\n`;
  const npm = `#!/bin/sh\nprintf 'npm %s\\n' "$*" >> "$FIXTURE_LOG"\ncase "$FIXTURE_CASE:$2" in\n  collision-ftown:ftown@1.2.3|collision-bridge:ftown-bridge@1.2.3) name="\${2%@*}"; printf '{"name":"%s","version":"1.2.3","gitHead":"same"}\\n' "$name";;\n  network:*) printf '{"error":{"code":"ENETUNREACH"}}\\n'; exit 1;;\n  *) printf '{"error":{"code":"E404"}}\\n'; exit 1;;\nesac\n`;
  for (const [name, body] of [['git', logged], ['npm', npm]]) { const path = join(dir, 'bin', name); writeFileSync(path, body); chmodSync(path, 0o755); }
  const log = join(dir, 'calls');
  const env = { PATH: `${join(dir, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, BASE: ids[base], HEAD: ids[head], FIXTURE_CASE: scenario, FIXTURE_LOG: log };
  const result = spawnSync('bash', ['scripts/ci/run-job.sh', 'bridge-version'], { cwd: dir, env, encoding: 'utf8', timeout: 10_000 });
  return { ...result, calls: readFileSync(log, 'utf8') };
}

test('bridge-version checks both unpublished package names only for package changes', t => {
  const accepted = runFixture(t, 'absent');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.calls, /npm view ftown@1\.2\.3 --json/);
  assert.match(accepted.calls, /npm view ftown-bridge@1\.2\.3 --json/);
  assert.doesNotMatch(accepted.calls, /git rev-parse/);
  const skipped = runFixture(t, 'absent', { commits: { start: { version: '1.2.3' }, head: { on: 'start', version: '1.2.3', change: 'docs/notes.md' } } });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.doesNotMatch(skipped.calls, /npm /);
});

test('bridge-version rejects either collision and registry failures', t => {
  for (const scenario of ['collision-ftown', 'collision-bridge', 'network']) {
    const result = runFixture(t, scenario);
    assert.notEqual(result.status, 0, scenario);
    assert.match(result.stdout + result.stderr, /already published|Cannot inspect/);
  }
});

const unbumped = /is not a plain number higher than/;
/** A PR on main that takes the version from the first to the second. */
const direct = (from, to) => ({ commits: { start: { version: from }, head: { on: 'start', version: to } } });
for (const [name, graph, refusal] of [
  ['a PR on main without a bump is refused', { commits: { start: { version: '1.2.3' }, head: { on: 'start', version: '1.2.3' } } }, unbumped],
  ['a layer above the bump needs no bump of its own', { commits: { start: { version: '1.2.2' }, below: { on: 'start', version: '1.2.3' }, head: { on: 'below', version: '1.2.3' } }, base: 'below' }],
  ['a stack without any bump is refused', { commits: { start: { version: '1.2.3' }, below: { on: 'start', version: '1.2.3' }, head: { on: 'below', version: '1.2.3' } }, base: 'below' }, unbumped],
  ['a version that main has got in the meantime is refused', { commits: { start: { version: '1.2.2' }, newer: { on: 'start', version: '1.2.3' }, below: { on: 'start', version: '1.2.3' }, head: { on: 'below', version: '1.2.3' } }, main: 'newer', base: 'below' }, unbumped],
  ['a stack without a bump is refused also when main has moved on', { commits: { start: { version: '1.2.3' }, newer: { on: 'start', version: '1.2.4' }, below: { on: 'start', version: '1.2.3' }, head: { on: 'below', version: '1.2.3' } }, main: 'newer', base: 'below' }, unbumped],
  ['a lower version is refused', direct('1.2.4', '1.2.3'), unbumped],
  ['a version that is lower as a number but not as a text is refused', direct('1.10.0', '1.9.0'), unbumped],
  ['a pre-release is refused', direct('1.2.2', '1.2.3-beta.1'), unbumped],
  ['a broken version is refused', direct('1.2.2', '1.2'), unbumped],
  ['a higher first number counts more than the others', direct('0.9.9', '1.2.3')],
  ['without main nothing is accepted', { main: null }, /Cannot find origin\/main/],
]) test(`bridge-version: ${name}`, t => {
  const result = runFixture(t, 'absent', graph);
  if (!refusal) { assert.equal(result.status, 0, result.stderr); assert.match(result.calls, /npm view ftown-bridge@1\.2\.3 --json/); return; }
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, refusal);
  assert.doesNotMatch(result.calls, /npm /);
});

test('bridge-version: a layer above the bump is refused when npm has its version', t => {
  const result = runFixture(t, 'collision-bridge', { commits: { start: { version: '1.2.2' }, below: { on: 'start', version: '1.2.3' }, head: { on: 'below', version: '1.2.3' } }, base: 'below' });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /already published/);
});
