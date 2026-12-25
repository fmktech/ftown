import '../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runtimeFolder, wholeVersion, type RuntimeFolder } from './runtime-folders.js';
import { acquireSetupLock, readSetupState, SETUP_MIGRATION_IDS, writeSetupState } from './setup-state.js';
import { clearAttempt, readAttempt, writeAttempt } from './update-handoff.js';
import type { PreparedRelease } from './update-runtime-contract.js';
import { backBeforeStart, goBack, prepareWithWayBack, putBackPrevious, readyNow, roomAt, saveInstalled, setupPrevious, UpdateNotBegun, wasTried, type Room } from './way-back.js';

const known = [...SETUP_MIGRATION_IDS], OLD = '1.0.0', NEW = '2.0.0';
function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-back-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.ftown'), { mode: 0o700 });
  const folder = (name: RuntimeFolder) => runtimeFolder(name, home);
  const put = (name: RuntimeFolder, version: string) => {
    const files = { 'package.json': JSON.stringify({ version }), 'dist/ftown-cli.js': version, 'node_modules/a/index.js': 'x' };
    for (const [file, content] of Object.entries(files)) { mkdirSync(dirname(join(folder(name), file)), { recursive: true }); writeFileSync(join(folder(name), file), content); }
    writeFileSync(join(folder(name), 'installation.json'), JSON.stringify({ schema: 1, packageVersion: version, files: Object.keys(files) }));
  };
  const record = (packageVersion?: string, more = {}) => writeSetupState({ schema: 1, ...packageVersion && { packageVersion }, completedMigrations: known, ...more }, home);
  const attempt = (starts?: number) => writeAttempt(home, { schema: 1, version: NEW, from: OLD, at: 'now', ...starts && { starts } });
  const folders = () => Object.fromEntries((['cli', 'next', 'previous', 'saving', 'saved', 'failed'] as const).filter(name => existsSync(folder(name))).map(name => [name, wholeVersion(folder(name))]));
  put('cli', OLD); record(OLD);
  /** The new version is there and never got ready. */
  const updated = () => { put('saved', OLD); put('cli', NEW); record(NEW); attempt(); };
  return { home, folder, put, record, attempt, folders, updated };
}

test('going back is two renames, and the record names no version whose hooks are there', t => {
  const f = fixture(t); f.updated();
  assert.deepEqual(goBack(OLD, f.home), { version: OLD });
  assert.deepEqual([f.folders(), readSetupState(f.home)], [{ cli: OLD, failed: NEW }, { schema: 1, completedMigrations: known }]);
  assert.deepEqual(goBack(OLD, f.home), { version: OLD }, 'when it is there already, nothing is renamed');
  assert.deepEqual(f.folders(), { cli: OLD, failed: NEW });
  assert.equal(goBack(undefined, f.home), 'nothing');
  f.put('previous', OLD); f.put('cli', NEW);
  assert.deepEqual(goBack(OLD, f.home), { version: OLD }, 'the one that the setup replaced is as good');
});

test('data that the saved version does not know is a reason to stay, also when its migration was only begun', t => {
  for (const more of [{ completedMigrations: [...known, 'later-v1'] }, { startedMigrations: ['later-v1'] }, { completedMigrations: known.slice(1) }]) {
    const f = fixture(t); f.updated(); f.record(undefined, more);
    assert.equal(backBeforeStart(false, f.home), false); assert.equal(readAttempt(f.home) !== 'unreadable' && (readAttempt(f.home) as { starts?: number }).starts, undefined);
    assert.equal(goBack(OLD, f.home), 'data');
    assert.deepEqual(f.folders(), { cli: NEW, saved: OLD });
    assert.throws(() => setupPrevious(f.home), /changed data that the saved one cannot read/);
  }
});

