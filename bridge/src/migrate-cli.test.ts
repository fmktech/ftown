import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runFtown } from './ftown-cli.js';
import { acquireReadyWorkspaceBridgeInstance } from './workspace/cutover.js';
import { SessionStore } from './session-store.js';
import { isolatedEnv } from '../../scripts/test-env/real-config-env.mjs';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ftown-import-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = join(root, '.ftown-backup');
  const data = join(old, 'data');
  const destination = join(root, 'new-bridge');
  for (const [dir, id] of [[data, 'air-before'], [destination, 'air-now']]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'bridge-id'), id);
  }
  function session(dir: string, id: string, fields = {}) {
    const folder = join(dir, 'sessions', id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'session.json'), JSON.stringify({ id, name: id, command: 'sh', status: 'running',
      createdAt: '2026-01-01', updatedAt: '2026-01-02', bridgeId: dir === data ? 'air-before' : 'air-now', ...fields }));
    return folder;
  }
  const run = (...flags: string[]) => runFtown(['migrate', '--from', old, '--data-dir', destination, ...flags]);
  return { old, data, destination, session, run };
}

test('import a renamed .ftown home without replacing current sessions, tombstones or enrollment', async t => {
  const { old, data, destination, session, run } = fixture(t);
  const child = session(data, 'child', { parentSessionId: 'parent', parentBridgeId: 'air-before' });
  session(data, 'parent', { parentBridgeId: 'studio' });
  session(data, 'existing', { name: 'old name' }); session(destination, 'existing', { name: 'new name' });
  session(data, 'removed');
  writeFileSync(join(data, 'sessions', '.DS_Store'), '');
  writeFileSync(join(child, 'terminal.log'), 'old terminal');
  writeFileSync(join(child, 'inbox.jsonl'), JSON.stringify({ discussion: { homeBridgeId: 'air-before' }, body: 'air-before' }) + '\n');
  const tombstone = { status: 'completed', removedAt: '2026-01-02', id: 'removed', bridgeId: 'air-now' };
  writeFileSync(join(destination, 'archive.jsonl'), JSON.stringify(tombstone) + '\n');
  writeFileSync(join(data, 'archive.jsonl'), ['before', 'after'].map(name =>
    JSON.stringify({ ...tombstone, id: 'old-archive', bridgeId: 'air-before', name })).join('\n') + '\n{truncated');
  writeFileSync(join(old, 'session-registry.json'), JSON.stringify({ byConversation: { old: 'child' }, byWorkspace: { '/shared': 'parent' } }));
  writeFileSync(join(destination, 'session-registry.json'), JSON.stringify({ byWorkspace: { '/shared': 'existing' } }));
  for (const [dir, value] of [[data, 'original'], [destination, 'new']]) {
    mkdirSync(join(dir, 'security'));
    writeFileSync(join(dir, 'security', 'identity'), value);
  }
  assert.equal(await run('--dry-run'), 0);
  assert.equal(existsSync(join(destination, 'sessions', 'child')), false);
  assert.equal(await run(), 0);
  const store = new SessionStore(destination);
  assert.deepEqual((await store.listSessions()).map(s => s.id).sort(), ['child', 'existing', 'parent']);
  assert.equal((await store.loadSession('child'))?.parentBridgeId, 'air-now');
  assert.equal((await store.loadSession('parent'))?.parentBridgeId, 'studio');
  assert.equal((await store.loadSession('child'))?.status, 'running');
  assert.equal((await store.loadSession('child'))?.bridgeId, 'air-now');
  assert.equal((await store.loadSession('existing'))?.name, 'new name');
  assert.equal(readFileSync(join(destination, 'sessions/child/terminal.log'), 'utf8'), 'old terminal');
  assert.deepEqual(JSON.parse(readFileSync(join(destination, 'sessions/child/inbox.jsonl'), 'utf8')),
    { discussion: { homeBridgeId: 'air-now' }, body: 'air-before' });
  assert.deepEqual(JSON.parse(readFileSync(join(destination, 'session-registry.json'), 'utf8')),
    { byWorkspace: { '/shared': 'existing' }, byConversation: { old: 'child' } });
  assert.equal(readFileSync(join(destination, 'security/identity'), 'utf8'), 'new');
  assert.equal(readFileSync(join(destination, 'bridge-id'), 'utf8'), 'air-now');
  assert.equal((await new SessionStore(data).loadSession('child'))?.bridgeId, 'air-before');
  assert.equal(await run(), 0);
  assert.deepEqual((await store.listArchived()).map(s => [s.id, s.bridgeId, s.name]),
    [['removed', 'air-now', undefined], ['old-archive', 'air-now', 'before'], ['old-archive', 'air-now', 'after']]);
});

