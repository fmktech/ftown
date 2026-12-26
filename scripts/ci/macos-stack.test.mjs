import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decide, layerAbove } from './macos-stack.mjs';

const own = { id: 1186295974, default_branch: 'main' };
const pull = (number, head, base, more = {}) =>
  ({ number, state: 'open', head: { ref: head, repo: own }, base: { ref: base, repo: own }, ...more });
const [bottom, middle, top] = [pull(1, 'fix/a', 'main'), pull(2, 'fix/b', 'fix/a'), pull(3, 'fix/c', 'fix/b')];
const fork = { id: 2, default_branch: 'main' };

test('a single pull request runs macOS and ends no other run', () => {
  const result = decide(bottom, []);
  assert.equal(result.mac, true);
  assert.equal(result.below, '');
});

test('only the top of a stack runs macOS, and it ends the run of the layer below', () => {
  const open = [bottom, middle, top];
  const results = open.map(one => decide(one, open));
  assert.deepEqual(results.map(result => result.mac), [false, false, true]);
  assert.deepEqual(results.map(result => result.below), ['', 'fix/a', 'fix/b']);
  assert.match(results[0].reason, /#2 is based on this pull request/);
});

test('when the upper layer is closed, the one below is the top again', () => {
  assert.equal(decide(middle, [bottom, middle, { ...top, state: 'closed' }]).mac, true);
});

test('a run of a closed pull request that is repeated ends no other run', () => {
  assert.equal(decide({ ...top, state: 'closed' }, []).below, '');
});

test('a pull request from a fork neither stops nor ends the macOS run of a layer', () => {
  const foreign = pull(9, 'patch', 'fix/a', { head: { ref: 'patch', repo: fork } });
  assert.equal(layerAbove([foreign], own.id, 'fix/a'), undefined);
  assert.equal(layerAbove([{ ...foreign, head: { ref: 'patch', repo: null } }, middle], own.id, 'fix/a'), 2, 'its fork was deleted');
  assert.deepEqual([decide(bottom, [foreign]).mac, decide(foreign, []).mac, decide(foreign, []).below], [true, true, '']);
  assert.equal(decide({ ...foreign, head: { ref: 'patch', repo: null } }, []).below, '', 'its fork was deleted');
});

test('a fork branch with the name of a layer is no layer', () => {
  const foreign = pull(9, 'fix/a', 'main', { head: { ref: 'fix/a', repo: fork } });
  assert.equal(decide(foreign, [bottom, middle]).mac, true);
});

test('a pull request from the default branch runs macOS, although all others are based on it', () => {
  assert.equal(decide(pull(5, 'main', 'production'), [bottom]).mac, true);
});

/** Runs the script with a `gh` that answers from `answers`; a path without an answer fails like a lost connection. */
function run(answers, number = '1') {
  const folder = mkdtempSync(join(tmpdir(), 'macos-stack-'));
  try {
    const [output, summary, asked] = ['output', 'summary', 'asked'].map(name => join(folder, name));
    for (const file of [output, summary, asked]) writeFileSync(file, '');
    writeFileSync(join(folder, 'gh'), `#!${process.execPath}
const path = process.argv[3];
require('node:fs').appendFileSync(${JSON.stringify(asked)}, process.argv.slice(2).join(' ') + '\\n');
const answers = ${JSON.stringify(answers)};
if (!(path in answers)) { console.error('HTTP 502'); process.exit(1); }
console.log(JSON.stringify(answers[path]));
`);
    chmodSync(join(folder, 'gh'), 0o755);
    const log = execFileSync(process.execPath, [fileURLToPath(new URL('macos-stack.mjs', import.meta.url))], { encoding: 'utf8', stdio: 'pipe',
      env: { PATH: `${folder}${delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', PR_NUMBER: number, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } });
    return { log, output: readFileSync(output, 'utf8'), summary: readFileSync(summary, 'utf8'), asked: readFileSync(asked, 'utf8') };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
const posix = { skip: process.platform === 'win32' };
const listOnA = 'repos/o/r/pulls?state=open&per_page=100&base=fix%2Fa';

test('the script asks for the layers on this branch and says why there is no Mac', posix, () => {
  const { log, output, summary, asked } = run({ 'repos/o/r/pulls/1': bottom, [listOnA]: [middle] });
  assert.equal(output, 'mac=false\nbelow=\n');
  assert.match(log, /^::notice title=macOS does not run here::.*#2 is based on/m);
  assert.match(summary, /#2 is based on/);
  assert.equal(asked, `api repos/o/r/pulls/1\napi ${listOnA}\n`, 'it only reads');
});

test('the script names the layer below for the top of a stack', posix, () => {
  const { output } = run({ 'repos/o/r/pulls/2': middle, 'repos/o/r/pulls?state=open&per_page=100&base=fix%2Fb': [] }, '2');
  assert.equal(output, 'mac=true\nbelow=fix/a\n');
});

for (const [what, answers] of [['the pull request', {}], ['the layers', { 'repos/o/r/pulls/1': bottom }],
  ['the layers in a known form', { 'repos/o/r/pulls/1': bottom, [listOnA]: { message: 'odd' } }]]) {
  test(`macOS runs when GitHub does not give ${what}`, posix, () => {
    const { log, output } = run(answers);
    assert.equal(output, 'mac=true\nbelow=\n');
    assert.match(log, /::warning title=macOS runs::/);
  });
}

test('the workflow runs macOS unless the answer is a clear no, and has no write permission', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/macos.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const job = name => workflow.split(/\n(?=  [\w-]+:\n)/).find(part => part.startsWith(`  ${name}:\n`));
  // Also a deciding job that failed or was skipped (main, by hand) leaves the answer empty.
  assert.match(job('macos'), /\n {4}if: \$\{\{ !cancelled\(\) && needs\.stack\.outputs\.mac != 'false' \}\}\n/);
  // Both jobs meet in the group of the lower layer; a fork, main and a run by hand have one of their own.
  assert.match(job('macos'), /\n {6}group: macos-of-\$\{\{ github\.event\.pull_request\.head\.repo\.id == github\.repository_id && github\.head_ref \|\| github\.run_id \}\}\n {6}cancel-in-progress: true\n/);
  assert.match(job('end-below'), /\n {6}group: macos-of-\$\{\{ needs\.stack\.outputs\.below \|\| github\.run_id \}\}\n {6}cancel-in-progress: true\n/);
  assert.match(job('end-below'), /\n {4}if: needs\.stack\.outputs\.below != ''\n/);
  assert.doesNotMatch(workflow, /: write|pull_request_target/);
});
