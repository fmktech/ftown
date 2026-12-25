import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isolatedEnv } from '../../scripts/test-env/real-config-env.mjs';
import { installFtownCommandCli } from './install-ftown-command-cli.js';
import { CLI_LAUNCHERS, REQUIRED_RUNTIME_FILES, RUNTIME_DIRECTORIES } from './installation-manifest.js';
import { canRead, clearFolder, entryAfterExchange, exchangeRuntime, finishExchange, freshNext, installedIsGood, runtimeFolder, tidyFolders, wholeVersion, type RuntimeFolder } from './runtime-folders.js';
import { goBack } from './way-back.js';
import { acquireSetupLock, SETUP_MIGRATION_IDS, writeSetupState } from './setup-state.js';

const unix = { skip: process.platform === 'win32' };
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-folders-'))), home = join(root, "user's home"), ftown = join(home, '.ftown');
  mkdirSync(home);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** A package whose command prints its version and what it was asked. */
  const release = (version: string) => {
    const at = join(root, `package-${version}`);
    for (const file of REQUIRED_RUNTIME_FILES) { mkdirSync(join(at, file, '..'), { recursive: true }); writeFileSync(join(at, file), `export const NAME = 1;`); }
    for (const folder of RUNTIME_DIRECTORIES) { mkdirSync(join(at, folder), { recursive: true }); writeFileSync(join(at, folder, 'asset'), version); }
    writeFileSync(join(at, 'package.json'), JSON.stringify({ name: 'ftown', version, type: 'module' }));
    writeFileSync(join(at, 'dist/ftown-cli.js'), `console.log([${JSON.stringify(version)}, ...process.argv.slice(2)].join(' '));`);
    return at;
  };
  const folder = (name: RuntimeFolder) => runtimeFolder(name, home);
  const run = (launcher = 'ftown', ...args: string[]) => execFileSync(join(ftown, launcher), args, { encoding: 'utf8', env: isolatedEnv(home, { PATH: `${join(process.execPath, '..')}:${process.env.PATH}` }), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  /** What every folder holds: a version, 'broken' or nothing. */
  const folders = () => Object.fromEntries((['cli', 'next', 'previous', 'saved', 'failed'] as const).filter(name => existsSync(folder(name))).map(name => [name, wholeVersion(folder(name)) ?? 'broken']));
  return { root, home, ftown, release, folder, folders, run, install: (version: string, checkpoint?: (step: string) => void) => installFtownCommandCli(release(version), home, checkpoint) };
}
const stop = (at: string) => (step: string) => { if (step === at) throw new Error(`stopped at ${at}`); };

test('a setup that stops while it copies leaves the installed version as it was', t => {
  const f = fixture(t); f.install('1.0.0');
  const next = f.release('2.0.0');
  writeFileSync(join(next, 'package.json'), JSON.stringify({ name: 'ftown', version: '2.0.0', dependencies: { 'not-there': '1' } }));
  assert.throws(() => installFtownCommandCli(next, f.home), /Missing production dependency/);
  assert.deepEqual(f.folders(), { cli: '1.0.0' });
});

for (const [step, during, after] of [
  ['copied', { cli: '1.0.0', next: '2.0.0' }, '1.0.0'],
  ['away', { next: '2.0.0', previous: '1.0.0' }, '1.0.0'],
  ['there', { cli: '2.0.0', previous: '1.0.0' }, '2.0.0'],
] as const) test(`stopped at "${step}" every launcher still runs a whole version, and the next setup goes on from there`, unix, t => {
  const f = fixture(t); f.install('1.0.0');
  assert.throws(() => f.install('2.0.0', stop(step)), /stopped/);
  assert.deepEqual(f.folders(), during);
  for (const { path, group } of CLI_LAUNCHERS) assert.equal(f.run(path, 'a b'), [after, ...group ? [group] : [], 'a b'].join(' '));
  finishExchange(f.home);
  assert.equal(wholeVersion(f.folder('cli')), after);
  f.install('3.0.0');
  assert.equal(f.run(), '3.0.0');
});

test('launchers never exist half written: a failure leaves the old ones, and a setup writes them beside', unix, t => {
  const f = fixture(t); f.install('1.0.0');
  const before = statSync(join(f.ftown, 'bin/ftown-harness')).ino;
  f.install('2.0.0');
  assert.notEqual(statSync(join(f.ftown, 'bin/ftown-harness')).ino, before, 'renamed over the old one, not written into it');
  assert.deepEqual(readdirSync(f.ftown).filter(name => name.endsWith('.tmp')), []);
  assert.equal(statSync(join(f.ftown, 'bin/ftown-harness')).mode & 0o777, 0o755);
});

test('a version that was replaced is kept while no setup ended well: a second attempt puts its own failed one aside', t => {
  const f = fixture(t); f.install('1.0.0'); f.install('2.0.0'); f.install('3.0.0');
  assert.deepEqual(f.folders(), { cli: '3.0.0', previous: '1.0.0', failed: '2.0.0' });
});

const NAMES = ['cli', 'next', 'previous', 'saved', 'failed'] as const, VERSIONS = { cli: '1.0.1', next: '1.0.2', previous: '1.0.3', saved: '1.0.4', failed: '1.0.5' };
/** Every combination of the folders, `n`: not there, `b`: not whole, `w`: whole; each with data that all can read, that none can, and that only one can. */
function combinations(t: TestContext, check: (f: ReturnType<typeof fixture>, states: Record<typeof NAMES[number], string>, reader: string, what: string) => void): void {
  const f = fixture(t); mkdirSync(f.ftown, { recursive: true });
  const known = [...SETUP_MIGRATION_IDS], later = [...known, 'later-v1'];
  let checked = 0;
  for (const reader of ['all', 'none', ...NAMES] as const) {
    writeSetupState({ schema: 1, completedMigrations: reader === 'all' ? known : later }, f.home);
    for (const cli of 'nbw') for (const next of 'nbw') for (const previous of 'nbw') for (const saved of 'nbw') for (const failed of 'nbw') {
      const states = { cli, next, previous, saved, failed };
      for (const name of NAMES) if (states[name] !== 'n') {
        mkdirSync(join(f.folder(name), 'dist'), { recursive: true });
        writeFileSync(join(f.folder(name), 'package.json'), JSON.stringify({ version: VERSIONS[name] }));
        if (states[name] === 'w') writeFileSync(join(f.folder(name), 'dist/ftown-cli.js'), 'x');
        writeFileSync(join(f.folder(name), 'installation.json'), JSON.stringify({ schema: 1, packageVersion: VERSIONS[name], files: ['package.json', 'dist/ftown-cli.js'], migrations: name === reader ? later : known }));
      }
      check(f, states, reader, JSON.stringify({ reader, ...states }));
      for (const name of readdirSync(f.ftown)) if (name.startsWith('cli')) rmSync(join(f.ftown, name), { recursive: true, force: true });
      checked++;
    }
  }
  assert.equal(checked, 7 * 243);
}

test('which folder wins, for every combination, and that the winner is there afterwards', t => combinations(t, (f, states, reader, what) => {
  const before = f.folders(), reads = (name: string) => reader === 'all' || reader === name;
  const good = (['previous', 'saved'] as const).filter(name => states[name] === 'w');
  const winner = states.cli === 'w' || !good.length ? null : [...good, ...(['failed', 'next'] as const).filter(name => states[name] === 'w')].find(reads) ?? good[0];
  assert.equal(finishExchange(f.home), winner && VERSIONS[winner], what);
  const after = f.folders();
  if (!winner) assert.deepEqual(after, before, what);
  else {
    // It has moved, the broken one is put aside, and no other whole version is gone except the one put aside before.
    const expected: Record<string, string> = { ...before, cli: VERSIONS[winner] };
    delete expected[winner];
    if (states.cli === 'b') expected.failed = 'broken';
    assert.deepEqual(after, expected, what);
  }
  assert.equal(finishExchange(f.home), null, 'a second time there is nothing to do');
  assert.deepEqual(readdirSync(f.ftown).filter(name => name.startsWith('cli')).sort(), Object.keys(after).map(name => name === 'cli' ? name : `cli-${name}`).sort(), what);
}));

/** Runs an action and looks at the disk after each single step of it. */
function eachStep(t: TestContext, action: () => void, look: (step: string) => void): void {
  const mocks = (['renameSync', 'rmSync', 'rmdirSync'] as const).map(name => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    return t.mock.method(fs, name, (...args: unknown[]) => { const result = real(...args); look(`${name} ${args.slice(0, 2).filter(arg => typeof arg === 'string').join(' ')}`); return result; });
  });
  syncBuiltinESMExports();
  try { action(); } finally { for (const { mock } of mocks) mock.restore(); syncBuiltinESMExports(); }
}

