import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { initializeWorkspace, recoverWorkspace } from './device.js';
import {
  current,
  exportWorkspaceState,
  readWorkspace,
  requireWorkspaceMember,
  transaction,
  put,
} from './authority.js';
import { continuityPath } from './continuity.js';
import { acquireReadyWorkspaceBridgeInstance } from './cutover.js';
import { approveWorkspaceJoin, createWorkspaceInvite } from './enrollment.js';
import { nativeLocator, startWorkspaceEnrollmentListener } from './listener.js';
import { stageWorkspaceReenrollment, commitWorkspaceReenrollment } from './reenroll.js';

test('a retired bridge resumes reviewed replacement after interrupted activation with its application data and continuity intact', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ftown-reenroll-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'retired'),
    writer = join(base, 'successor'),
    kit = join(base, 'kit');
  const passphrase = 'disposable workspace passphrase';
  const initial = await initializeWorkspace(dir, kit, passphrase, 'strict', {});
  const oldId = initial.writerId;
  const bridgeId = initial.members[0].bridgeId!;
  const trust = join(dir, 'workspace-v3', 'trust.sqlite');
  const app = join(dir, 'session-fixture.json');
  writeFileSync(app, JSON.stringify({ bridgeId, project: 'my project', status: 'running' }));
  const originalApp = readFileSync(app);
  const databaseInodes = [trust, continuityPath(dir)].map((path) => statSync(path).ino);
  const recovered = await recoverWorkspace(writer, kit, passphrase, exportWorkspaceState(dir), {});
  const checkpoint = exportWorkspaceState(writer);
  const invite = createWorkspaceInvite(writer, { role: 'bridge' });
  const listener = await startWorkspaceEnrollmentListener(writer, { host: '127.0.0.1', port: 0 });
  t.after(() => listener.close());
  const locator = nativeLocator(
    {
      host: '127.0.0.1',
      port: listener.port,
      workspaceId: initial.workspaceId,
      fingerprint: invite.writer.certFingerprint!,
    },
    invite.inviteId,
  );
  const expected = { workspaceId: recovered.workspaceId, head: recovered.head };
  await assert.rejects(
    stageWorkspaceReenrollment(
      dir,
      locator,
      checkpoint,
      { ...expected, head: initial.head },
      async () => invite.secret,
    ),
    /reviewed recovery/,
  );
  assert.equal(requireWorkspaceMember(dir, oldId).id, oldId);
  const staged = await stageWorkspaceReenrollment(
    dir,
    locator,
    checkpoint,
    expected,
    async () => invite.secret,
    {
      onPending(code, id) {
        approveWorkspaceJoin(writer, id, code);
      },
    },
  );
  assert.throws(() => requireWorkspaceMember(dir, oldId), /revoked/);
  assert.equal((await readLedgerIdentity(dir))!.endpointId, oldId);
  assert.notEqual(staged.newId, oldId);
  assert.equal(staged.bridgeId, bridgeId);
  await assert.rejects(commitWorkspaceReenrollment(dir, initial.head));
  assert.deepEqual(readFileSync(app), originalApp);
  const db = new DatabaseSync(trust);
  db.exec(
    "CREATE TRIGGER interrupt_activation BEFORE INSERT ON settings WHEN NEW.k = 'upstream' BEGIN SELECT RAISE(ABORT, 'unavailable upstream store'); END",
  );
  await assert.rejects(commitWorkspaceReenrollment(dir, staged.approval), /unavailable upstream store/);
  assert.equal((await readLedgerIdentity(dir))!.endpointId, staged.newId);
  await assert.rejects(acquireReadyWorkspaceBridgeInstance(dir), /re-enrollment is interrupted/);
  db.exec('DROP TRIGGER interrupt_activation');
  db.close();
  const committed = await commitWorkspaceReenrollment(dir, staged.approval);
  assert.equal(committed.endpoint, staged.newId);
  assert.deepEqual(await commitWorkspaceReenrollment(dir, staged.approval), committed);
  (await acquireReadyWorkspaceBridgeInstance(dir)).close();
  assert.deepEqual(
    [trust, continuityPath(dir)].map((path) => statSync(path).ino),
    databaseInodes,
  );
  assert.deepEqual(readFileSync(app), originalApp);
  assert.equal(requireWorkspaceMember(dir, staged.newId).bridgeId, bridgeId);
  assert.throws(() => requireWorkspaceMember(dir, oldId), /revoked/);
  assert.equal(readWorkspace(dir)?.generation, recovered.generation);
});
test('oversized checkpoint writes leave the persisted writer head intact', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-roster-cap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = await initializeWorkspace(
    dir,
    join(dir, 'kit'),
    'disposable capacity passphrase',
    'strict',
    {},
  );
  assert.throws(
    () =>
      transaction(dir, (db) => {
        const b = current(db);
        // A wire payload above the cap is rejected before parsing and before the guard advances.
        b.rootPublicKey = 'a'.repeat(32 * 1024 * 1024);
        put(db, 'bundle', b);
      }),
    /transport limit/,
  );
  assert.equal(exportWorkspaceState(dir).lease.body.head, workspace.head);
});
