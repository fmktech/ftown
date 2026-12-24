import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cp, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MailDeliveryService } from '../mail-delivery.js';
import { MailStore } from '../mail-store.js';
import { bindLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { BridgeSecurityService } from '../security/bridge/security.js';
import { SessionStore } from '../session-store.js';
import { TerminalManager } from '../terminal-manager.js';
import { createSigningKey, digest, installWriter, readWorkspace, revokeWorkspaceMember } from './authority.js';
import { localWorkspaceMember } from './device.js';
import { approveWorkspaceJoin, createWorkspaceInvite } from './enrollment.js';
import { joinNativeWorkspace, nativeLocator, startWorkspaceEnrollmentListener } from './listener.js';
import { startWorkspaceNativeControl } from './native-client-bridge.js';
import { startNativeDashboard } from './native-client-dashboard.js';
import { requestNativeBridge, startNativeClientListener } from './native-client-protocol.js';
import { WorkspaceRuntime } from './runtime.js';
import { isolatedEnv } from '../../../scripts/test-env/real-config-env.mjs';

// Only ends a hung run. The test starts the CLI seven times, one after another: 5 s on an idle machine, 17 s with eight copies on three
// cores, and over 30 s on a busier one.
test('an approved native client reads and controls a strict bridge through the locked local dashboard', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-native-client-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writerDir = join(root, 'writer');
  const clientDir = join(root, 'client');
  const recovery = createSigningKey();
  const workspaceId = digest(Buffer.from(recovery.publicKey, 'base64url'));
  const writer = await localWorkspaceMember(writerDir, workspaceId, { label: 'Test bridge', lan: { host: '127.0.0.1', port: 47641 } });
  installWriter(writerDir, recovery, writer, 'strict');
  await bindLedgerIdentity(writerDir, workspaceId);

  const enrollment = await startWorkspaceEnrollmentListener(writerDir, { host: '127.0.0.1', port: 0 });
  t.after(() => enrollment.close());
  const invite = createWorkspaceInvite(writerDir, { role: 'client' });
  const locator = nativeLocator({ workspaceId, host: '127.0.0.1', port: enrollment.port, fingerprint: writer.certFingerprint! }, invite.inviteId);
  const enrolled = await joinNativeWorkspace(clientDir, locator, invite.secret, { role: 'client', label: 'Test client',
    onPending(comparison, inviteId) { approveWorkspaceJoin(writerDir, inviteId, comparison); },
  });
  const client = enrolled.members.find(member => member.role === 'client');
  assert.ok(client);
  assert.equal(enrolled.policy, 'strict');

  const bridgeId = writer.bridgeId!;
  const workspace = await WorkspaceRuntime.open(writerDir, bridgeId, 'http://localhost');
  const security = new BridgeSecurityService(workspace.identity, bridgeId, writerDir, { workspace, relayUserId: workspaceId });
  t.after(() => security.close());
  const store = new SessionStore(writerDir);
  const mailStore = new MailStore(id => store.sessionDir(id));
  const mail = new MailDeliveryService({ store, mailStore });
  t.after(() => mail.stop());
  const now = new Date().toISOString();
  const session = { id: 'session-1', bridgeId, command: 'test', name: 'Strict test', status: 'running' as const, createdAt: now, updatedAt: now };
  await store.saveSession(session);
  await store.saveSession({ ...session, id: 'session-foreign', bridgeId: 'another-bridge' });
  await store.appendTerminalData(session.id, 'local output');
  const startControl = () => startWorkspaceNativeControl({
    dataDir: writerDir, bridgeId, bridgeEndpointId: writer.id, ready: () => true, policy: security.policy,
    sessionController: { list: () => store.listSessions(), get: id => store.loadSession(id) }, store,
    terminalManager: new TerminalManager(), localApiServer: { acceptSessionMail: (target, body) => mail.acceptMail(target, body) }, port: 0,
  });
  let bridge = await startControl();
  t.after(() => bridge.close());
  const address = { host: bridge.host, port: bridge.port };

  const foreignDir = join(root, 'foreign');
  const foreignRoot = createSigningKey();
  const foreign = await localWorkspaceMember(foreignDir, digest(Buffer.from(foreignRoot.publicKey, 'base64url')));
  installWriter(foreignDir, foreignRoot, foreign, 'strict');
  const impersonator = await startNativeClientListener({ dataDir: foreignDir, bridgeEndpointId: foreign.id, host: '127.0.0.1', port: 0,
    async dispatch() { throw new Error('Unexpected cross-workspace dispatch'); },
  });
  t.after(() => impersonator.close());
  await assert.rejects(requestNativeBridge({ dataDir: clientDir, address: { host: '127.0.0.1', port: impersonator.port },
    operation: { operation: 'sessions' } }), /certificate does not match the enrolled bridge/i);

  const dashboard = await startNativeDashboard(operation => requestNativeBridge({ dataDir: clientDir, address, operation }));
  t.after(() => dashboard.close());
  const origin = new URL(dashboard.url).origin;
  const unlockToken = new URL(dashboard.url).hash.slice('#open='.length);
  const post = (path: string, token: string, body: unknown, requestOrigin = origin) => fetch(origin + path, {
    method: 'POST', headers: { origin: requestOrigin, 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

  const page = await fetch(origin);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.match(await page.text(), /src="\/client.js"/);
  assert.equal((await fetch(origin + '/client.js')).status, 200);
  assert.equal((await fetch(origin + '/api/sessions')).status, 404);
  assert.equal((await post('/control', unlockToken, { operation: 'sessions' })).status, 401);
  assert.equal((await post('/unlock', unlockToken, {}, 'https://different.example')).status, 403);
  const unlock = await post('/unlock', unlockToken, {});
  assert.equal(unlock.status, 200);
  const { authorization } = await unlock.json() as { authorization: string };
  assert.equal((await post('/unlock', unlockToken, {})).status, 401);

  const unsupported = await post('/control', authorization, { operation: 'http', method: 'GET', path: '/api/sessions' });
  assert.equal(unsupported.status, 400);
  const sessions = await post('/control', authorization, { operation: 'sessions' });
  assert.equal(sessions.status, 200);
  assert.deepEqual(await sessions.json(), { operation: 'sessions', sessions: [{ id: 'session-1', name: 'Strict test', status: 'running' }],
    bridgeLabel: 'Test bridge', leaseExpiresAt: enrolled.leaseUntil, totalSessions: 1, offset: 0 });
  const denied = await post('/control', authorization, { operation: 'message', sessionId: 'session-foreign', text: 'wrong bridge' });
  assert.equal(denied.status, 502);
  assert.deepEqual(await denied.json(), { error: 'The requested session is unavailable.' });
  assert.deepEqual(await mailStore.listAll('session-foreign', 0), []);
  const sent = await post('/control', authorization, { operation: 'message', sessionId: 'session-1', text: 'hello over strict TLS' });
  assert.equal(sent.status, 200);
  const { messageId } = await sent.json() as { messageId: string };
  const delivered = await mailStore.listAll(session.id, 0);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].id, messageId);
  assert.equal(delivered[0].from, client.id);
  assert.equal(delivered[0].body, 'hello over strict TLS');
  const screen = await post('/control', authorization, { operation: 'screen', sessionId: 'session-1' });
  assert.equal(screen.status, 200);
  assert.deepEqual((await screen.json() as { lines: string[] }).lines, ['local output']);

  revokeWorkspaceMember(writerDir, client.id, readWorkspace(writerDir)!.head);
  const revoked = await post('/control', authorization, { operation: 'message', sessionId: 'session-1', text: 'after revocation' });
  assert.equal(revoked.status, 502);
  assert.deepEqual(await mailStore.listAll(session.id, 0), delivered);
  await t.test('the writer can open and reopen a strict browser dashboard using one command', async () => {
    const args = ['--import', 'tsx', fileURLToPath(new URL('../ftown-cli.ts', import.meta.url)), 'dashboard', '--data-dir', writerDir];
    const command = promisify(execFile);
    const env = isolatedEnv(writerDir);
    await assert.rejects(command(process.execPath, args, { env }), /Use --enroll-local to approve/);
    async function openLocal(...extra: string[]) {
      const proc = spawn(process.execPath, [...args, ...extra], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const closed = once(proc, 'close');
      let stderr = '';
      proc.stderr.on('data', chunk => { stderr += chunk; });
      try {
        const lines = createInterface({ input: proc.stdout });
        for await (const line of lines) {
          if (!line.startsWith('http://127.0.0.1:')) continue;
          const url = new URL(line);
          const html = await fetch(url.origin);
          assert.equal(html.status, 200);
          assert.match(await html.text(), /src="\/client.js"/);
          const post = (path: string, bearer: string, body: object) => fetch(url.origin + path, {
            method: 'POST', headers: { origin: url.origin, authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          const unlock = await post('/unlock', url.hash.slice('#open='.length), {});
          assert.equal(unlock.status, 200);
          const list = await post('/control', (await unlock.json() as { authorization: string }).authorization, { operation: 'sessions' });
          assert.equal(list.status, 200);
          assert.deepEqual((await list.json() as { sessions: { id: string }[] }).sessions.map(session => session.id), ['session-1']);
          return;
        }
        assert.fail('Dashboard exited before printing a link: ' + stderr);
      } finally {
        proc.kill('SIGTERM');
        await closed;
      }
    }
    const profile = join(writerDir, 'workspace-v3', 'local-dashboard-client');
    const beforeEnrollment = readWorkspace(writerDir)!.head;
    await bridge.close();
    await assert.rejects(command(process.execPath, [...args, '--enroll-local']), /Start the workspace bridge before enrolling/);
    assert.equal(readWorkspace(writerDir)!.head, beforeEnrollment);
    const beforeReceipt = join(root, 'profile-with-keys-only');
    await cp(profile, beforeReceipt, { recursive: true, preserveTimestamps: true });
    bridge = await startControl();
    await openLocal('--enroll-local');
    const approved = readWorkspace(writerDir)!;
    const local = approved.members.find(member => member.role === 'client');
    assert.ok(local);
    // Recreate a client interrupted after writer approval but before its local receipt was committed.
    await rename(profile, join(root, 'profile-with-receipt'));
    await assert.rejects(command(process.execPath, [...args, '--enroll-local']), /Restore the original local dashboard client profile/);
    await rm(profile, { recursive: true });
    await rename(beforeReceipt, profile);
    await openLocal();
    assert.equal(readWorkspace(writerDir)!.head, approved.head);
    revokeWorkspaceMember(writerDir, local.id, approved.head);
    await assert.rejects(command(process.execPath, [...args, '--enroll-local']), /local dashboard client has been revoked/);
    await writeFile(join(writerDir, 'workspace-v3', 'writer-only'), 'writer-only\n', { mode: 0o600 });
    await assert.rejects(command(process.execPath, [...args, '--enroll-local']), /dedicated enrollment writer/);
  });

});