for (const [what, action] of [
  ['an interrupted exchange is finished', f => { finishExchange(f.home); }],
  ['a setup exchanges the folders', f => { if (existsSync(f.folder('next'))) exchangeRuntime(f.home); }],
  ['a setup empties its folder', f => { freshNext(f.home); }],
  ['a setup cleans up', f => { tidyFolders(['next', 'previous', 'failed', 'broken'], f.home); }],
  ['a bridge is ready', f => { installedIsGood(VERSIONS.cli, f.home); }],
  ['an update goes back', f => { goBack(VERSIONS.saved, f.home); }],
  ['somebody goes back by hand', f => { goBack(undefined, f.home); }],
] satisfies [string, (f: ReturnType<typeof fixture>) => void][]) test(`the last whole version that can read the data never leaves the disk: ${what}`, t => combinations(t, (f, _states, _reader, combination) => {
  const there = () => readdirSync(f.ftown).filter(name => name.startsWith('cli')).some(name => wholeVersion(join(f.ftown, name)) !== null && canRead(join(f.ftown, name), f.home));
  if (!there()) return;
  // Collected, because some of these actions go on after an error.
  const lost: string[] = [];
  eachStep(t, () => action(f), step => { if (!there()) lost.push(step); });
  assert.deepEqual(lost, [], combination);
}));

