import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runSetupMigrations } from './setup-migrations.js';
import { readSetupState, SETUP_MIGRATION_IDS, writeSetupState } from './setup-state.js';
import { supportedProjectVersion } from './project-board-store.js';
import { LEDGER_VERSION } from './workspace/authority.js';

test('stable migration IDs run once across package versions; repair deliberately repeats', () => {
  const home = mkdtempSync(join(tmpdir(), 'ftown-migrate-')); let runs = 0;
  try {
    const migrations = [{ id: 'owned-assets-v1', run: () => { runs++; } }];
    assert.deepEqual(runSetupMigrations(false, migrations, home), ['owned-assets-v1']);
    writeSetupState({ ...readSetupState(home), packageVersion: 'next-version' }, home);
    assert.deepEqual(runSetupMigrations(false, migrations, home), []);
    assert.equal(runs, 1);
    assert.deepEqual(runSetupMigrations(true, migrations, home), ['owned-assets-v1']); assert.equal(runs, 2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('failure records only successful predecessors and retry resumes pending cleanup', () => {
  const home = mkdtempSync(join(tmpdir(), 'ftown-migrate-retry-')); let fail = true; const calls: string[] = [];
  try {
    const migrations = [{ id: 'first', run: () => { calls.push('first'); } }, { id: 'second', run: () => { calls.push('second'); if (fail) throw new Error('filesystem failure'); } }];
    assert.throws(() => runSetupMigrations(false, migrations, home), /filesystem failure/);
    assert.deepEqual(readSetupState(home).completedMigrations, ['first']);
    assert.equal(readSetupState(home).packageVersion, undefined);
    fail = false; runSetupMigrations(false, migrations, home);
    assert.deepEqual(calls, ['first', 'second', 'second']);
    assert.deepEqual(readSetupState(home).completedMigrations, ['first', 'second']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a migration is on record from its beginning, and leaves only its own mark', () => {
  const home = mkdtempSync(join(tmpdir(), 'ftown-migrate-begun-')); let fail = true;
  try {
    const seen: unknown[] = [], migrations = [{ id: 'first', run: () => { seen.push(readSetupState(home)); if (fail) throw new Error('killed'); } }];
    writeSetupState({ schema: 1, completedMigrations: [], startedMigrations: ['of-another-version'] }, home);
    assert.throws(() => runSetupMigrations(false, migrations, home), /killed/);
    const begun = { schema: 1, completedMigrations: [], startedMigrations: ['of-another-version', 'first'] };
    assert.deepEqual([seen, readSetupState(home)], [[begun], begun]);
    fail = false; runSetupMigrations(false, migrations, home);
    assert.deepEqual(readSetupState(home), { schema: 1, completedMigrations: ['first'], startedMigrations: ['of-another-version'] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

/**
 * An older version starts on what a newer one left when it knows every migration, so a format it cannot read needs an id.
 * Raising a number here: add the id to SETUP_MIGRATION_IDS and setup-migrations.ts, and a line below; never change a line that is there.
 */
const FORMATS = [
  // The board went to 4 without an id, before this test.
  { migrations: 4, board: 4, ledgerFile: 3, workspaceLedger: 4 },
];
test('a stored format goes up only together with a migration id', () => {
  const ledgerFile = Number(/^const FILE_VERSION = (\d+);$/m.exec(readFileSync(new URL('./security/bridge/ledger-store.ts', import.meta.url), 'utf8'))?.[1]);
  assert.deepEqual({ migrations: SETUP_MIGRATION_IDS.length, board: supportedProjectVersion, ledgerFile, workspaceLedger: LEDGER_VERSION }, FORMATS.at(-1));
  FORMATS.slice(1).forEach((line, index) => {
    const { migrations, ...formats } = line, { migrations: before, ...old } = FORMATS[index];
    if (JSON.stringify(formats) !== JSON.stringify(old)) assert.ok(migrations > before, `line ${index + 2} raises a format without a migration id`);
  });
});
