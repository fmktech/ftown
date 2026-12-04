// Run against a compiled bridge under the pinned release runtime. The client subprocesses get no system tools.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bindLedgerIdentity } from '../../bridge/dist/security/bridge/ledger-identity.js';
import { createSigningKey, digest, installWriter } from '../../bridge/dist/workspace/authority.js';
import { localWorkspaceMember } from '../../bridge/dist/workspace/device.js';
import { approveWorkspaceJoin, createWorkspaceInvite } from '../../bridge/dist/workspace/enrollment.js';
import { nativeLocator, startWorkspaceEnrollmentListener } from '../../bridge/dist/workspace/listener.js';
import { startNativeClientListener } from '../../bridge/dist/workspace/native-client-protocol.js';

const run = promisify(execFile);
const tools = dirname(fileURLToPath(import.meta.url));
const tool = (name, ...args) => run(process.execPath, [join(tools, name + '-native-client.mjs'), ...args]);
function childCommand(t, binary, args, options) {
  const process = spawn(binary, args, { ...options, stdio: 'pipe' });
  t.after(() => process.kill());
  const closed = new Promise((resolve, reject) => { process.once('error', reject); process.once('close', resolve); });
  const lines = createInterface({ input: process.stdout });
  let error = '';
  process.stderr.on('data', chunk => { error += chunk; });
  return { process, closed, async waitFor(pattern) {
    for await (const line of lines) {
      const match = pattern.exec(line);
      if (match) return match;
    }
    throw new Error('Installed client exited before it was ready. ' + error);
  } };
}

test('two offline builds agree and the signed installation enrolls and opens a strict workspace dashboard', { timeout: 120_000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'ftown-native-release-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const name = 'ftown-native-' + process.platform + '-' + process.arch + '-r1';
  const artifact = join(scratch, 'first', name);
  await tool('build', '1', join(scratch, 'first'));
  await tool('build', '1', join(scratch, 'second'));
  assert.deepEqual(await readFile(artifact + '.json'), await readFile(join(scratch, 'second', name + '.json')));

  const key = generateKeyPairSync('ml-dsa-87');
  const pin = createHash('sha256').update(key.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const privateKey = join(scratch, 'release-private.pem');
  const publicKey = join(scratch, 'release.pem');
  await writeFile(privateKey, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await writeFile(publicKey, key.publicKey.export({ type: 'spki', format: 'pem' }));
  await tool('sign', privateKey, artifact + '.json', artifact + '.sig');
  const install = join(scratch, 'installed');
  await tool('install', install, publicKey, pin, '1', artifact + '.json', artifact + '.sig', artifact);
  const binary = join(install, 'ftown');
  const isolated = { cwd: scratch, env: { HOME: scratch, PATH: join(scratch, 'empty-path') } };
  assert.match((await run(binary, ['--licenses'], { ...isolated, maxBuffer: 4 * 1024 * 1024 })).stdout, /Node.js and its bundled dependencies/);

  const writerDir = join(scratch, 'writer');
  const root = createSigningKey();
  const workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const writer = await localWorkspaceMember(writerDir, workspaceId, { label: 'Release smoke bridge' });
  installWriter(writerDir, root, writer, 'strict');
  await bindLedgerIdentity(writerDir, workspaceId);
  const enrollment = await startWorkspaceEnrollmentListener(writerDir, { host: '127.0.0.1', port: 0 });
  t.after(() => enrollment.close());
  const invite = createWorkspaceInvite(writerDir, { role: 'client' });
  const locator = nativeLocator({ workspaceId, host: '127.0.0.1', port: enrollment.port, fingerprint: writer.certFingerprint }, invite.inviteId);
  const profile = ['--data-dir', join(scratch, 'profile')];
  const enrolling = childCommand(t, binary, ['client', 'enroll', locator, ...profile, '--label', 'Packaged client', '--secret-stdin'], isolated);
  enrolling.process.stdin.end(invite.secret + '\n');
  const [, comparison] = await enrolling.waitFor(/^Compare (\S+) on both devices\./);
  approveWorkspaceJoin(writerDir, invite.inviteId, comparison);
  assert.equal(await enrolling.closed, 0);
  const status = JSON.parse((await run(binary, ['client', 'status', ...profile], isolated)).stdout);
  assert.equal(status.workspaceId, workspaceId);
  assert.equal(status.policy, 'strict');

  const control = await startNativeClientListener({ dataDir: writerDir, bridgeEndpointId: writer.id, host: '127.0.0.1', port: 0,
    async dispatch(member, operation) {
      assert.equal(member.id, status.endpointId);
      assert.equal(operation.operation, 'sessions');
      return { operation: 'sessions', offset: 0, totalSessions: 1, sessions: [{ id: 'current', name: 'Installed client', status: 'running' }] };
    } });
  t.after(() => control.close());
  const dashboard = childCommand(t, binary, ['client', 'dashboard', ...profile, '--target', '127.0.0.1:' + control.port], isolated);
  const [opened] = await dashboard.waitFor(/^http:\/\/127\.0\.0\.1:\d+\/#open=\S+$/);
  const { origin, hash } = new URL(opened);
  assert.match(await (await fetch(origin)).text(), /src="\/client.js"/);
  assert.equal((await fetch(origin + '/client.js')).status, 200);
  const post = (path, auth, body) => fetch(origin + path, { method: 'POST', headers: {
    origin, 'content-type': 'application/json', authorization: 'Bearer ' + auth }, body: JSON.stringify(body) });
  const unlock = await post('/unlock', hash.slice('#open='.length), {});
  assert.equal(unlock.status, 200);
  const result = await post('/control', (await unlock.json()).authorization, { operation: 'sessions' });
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).sessions, [{ id: 'current', name: 'Installed client', status: 'running' }]);
  dashboard.process.kill();
  assert.equal(await dashboard.closed, 0);
});