test('imports a home nested in a backup container and preserves its registry', async t => {
  const { old, data, session, destination, run } = fixture(t);
  session(data, 'worker');
  writeFileSync(join(old, 'session-registry.json'), JSON.stringify({ byConversation: { resume: 'worker' } }));
  const container = old + '-wrapper';
  mkdirSync(container);
  renameSync(old, join(container, '.ftown'));
  renameSync(container, old);
  assert.equal(await run(), 0);
  assert.equal((await new SessionStore(destination).loadSession('worker'))?.bridgeId, 'air-now');
  assert.equal(JSON.parse(readFileSync(join(destination, 'session-registry.json'), 'utf8')).byConversation.resume, 'worker');
});

test('identifies the missing side and asks for a specific source when a container holds several backups', async t => {
  const { data, destination, old, run } = fixture(t);
  rmSync(join(data, 'bridge-id'));
  await assert.rejects(run(), /No source bridge identity/);
  for (const dir of [join(old, '.ftown', 'data'), join(old, 'data-loop-demo')]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'bridge-id'), 'backup');
  }
  await assert.rejects(run(), error => {
    assert.ok(error instanceof Error);
    const choices = error.message.split('\n').slice(1);
    assert.deepEqual(choices.map(path => realpathSync(path)), [realpathSync(join(old, '.ftown')), realpathSync(join(old, 'data-loop-demo'))]);
    return true;
  });
  rmSync(join(destination, 'bridge-id'));
  await assert.rejects(runFtown(['migrate', '--from', join(old, '.ftown'), '--data-dir', destination]), /No bridge identity in destination/);
  assert.equal(existsSync(join(destination, 'sessions')), false);
});

test('a running bridge or invalid source prevents publishing any imported sessions', async t => {
  const { destination, data, run, session } = fixture(t);
  session(data, 'one');
  for (const dir of [destination, data]) {
    const lock = await acquireReadyWorkspaceBridgeInstance(dir);
    try { await assert.rejects(run(), /already running/); } finally { lock.close(); }
  }
  writeFileSync(join(session(data, 'two'), 'session.json'), '{broken');
  await assert.rejects(run());
  assert.equal(existsSync(join(destination, 'sessions')), false);
});

test('after a process exits during publication, startup waits for the same import to finish', async t => {
  const { old, destination, data, run, session } = fixture(t);
  session(data, 'first'); session(data, 'second');
  const { spawnSync } = await import('node:child_process');
  const worker = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const [old, target, entry] = process.argv.slice(1);
    const firstSession = join(fs.realpathSync(target), 'sessions', 'first');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === firstSession) process.exit(79);
    };
    syncBuiltinESMExports();
    const { runFtown } = await import(entry);
    await runFtown(['migrate', '--from', old, '--data-dir', target]);
  `, old, destination, new URL('./ftown-cli.ts', import.meta.url).href], { encoding: 'utf8', env: isolatedEnv(destination) });
  assert.equal(worker.status, 79, worker.stderr);
  assert.equal(existsSync(join(destination, 'sessions/first/session.json')), true);
  await assert.rejects(acquireReadyWorkspaceBridgeInstance(destination), /migration is interrupted/);
  assert.equal(await run(), 0);
  const lock = await acquireReadyWorkspaceBridgeInstance(destination);
  try { assert.equal((await new SessionStore(destination).listSessions()).length, 2); }
  finally { lock.close(); }
});

test('migrate brings the old accounts.json along without overwriting an existing one', async t => {
  const { old, destination, run } = fixture(t);
  const { resolveFtownHome } = await import('./ftown-home.js');
  const home = resolveFtownHome(destination);
  const registry = { version: 1, accounts: [{ id: 'vitalsigns', harness: 'claude', label: 'vs', configDir: '/Users/me/.claude-vitalsigns' }] };
  writeFileSync(join(old, 'accounts.json'), JSON.stringify(registry));
  t.after(() => rmSync(join(home, 'accounts.json'), { force: true }));
  assert.equal(await run('--dry-run'), 0);
  assert.equal(existsSync(join(home, 'accounts.json')), false);
  assert.equal(await run(), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'accounts.json'), 'utf8')), registry);
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ version: 1, accounts: [] }));
  assert.equal(await run(), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'accounts.json'), 'utf8')).accounts, []);
});

test('migrate skips an invalid old accounts.json', async t => {
  const { old, destination, run } = fixture(t);
  const { resolveFtownHome } = await import('./ftown-home.js');
  const home = resolveFtownHome(destination);
  writeFileSync(join(old, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ id: 'x', harness: 'claude', configDir: '~/.claude-x' }] }));
  assert.equal(await run(), 0);
  assert.equal(existsSync(join(home, 'accounts.json')), false);
});
