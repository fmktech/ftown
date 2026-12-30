import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, readList } from './skipped-tests.mjs';

const root = join(import.meta.dirname, '../..'), lists = join(import.meta.dirname, 'skipped');
const listed = `# No fish here.
bridge/src/a.test.ts | needs fish
# Two of one name.
bridge/src/a.test.ts | twin
bridge/src/a.test.ts | twin
`;
const tests = `import { describe, it, test } from 'node:test';
test('runs', () => {});
test('needs fish', { skip: 'fish is not installed' }, () => {});
describe('a group', () => { it('twin', { skip: true }, () => {}); it('twin', t => { t.skip('while it runs'); }); });
`;

/** A small repository with the real scripts, whose bridge has these tests. `npm run test:file` is that of the bridge without its loader. */
function run(t, { source = tests, second = '', list = listed, job = 'linux', script = 'node --test' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-skipped-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bridge/src'), { recursive: true });
  mkdirSync(join(dir, 'scripts/ci/skipped'), { recursive: true });
  for (const name of ['skipped-tests.mjs', 'bridge-tests.sh']) cpSync(join(import.meta.dirname, name), join(dir, 'scripts/ci', name));
  writeFileSync(join(dir, 'scripts/ci/skipped/linux.txt'), list);
  writeFileSync(join(dir, 'bridge/package.json'), JSON.stringify({ type: 'module', scripts: { 'test:file': script } }));
  writeFileSync(join(dir, 'bridge/src/a.test.ts'), source);
  if (second) writeFileSync(join(dir, 'bridge/src/b.test.ts'), second);
  // This file runs in a test runner itself: a runner that is started in it would not report on its own.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const { status, stdout, stderr } = spawnSync('bash', [join(dir, 'scripts/ci/bridge-tests.sh'), ...(job ? [job] : [])], { cwd: tmpdir(), env, encoding: 'utf8' });
  return { status, output: stdout + stderr };
}

test('skipped tests that are on the list are fine, and the tests are shown as before', t => {
  const { status, output } = run(t);
  assert.equal(status, 0, output);
  assert.match(output, /✔ runs/);
  assert.match(output, /^3 of 5 tests and groups were skipped\./m);
  assert.doesNotMatch(output, /::(error|notice)::/);
});

test('one more skipped test is red, with its file, name and reason', t => {
  const { status, output } = run(t, { source: tests + `test('needs the relay', { skip: 'set FTOWN_TEST_CENTRIFUGO_BIN' }, () => {});` });
  assert.equal(status, 1, output);
  assert.match(output, /::error::Skipped, but not on the list: bridge\/src\/a\.test\.ts \| needs the relay \(set FTOWN_TEST_CENTRIFUGO_BIN\)/);
  assert.equal(output.match(/::error::/g).length, 1, output);
});

test('a skipped group is one, and a third test of the same name is seen', t => {
  const { status, output } = run(t, { source: tests + `describe('all of it', { skip: true }, () => { it('inside', () => {}); }); test('twin', { skip: true }, () => {});` });
  assert.equal(status, 1, output);
  assert.match(output, /not on the list: bridge\/src\/a\.test\.ts \| all of it$/m);
  assert.match(output, /not on the list: bridge\/src\/a\.test\.ts \| twin$/m);
});

test('a test marked todo counts as skipped, as it may fail without making the run red', t => {
  const { status, output } = run(t, { source: tests + `test('later', { todo: true }, () => { throw new Error('no'); }); test('soon', { todo: 'when it is built' }, () => {});` });
  assert.equal(status, 1, output);
  assert.match(output, /not on the list: bridge\/src\/a\.test\.ts \| later \(todo\)$/m);
  assert.match(output, /not on the list: bridge\/src\/a\.test\.ts \| soon \(todo: when it is built\)$/m);
});

test('a test of the same name in another file is not covered by the list', t => {
  const { status, output } = run(t, { source: tests.replace(`{ skip: 'fish is not installed' }, `, ''), second: `import { test } from 'node:test'; test('needs fish', { skip: true }, () => {});` });
  assert.equal(status, 1, output);
  assert.match(output, /::error::.*bridge\/src\/b\.test\.ts \| needs fish$/m);
});

test('a test on the list that runs again is only a hint', t => {
  const { status, output } = run(t, { source: tests.replace(`{ skip: 'fish is not installed' }, `, '') });
  assert.equal(status, 0, output);
  assert.match(output, /::notice::On the list of skipped tests, but it was not skipped: bridge\/src\/a\.test\.ts \| needs fish\./);
});

test('a failed test stays red, also when the skipped ones are fine, and does not hide a skipped one', t => {
  const failing = tests + `test('fails', () => { throw new Error('no'); });`;
  const fine = run(t, { source: failing });
  assert.equal(fine.status, 1, fine.output);
  assert.doesNotMatch(fine.output, /::error::/);
  const both = run(t, { source: failing + `test('one more', { skip: true }, () => {});` });
  assert.equal(both.status, 1, both.output);
  assert.match(both.output, /::error::.*one more/);
});

test('a run that writes nothing, ends in its middle or has no test is red', t => {
  assert.match(run(t, { script: 'true' }).output, /::error::The run has not written its end/);
  assert.equal(run(t, { script: 'true' }).status, 1);
  const skipped = '{"file":"a.test.ts","name":"x","why":""}\n';
  assert.throws(() => compare([], skipped), /has not written its end/);
  assert.throws(() => compare([], ''), /has not written its end/);
  assert.throws(() => compare([], '{"tests":0}\n'), /had no test/);
  assert.equal(compare([], skipped + '{"tests":2}\n').extra.length, 1);
});

test('without a list for the job, or without a job, it is red', t => {
  const unknown = run(t, { job: 'windows' });
  assert.equal(unknown.status, 1, unknown.output);
  assert.match(unknown.output, /::error::There is no list for the job "windows"/);
  assert.notEqual(run(t, { job: '' }).status, 0);
});

test('a line needs its file, its name and a reason above it', () => {
  assert.throws(() => readList('bridge/src/a.test.ts | x'), /no reason above/);
  assert.throws(() => readList('# why\nbridge/src/a.test.ts'), /not "file \| name"/);
  assert.deepEqual(readList('# why\na.test.ts | x | y\n\nb.test.ts | z\n'), ['a.test.ts | x | y', 'b.test.ts | z']);
});

test('the lists of the repository can be read and name files that are there', () => {
  assert.deepEqual(readdirSync(lists).sort(), ['linux.txt', 'macos.txt', 'minimal.txt']);
  for (const name of readdirSync(lists)) for (const line of readList(readFileSync(join(lists, name), 'utf8'))) assert.ok(existsSync(join(root, line.split(' | ')[0])), `${name}: ${line}`);
});

test('every job that runs all tests of the bridge compares, each with its own list', () => {
  const jobs = [['.github/workflows/macos.yml', 'macos'], ['.github/workflows/unit.yml', 'minimal'], ['scripts/ci/run-job.sh', 'linux']];
  for (const [file, job] of jobs) assert.match(readFileSync(join(root, file), 'utf8'), new RegExp(`bridge-tests\\.sh"? ${job}$`, 'm'), file);
  // `npm test` in the bridge would run them without the comparison.
  const files = [...readdirSync(join(root, '.github/workflows')).map(name => `.github/workflows/${name}`), 'scripts/ci/run-job.sh'];
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(text, /cd bridge[^\n)]*npm test/, file);
    for (const [step] of text.matchAll(/working-directory: bridge\n(?:(?!\n      - )[\s\S])*/g)) assert.doesNotMatch(step, /npm test/, file);
  }
});