test('a version is whole by its own list, which may be of another version of ftown', t => {
  const f = fixture(t); f.install('1.0.0');
  const cli = f.folder('cli'), list = join(cli, 'installation.json'), data = JSON.parse(readFileSync(list, 'utf8')) as { files: string[] };
  const save = (value: object) => writeFileSync(list, JSON.stringify(value));
  // An older version does not have a file that this code needs, and a newer one has others.
  rmSync(join(cli, 'dist/runtime-folders.js')); writeFileSync(join(cli, 'dist/later.js'), 'x');
  save({ ...data, files: [...data.files.filter(file => file !== 'dist/runtime-folders.js'), 'dist/later.js'] });
  assert.equal(wholeVersion(cli), '1.0.0');
  save(data); assert.equal(wholeVersion(cli), null, 'a file of its list is missing');
  save({ ...data, files: ['package.json'] }); assert.equal(wholeVersion(cli), null, 'nothing to start');
  for (const path of ['../outside', '/etc/hosts', 'dist//x', 'a\\b']) { save({ ...data, files: ['package.json', 'dist/ftown-cli.js', path] }); assert.equal(wholeVersion(cli), null, path); }
  save({ schema: 1, packageVersion: '1.0.0', files: ['package.json', 'dist/ftown-cli.js'] }); assert.equal(wholeVersion(cli), '1.0.0');
  writeFileSync(join(cli, 'dist/ftown-cli.js'), ''); assert.equal(wholeVersion(cli), null, 'a power cut left only its name');
});

test('nothing is deleted through a link, and what ftown did not put there stays', unix, t => {
  const f = fixture(t); f.install('1.0.0');
  const outside = join(f.root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'mine.txt'), 'mine');
  const said: string[] = [], log = (line: string) => { said.push(line); };
  symlinkSync(outside, f.folder('previous'));
  clearFolder(f.folder('previous'), log);
  assert.equal(readFileSync(join(outside, 'mine.txt'), 'utf8'), 'mine');
  writeFileSync(join(f.folder('cli'), 'notes.txt'), 'mine');
  f.install('2.0.0');
  symlinkSync(outside, join(f.folder('previous'), 'linked'));
  clearFolder(f.folder('previous'), log);
  assert.deepEqual(readdirSync(join(f.ftown, 'cli-previous-kept-2')).sort(), ['linked', 'notes.txt']);
  assert.equal(readFileSync(join(outside, 'mine.txt'), 'utf8'), 'mine');
  assert.equal(said.length, 2);
});

