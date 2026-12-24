import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LoopbackPeerServer } from '../direct-transport/loopback-server.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { bindLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { BridgeSecurityService } from '../security/bridge/security.js';
import { createSigningKey, digest, installWriter } from './authority.js';
import { startWorkspaceBrowserGateway } from './browser-gateway.js';
import { localWorkspaceMember } from './device.js';
import { WorkspaceRuntime } from './runtime.js';

async function writer(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-workspace-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = createSigningKey(), workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const member = await localWorkspaceMember(dir, workspaceId, { lan: { host: '127.0.0.1', port: 47641 } });
  installWriter(dir, root, member, 'standard');
  await bindLedgerIdentity(dir, workspaceId);
  return { dir, workspaceId, bridgeId: member.bridgeId!, workspace: await WorkspaceRuntime.open(dir, member.bridgeId!, 'https://workspace.example') };
}

async function accepts(port: number): Promise<boolean> {
  const socket = connect({ host: '127.0.0.1', port });
  try { await once(socket, 'connect'); return true; } catch { return false; } finally { socket.destroy(); }
}

test('a workspace names its enrollment port only while it listens there', { timeout: 30_000 }, async t => {
  const { workspace } = await writer(t);
  const configured = process.env.FTOWN_WORKSPACE_ENROLLMENT_PORT;
  process.env.FTOWN_WORKSPACE_ENROLLMENT_PORT = '0';
  t.after(() => { if (configured === undefined) delete process.env.FTOWN_WORKSPACE_ENROLLMENT_PORT; else process.env.FTOWN_WORKSPACE_ENROLLMENT_PORT = configured; });
  assert.equal(workspace.enrollmentPort, undefined);
  const stop = await workspace.listen(() => {});
  t.after(stop);
  const port = workspace.enrollmentPort;
  assert.ok(port, 'the bound port, not the configured 0');
  assert.equal(await accepts(port), true);
  stop();
  assert.equal(workspace.enrollmentPort, undefined);
});

test('the browser gateway returns the port it is bound to', { timeout: 30_000 }, async t => {
  const { dir, workspaceId, bridgeId, workspace } = await writer(t);
  const { cert, key } = loadPeerPqIdentity(dir)!;
  const certPath = join(dir, 'gateway.crt'), keyPath = join(dir, 'gateway.key');
  await writeFile(certPath, cert);
  await writeFile(keyPath, key, { mode: 0o600 });
  const security = new BridgeSecurityService(workspace.identity, bridgeId, dir, { workspace, relayUserId: workspaceId });
  t.after(() => security.close());
  const terminal = new LoopbackPeerServer({ security, bridgeId, nonce: 'nonce', onInput() {}, onResize() {}, onAttach() {} });
  assert.equal(await startWorkspaceBrowserGateway(workspace, 1, terminal, {}), undefined);
  const gateway = await startWorkspaceBrowserGateway(workspace, 1, terminal, { FTOWN_WORKSPACE_BROWSER_ORIGIN: 'https://gateway.example:0',
    FTOWN_WORKSPACE_BROWSER_BIND: '127.0.0.1', FTOWN_WORKSPACE_BROWSER_CERT: certPath, FTOWN_WORKSPACE_BROWSER_KEY: keyPath });
  assert.ok(gateway);
  t.after(() => gateway.close());
  assert.equal(await accepts(gateway.port), true);
});