test('nothing that cannot be written stops the exchange, and a rename that fails leaves the installed version', t => {
  const f = fixture(t); f.updated();
  const said = t.mock.method(console, 'warn', () => {}), rename = fs.renameSync, write = fs.writeFileSync;
  const replaced = (names: Record<string, unknown>, action: () => void) => {
    const mocks = Object.entries(names).map(([name, value]) => t.mock.method(fs, name as 'renameSync', value as typeof fs.renameSync));
    syncBuiltinESMExports();
    try { action(); } finally { for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); }
  };
  replaced({ renameSync: (from: string, to: string) => { if (from === f.folder('saved')) throw new Error('refused'); rename(from, to); } }, () => assert.throws(() => goBack(OLD, f.home), /refused/));
  assert.deepEqual(f.folders(), { cli: NEW, saved: OLD });
  replaced({ writeFileSync: () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } }, () => assert.deepEqual(goBack(OLD, f.home), { version: OLD }));
  assert.equal(f.folders().cli, OLD);
  assert.match(String(said.mock.calls[0].arguments), /no space/);
  assert.equal(write, fs.writeFileSync);
});

test('an update begins only with a saved version and enough room, and otherwise says why and leaves nothing', async t => {
  const f = fixture(t), prepared = { jobDir: 'x' } as PreparedRelease, MB = 1024 * 1024, steps: string[] = [];
  const begin = (room: Room, download = async () => { steps.push('download'); return prepared; }) => prepareWithWayBack(OLD, download, async () => { steps.push('discard'); }, f.home, room);
  let free = 1_000 * MB;
  assert.equal(await begin(() => ({ disk: 1, free })), prepared);
  assert.deepEqual([steps.splice(0), f.folders()], [['download'], { cli: OLD, saved: OLD }]);
  await assert.rejects(begin(() => ({ disk: 1, free: 70 * MB })), (error: Error) => error instanceof UpdateNotBegun && /needs 81 MB, 70 MB are free/.test(error.message));
  await assert.rejects(begin(path => path === f.home ? { disk: 2, free: 1 * MB } : { disk: 1, free }), /needs 17 MB, 1 MB are free/, 'the home on a disk of its own');
  assert.deepEqual(steps.splice(0), []);
  await assert.rejects(begin(() => ({ disk: 1, free }), async () => { free = 0; return prepared; }), /Not enough free space/, 'the download took it');
  assert.deepEqual(steps.splice(0), ['discard']);
  rmSync(join(f.folder('cli'), 'node_modules/a/index.js'));
  await assert.rejects(begin(() => ({ disk: 1, free: 1_000 * MB })), /not a whole 1\.0\.0.*setup --repair/);
  await assert.rejects(saveInstalled(OLD, f.home), UpdateNotBegun);
  assert.deepEqual(f.folders(), { cli: null, saved: OLD }, 'the good copy is kept until there is another one');
  f.put('cli', OLD); f.record(OLD, { startedMigrations: ['later-v1'] });
  await assert.rejects(begin(() => ({ disk: 1, free: 1_000 * MB })), UpdateNotBegun);
});

test('a start with nobody there tries the new version once more and then goes back; at a terminal it only tells', t => {
  const f = fixture(t), said: string[] = [], start = (person = false) => backBeforeStart(person, f.home, line => said.push(line));
  assert.equal(start(), false);
  f.updated();
  assert.equal(start(true), false);
  assert.match(said.pop()!, /2\.0\.0 was installed by an update and has not been ready yet.*ftown setup --previous/);
  assert.deepEqual([start(), f.folders().cli], [false, NEW]);
  const release = acquireSetupLock(f.home);
  assert.equal(start(), false, 'somebody else works here: this start is tried all the same');
  release(); said.length = 0;
  assert.deepEqual([start(), f.folders(), said], [true, { cli: OLD, failed: NEW }, ['ftown: 2.0.0 did not get ready, so 1.0.0 is installed again.']]);
  assert.deepEqual([start(), wasTried(NEW, f.home), wasTried('3.0.0', f.home)], [false, true, false]);
  // It is ready after all, for example after a setup by hand.
  readyNow(OLD, f.home); assert.equal(wasTried(NEW, f.home), true);
  f.put('previous', '0.9.0'); readyNow(NEW, f.home); assert.equal(f.folders().previous, '0.9.0', 'another version is installed');
  assert.equal(wasTried(NEW, f.home), false);
  readyNow(OLD, f.home); assert.equal(f.folders().previous, undefined);
  writeFileSync(join(f.home, '.ftown/update-attempt.json'), '{', { mode: 0o600 });
  assert.deepEqual([wasTried('3.0.0', f.home), start()], [true, false], 'a mark that nobody can read: no automatic update');
  readyNow(OLD, f.home); assert.equal(readAttempt(f.home), null);
});