test('a start finishes an interrupted exchange once, and only when nobody else works on it', async t => {
  const f = fixture(t); f.install('1.0.0');
  assert.throws(() => f.install('2.0.0', stop('away')), /stopped/);
  const release = acquireSetupLock(f.home);
  await assert.rejects(entryAfterExchange(f.home, null), /Another ftown setup owns the lock/);
  release();
  const entry = join(f.folder('cli'), 'dist/ftown-cli.js');
  // The launcher took the folder that has another name now.
  assert.equal(await entryAfterExchange(f.home, f.folder('previous')), entry);
  assert.deepEqual(f.folders(), { cli: '1.0.0', next: '2.0.0' });
  assert.equal(await entryAfterExchange(f.home, f.folder('cli')), null, 'no circle');
  // The exchange ended between the launcher and here: the folder will have another name soon.
  f.install('3.0.0');
  assert.equal(await entryAfterExchange(f.home, f.folder('previous')), entry);
  assert.equal(await entryAfterExchange(f.home, f.release('9.0.0')), null, 'npx runs its own files');
});

test('where the folder cannot be renamed, as a disk of its own, its files are replaced one by one', t => {
  const f = fixture(t); f.install('1.0.0');
  const next = f.release('2.0.0'), rename = fs.renameSync, said = t.mock.method(console, 'warn', () => {});
  const refused = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (from === f.folder('cli')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    rename(from, to);
  });
  syncBuiltinESMExports();
  try { installFtownCommandCli(next, f.home); } finally { refused.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(refused.mock.calls.filter(call => call.arguments[0] === f.folder('cli')).length, 1);
  assert.match(String(said.mock.calls[0].arguments), /cannot be renamed/);
  assert.deepEqual(f.folders(), { cli: '2.0.0' });
});

test('a version that cannot read the data is left out while another whole one is there', t => {
  const f = fixture(t); f.install('1.0.0');
  const template = join(f.root, 'template'); fs.renameSync(f.folder('cli'), template);
  const put = (name: RuntimeFolder, version: string, migrations?: string[]) => {
    fs.cpSync(template, f.folder(name), { recursive: true });
    const list = JSON.parse(readFileSync(join(template, 'installation.json'), 'utf8')) as object;
    writeFileSync(join(f.folder(name), 'package.json'), JSON.stringify({ version }));
    writeFileSync(join(f.folder(name), 'installation.json'), JSON.stringify({ ...list, packageVersion: version, migrations }));
  };
  const known = [...SETUP_MIGRATION_IDS], later = [...known, 'later-v1'];
  for (const [folders, state, winner] of [
    [{ previous: known, failed: later, next: later }, { completedMigrations: later }, 'failed'],
    [{ previous: known, saved: later }, { completedMigrations: later }, 'saved'],
    [{ previous: known, next: later }, { completedMigrations: later }, 'next'],
    [{ previous: undefined, next: later }, { completedMigrations: later }, 'next'],
    [{ previous: known, next: later }, { completedMigrations: known }, 'previous'],
    // None of them can: the one that worked last says so when it is started.
    [{ previous: known, next: later }, { completedMigrations: known, startedMigrations: ['later-v1'] }, 'previous'],
    [{ previous: known, failed: known }, { completedMigrations: later }, 'previous'],
    // Neither of these has ever worked.
    [{ next: later, failed: later }, { completedMigrations: later }, null],
  ] as const) {
    writeSetupState({ schema: 1, ...state, completedMigrations: [...state.completedMigrations], ...'startedMigrations' in state && { startedMigrations: [...state.startedMigrations] } }, f.home);
    for (const [name, migrations] of Object.entries(folders)) put(name as RuntimeFolder, `1.0.${name.length}`, migrations && [...migrations]);
    assert.equal(finishExchange(f.home), winner && `1.0.${winner.length}`, JSON.stringify([folders, state]));
    for (const name of ['cli', 'next', 'previous', 'saved', 'failed'] as const) rmSync(f.folder(name), { recursive: true, force: true });
  }
});

test('the list of a version names the migrations it knows', t => {
  const f = fixture(t); f.install('1.0.0');
  assert.deepEqual(JSON.parse(readFileSync(join(f.folder('cli'), 'installation.json'), 'utf8')).migrations, SETUP_MIGRATION_IDS);
});
