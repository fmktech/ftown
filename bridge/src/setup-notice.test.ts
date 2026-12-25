import '../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { opencodeSkillsDir } from './install-ftown-skill.js';
import { REQUIRED_RUNTIME_FILES } from './installation-manifest.js';
import { exchangeRuntime, finishExchange, installedIsGood, wholeVersion } from './runtime-folders.js';
import { performSetup } from './setup.js';
import { SETUP_MIGRATIONS } from './setup-migrations.js';
import { acquireSetupLock, assertSetupReady, assertSetupStartable, readSetupState, REQUIRED_SETUP_ASSETS, runningNotice, setupNotice, setupRefusal, writeSetupState } from './setup-state.js';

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

test('a bridge starts when its own files are whole and only something beside them is missing', t => {
  for (const gone of ['notify.sh', 'bin/ftown-harness', 'skills/ftown/SKILL.md', 'pi/ftown.js']) {
    const home = installed(t, '0.30.117'); rmSync(join(home, '.ftown', gone));
    assert.match(assertSetupStartable('0.30.117', home)!, /^Parts of ftown beside the bridge are missing.*Run: npx ftown@0\.30\.117 setup --repair$/);
    assert.equal(runningNotice('0.30.117', home), assertSetupStartable('0.30.117', home));
    assert.throws(() => assertSetupReady('0.30.117', home), /incomplete/, 'an upgrade stays strict');
  }
  const link = installed(t, undefined); rmSync(join(opencodeSkillsDir(link, process.env), 'ftown'));
  assert.match(assertSetupStartable('0.30.117', link)!, /beside the bridge are missing.*Run: npx ftown@0\.30\.117 setup$/);
});

test('a migration of a newer version that was only begun keeps an older one from starting', t => {
  const home = installed(t, undefined);
  assert.ok(assertSetupStartable('0.30.117', home));
  writeSetupState({ ...readSetupState(home), startedMigrations: ['a-later-one-v1'] }, home);
  assert.throws(() => assertSetupStartable('0.30.117', home), /missing, incomplete or outdated/);
  writeSetupState({ ...readSetupState(home), startedMigrations: [] }, home);
  assert.ok(assertSetupStartable('0.30.117', home));
  assert.ok(!readFileSync(join(home, '.ftown/setup-state.json'), 'utf8').includes('startedMigrations'));
});

test('a setup that ends well leaves one version, and one that fails keeps the version before it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-package-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ftown', version: '0.30.118' }));
  const home = installed(t, '0.30.117'), cli = (name = '') => join(home, `.ftown/cli${name}`);
  let fail = true;
  const dependencies = { migrate: () => [], skillAndPath: () => {}, integrations: () => { if (fail) throw new Error('hooks failed'); return []; },
    installRuntime: () => {
      cpSync(cli(), cli('-next'), { recursive: true });
      writeFileSync(join(cli('-next'), 'package.json'), JSON.stringify({ version: '0.30.118' }));
      writeFileSync(join(cli('-next'), 'installation.json'), JSON.stringify({ schema: 1, packageVersion: '0.30.118', files: REQUIRED_RUNTIME_FILES }));
      exchangeRuntime(home);
    } };
  const folders = () => ['', '-next', '-previous', '-failed'].map(name => wholeVersion(cli(name)));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(performSetup({ root, dependencies }), /hooks failed/);
    assert.deepEqual(folders(), ['0.30.118', null, '0.30.117', attempt ? '0.30.118' : null]);
  }
  fail = false;
  await performSetup({ root, dependencies });
  // The one before stays until this one has worked: a power cut can leave files that are only names.
  assert.deepEqual(folders(), ['0.30.118', null, '0.30.117', null]);
  // Every name that a setup or a start can leave behind when it is killed.
  for (const name of ['next', 'failed', 'broken']) mkdirSync(join(home, `.ftown/cli-${name}`));
  assert.equal((await performSetup({ root, dependencies })).action, 'current');
  assert.deepEqual(readdirSync(join(home, '.ftown')).filter(name => name.startsWith('cli')), ['cli']);
  // Stopped between the two names: the next setup starts from the version that is whole.
  renameSync(cli(), cli('-previous'));
  await performSetup({ root, dependencies });
  assert.deepEqual(folders(), ['0.30.118', null, null, null]);
});

test('a version that worked is never replaced by a leftover from before it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-package-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const how of ['its bridge was ready', 'its setup ended well'] as const) {
    const home = installed(t, '0.30.135', '0.30.135'), cli = (name = '') => join(home, `.ftown/cli${name}`);
    const setup = (version: string, stop?: string) => {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ftown', version }));
      return performSetup({ root, dependencies: { migrate: () => [], skillAndPath: () => {}, integrations: () => { if (stop === 'hooks') throw new Error('stopped'); return []; }, installRuntime: () => {
        cpSync(cli(), cli('-next'), { recursive: true });
        writeFileSync(join(cli('-next'), 'package.json'), JSON.stringify({ version }));
        writeFileSync(join(cli('-next'), 'installation.json'), JSON.stringify({ schema: 1, packageVersion: version, files: REQUIRED_RUNTIME_FILES }));
        exchangeRuntime(home, step => { if (step === stop) throw new Error('stopped'); });
      } } });
    };
    if (how === 'its bridge was ready') {
      await assert.rejects(setup('0.30.136', 'hooks'), /stopped/);
      assert.equal(wholeVersion(cli('-previous')), '0.30.135');
      installedIsGood('0.30.135', home); assert.equal(wholeVersion(cli('-previous')), '0.30.135', 'a bridge of another version says nothing about it');
      const release = acquireSetupLock(home);
      installedIsGood('0.30.136', home); assert.equal(wholeVersion(cli('-previous')), '0.30.135', 'a setup is working here');
      release();
      installedIsGood('0.30.136', home); assert.equal(wholeVersion(cli('-previous')), null);
    } else await setup('0.30.136');
    await assert.rejects(setup('0.30.137', 'away'), /stopped/);
    assert.equal(finishExchange(home), '0.30.136', how);
  }
});
