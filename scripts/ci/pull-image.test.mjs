import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

/** Runs pull_image with a docker that refuses the first `refusals` times, and a sleep that only writes down. */
function pull(refusals) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-pull-'));
  try {
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    writeFileSync(join(dir, 'docker'), `#!/bin/sh\necho "docker $*" >> "${calls}"\n[ "$(grep -c '^docker' "${calls}")" -gt ${refusals} ]\n`);
    writeFileSync(join(dir, 'sleep'), `#!/bin/sh\necho "sleep $*" >> "${calls}"\n`);
    for (const name of ['docker', 'sleep']) chmodSync(join(dir, name), 0o755);
    const { status, stderr } = spawnSync('bash', ['-c', 'set -euo pipefail; source scripts/ci/pull-image.sh; pull_image an/image@sha256:1; echo went on'],
      { cwd: join(import.meta.dirname, '../..'), env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
    return { status, stderr, calls: readFileSync(calls, 'utf8').trim().split('\n') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const DOCKER = 'docker pull --quiet an/image@sha256:1';

test('an image that is refused twice is fetched at the third try', () => {
  const { status, calls } = pull(2);
  assert.equal(status, 0);
  assert.deepEqual(calls, [DOCKER, 'sleep 5', DOCKER, 'sleep 10', DOCKER]);
});

test('an image that is always refused ends the script and is named', () => {
  const { status, stderr, calls } = pull(99);
  assert.equal(status, 1);
  assert.equal(calls.filter(call => call === DOCKER).length, 4);
  assert.match(stderr, /an\/image@sha256:1 could not be fetched after 4 tries/);
});