for (const [where, linked, mode] of [['a home that is reached through a link', true, 0o700], ['a ~/.ftown with other rights', false, 0o755], ['both', true, 0o775]] as const) {
  test(`${where}: a start and a setup by hand go back like anywhere else`, t => {
    const f = fixture(t), outer = mkdtempSync(join(tmpdir(), 'ftown-link-')), home = linked ? join(outer, 'home') : f.home;
    t.after(() => rmSync(outer, { recursive: true, force: true }));
    if (linked) symlinkSync(f.home, home);
    f.updated(); chmodSync(join(f.home, '.ftown'), mode);
    const said: string[] = [], say = (line: string) => { said.push(line); };
    assert.equal(backBeforeStart(false, home, say), false, 'one more chance');
    assert.equal(backBeforeStart(false, home, say), true);
    assert.deepEqual(said, [`ftown: ${NEW} did not get ready, so ${OLD} is installed again.`]);
    assert.deepEqual(f.folders(), { cli: OLD, failed: NEW });
    rmSync(f.folder('failed'), { recursive: true }); f.put('saved', OLD); f.put('cli', NEW); f.record(NEW); clearAttempt(home);
    assert.equal(setupPrevious(home, say), OLD); assert.equal(wasTried(NEW, home), true); assert.equal(said.length, 1);
    assert.equal(statSync(join(home, '.ftown/update-attempt.json')).mode & 0o777, 0o600);
    readyNow(NEW, home); assert.equal(readAttempt(home), null);
  });
}

test('by hand the version is back also when it cannot be noted that the other one was tried, and that is said', t => {
  const f = fixture(t); f.updated(); clearAttempt(f.home); mkdirSync(join(f.home, '.ftown/update-attempt.json'));
  const said: string[] = [];
  assert.equal(setupPrevious(f.home, line => { said.push(line); }), OLD);
  assert.equal(said.length, 1); assert.match(said[0], /2\.0\.0 could not be marked as tried, so an automatic update can install it again/);
});

test('the room is that of the disk where a link leads', t => {
  const f = fixture(t), link = join(f.home, 'link'); symlinkSync('/dev', link);
  assert.notEqual(statSync('/dev').dev, statSync(f.home).dev);
  assert.equal(roomAt(link).disk, statSync('/dev').dev);
});

test('by hand the version before comes back, run by its own code, and is not replaced again by itself', async t => {
  const f = fixture(t), ran: string[][] = [], again = async (entry: string, argv: string[]) => { ran.push([entry, ...argv]); return 0; };
  t.mock.method(console, 'log', () => {}); const errors = t.mock.method(console, 'error', () => {});
  assert.equal(await putBackPrevious(['--previous'], again, f.home, f.folder('cli')), 1);
  assert.match(String(errors.mock.calls[0].arguments), /No other version is saved here/);
  f.updated(); clearAttempt(f.home);
  assert.equal(await putBackPrevious(['--previous'], again, f.home, f.folder('cli')), 0);
  assert.deepEqual(ran, [[join(f.folder('saved'), 'dist/ftown-cli.js'), 'setup', '--previous']]);
  assert.equal(await putBackPrevious(['--previous'], again, f.home, f.folder('saved')), 0);
  assert.deepEqual([f.folders(), wasTried(NEW, f.home), readFileSync(join(f.folder('cli'), 'dist/ftown-cli.js'), 'utf8')], [{ cli: OLD, failed: NEW }, true, OLD]);
  assert.equal(await putBackPrevious(['--previous', '--repair'], again, f.home, null), 1);
});
