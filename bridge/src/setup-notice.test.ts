import '../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { opencodeSkillsDir } from './install-ftown-skill.js';
import { REQUIRED_RUNTIME_FILES } from './installation-manifest.js';
import { performSetup } from './setup.js';
import { SETUP_MIGRATIONS } from './setup-migrations.js';
import { assertSetupReady, assertSetupStartable, readSetupState, REQUIRED_SETUP_ASSETS, setupNotice, setupRefusal, writeSetupState } from './setup-state.js';

const MIGRATIONS = ['legacy-cwd-data-v1', 'retired-factory-loop-assets-v1', 'retired-ticket-workflow-assets-v1', 'retired-split-skills-v1'];
/** A home in which `files` is installed completely, while the record of the setup names `number`. */
function installed(t: TestContext, number: string | undefined, files = '0.30.117', completedMigrations = MIGRATIONS): string {
  const home = mkdtempSync(join(tmpdir(), 'ftown-notice-')), before = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = before; rmSync(home, { recursive: true, force: true }); });
  for (const path of REQUIRED_SETUP_ASSETS) {
    const file = join(home, '.ftown', path); mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, path === 'cli/installation.json' ? JSON.stringify({ schema: 1, packageVersion: files, files: REQUIRED_RUNTIME_FILES }) : path === 'cli/package.json' ? JSON.stringify({ name: 'ftown', version: files }) : 'asset');
  }
  const skills = opencodeSkillsDir(home, process.env); mkdirSync(skills, { recursive: true });
  symlinkSync(relative(skills, join(home, '.ftown/skills/ftown')), join(skills, 'ftown'));
  writeSetupState({ schema: 1, ...(number && { packageVersion: number }), completedMigrations }, home);
  return home;
}

test('a bridge starts with a notice when only the number of the setup record is another one: 0.30.125 with the files of 0.30.117', t => {
  const home = installed(t, '0.30.125');
  assert.throws(() => assertSetupReady('0.30.117', home), /outdated/, 'an upgrade stays strict');
  assert.equal(assertSetupStartable('0.30.117', home), 'The setup record of ftown names version 0.30.125, but 0.30.117 is installed, complete and running. Until the record is corrected, an update to version 0.30.125 or an older one is refused. Run: npx ftown@0.30.117 setup');
});

test('an older or missing number is a notice as well, and the right one is none', t => {
  assert.match(assertSetupStartable('0.30.117', installed(t, '0.30.100'))!, /names version 0\.30\.100, .*npx ftown@0\.30\.117 setup$/);
  assert.match(assertSetupStartable('0.30.117', installed(t, undefined))!, /last setup of ftown did not finish, .*npx ftown@0\.30\.117 setup$/);
  assert.equal(assertSetupStartable('0.30.117', installed(t, '0.30.117')), null);
});

test('it does not start when a file is missing, a migration is open, the files are of another version, or a newer version changed something', t => {
  const refused = (home: string) => { assert.equal(setupNotice('0.30.117', home), null); assert.throws(() => assertSetupStartable('0.30.117', home), /missing, incomplete or outdated/); };
  const missing = installed(t, '0.30.125'); rmSync(join(missing, '.ftown/cli/dist/setup.js')); refused(missing);
  refused(installed(t, '0.30.125', '0.30.117', MIGRATIONS.slice(1)));
  refused(installed(t, '0.30.125', '0.30.125'));
  refused(installed(t, '0.30.125', '0.30.117', [...MIGRATIONS, 'a-later-one-v1']));
  const damaged = installed(t, '0.30.125'); writeFileSync(join(damaged, '.ftown/setup-state.json'), '{'); refused(damaged);
});

test('an update is asked what its setup will ask, whatever else is wrong, so that no bridge ends for one that refuses', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-package-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const dependencies = { migrate: () => [], installRuntime: () => {}, integrations: () => [], skillAndPath: () => {} };
  const missing = () => { const home = installed(t, '0.30.125'); rmSync(join(home, '.ftown/cli/dist/setup.js')); return home; };
  const newer = 'npx ftown@0.30.125 setup --repair';
  for (const [make, correct] of [
    [() => installed(t, '0.30.125'), 'npx ftown@0.30.117 setup'], [missing, newer], [() => installed(t, '0.30.125', '0.30.117', [...MIGRATIONS, 'a-later-one-v1']), newer],
    [() => installed(t, '0.30.125', '0.30.117', MIGRATIONS.slice(1)), newer], [() => installed(t, '0.30.125', '0.30.117', []), newer],
    // Files of a newer version that a setup put there while this bridge ran.
    [() => installed(t, '0.30.117', '0.30.125'), newer],
    [() => installed(t, '0.30.100'), null], [() => installed(t, undefined), null], [() => installed(t, '0.30.117'), null],
  ] as const) for (const target of ['0.30.124', '0.30.125', '0.30.134']) {
    const home = make(), refusal = setupRefusal(target, '0.30.117', home);
    // With the target's own number in the record, its setup only looks whether everything is there.
    const unready = correct !== null && target === readSetupState(home).packageVersion;
    assert.equal(refusal, target === '0.30.124' || unready ? correct : null);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ftown', version: target }));
    const setup = await performSetup({ root, dependencies }).then(() => null, (error: Error) => error.message);
    assert.equal(!!setup, refusal !== null, `the setup of that version says the same: ${setup}`);
  }
});

test('the migrations that a start compares are those of the setup', () => assert.deepEqual(SETUP_MIGRATIONS.map(({ id }) => id), MIGRATIONS));

test('the command of the notice corrects the record; in any other case setup refuses an older version as before', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-package-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ftown', version: '0.30.117' }));
  const ran: string[] = [], dependencies = { migrate: () => [], installRuntime: () => { ran.push('runtime'); }, integrations: () => [], skillAndPath: () => {} };
  const home = installed(t, '0.30.125');
  assert.equal((await performSetup({ root, dependencies })).action, 'installed');
  assert.deepEqual([ran, readSetupState(home)], [['runtime'], { schema: 1, packageVersion: '0.30.117', completedMigrations: MIGRATIONS }]);
  assert.equal(assertSetupStartable('0.30.117', home), null);
  for (const [files, migrations] of [['0.30.125', MIGRATIONS], ['0.30.117', [...MIGRATIONS, 'a-later-one-v1']], ['0.30.117', MIGRATIONS.slice(1)]] as const) {
    const other = installed(t, '0.30.125', files, [...migrations]), before = readFileSync(join(other, '.ftown/setup-state.json'), 'utf8');
    for (const repair of [false, true]) await assert.rejects(performSetup({ root, dependencies, repair }), /0\.30\.125 is newer than 0\.30\.117/);
    assert.equal(readFileSync(join(other, '.ftown/setup-state.json'), 'utf8'), before);
  }
});
