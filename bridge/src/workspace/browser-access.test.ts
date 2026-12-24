import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalApiServer } from '../local-api-server.js';
import { generateEndpoint, open, seal } from '../security/crypto.js';
import { bindLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { BridgeSecurityService } from '../security/bridge/security.js';
import { createSoftPasskey } from '../security/ledger/testing.js';
import { append, createSigningKey, digest, exportWorkspaceState, importWorkspaceState, installWriter, readWorkspace, transaction, type WorkspacePolicy } from './authority.js';
import { approveWorkspaceJoin } from './enrollment.js';
import { WorkspaceBrowserAccess } from './browser-access.js';
import { parseWorkspaceBrowserLink, type WorkspaceBrowserDirectory } from './browser-invitation.js';
import { openWorkspaceMessage, sealWorkspaceMessage } from './browser-exchange.js';
import { localWorkspaceMember } from './device.js';
import { WorkspaceRuntime } from './runtime.js';
import { isolatedEnv } from '../../../scripts/test-env/real-config-env.mjs';

const origin = 'https://workspace.example';
const rpId = 'workspace.example';
const bridgeId = 'writer';
const unsupported = Number(process.versions.node.split('.')[0]) < 24;
for (const policy of ['standard', 'strict'] as WorkspacePolicy[]) {
  test(policy === 'standard' ? 'standard browser enrolls, learns another gateway, and unlocks there with the writer stopped'
    : 'strict workspace refuses browser enrollment and unlock', { skip: unsupported }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'ftown-standard-browser-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = createSigningKey();
    const workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
    const bridge = await generateEndpoint(workspaceId, 'bridge');
    const browser = await generateEndpoint(workspaceId, 'browser');
    const passkey = await createSoftPasskey({ origin, rpId });
    installWriter(dir, root, { role: 'bridge', id: bridge.endpoint.id, bridgeId, label: 'Bridge',
      endpoint: bridge.endpoint, publicKey: createSigningKey().publicKey, authPublicKey: (await createSoftPasskey({ origin, rpId })).publicKey,
      certFingerprint: Array(32).fill('AB').join(':') }, policy);
    const access = new WorkspaceBrowserAccess(dir, origin, bridge, bridgeId);
    const api = new LocalApiServer();
    api.setWorkspaceBrowserAccess(access);
    const port = await api.start();
    t.after(() => api.stop());
    const url = `http://127.0.0.1:${port}/api/workspace/browser`;
    async function call(command: unknown, destination = { bridge, bridgeId, url }) {
      const requestId = randomUUID();
      const envelope = await sealWorkspaceMessage(browser, destination.bridge.endpoint, destination.bridgeId, 'enroll', command, requestId);
      const response = await fetch(destination.url, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: browser.endpoint, envelope }) });
      assert.equal(response.status, 200);
      const { body } = await openWorkspaceMessage(browser, destination.bridge.endpoint, destination.bridgeId, 'enrolled', await response.json(), requestId);
      return body as { error?: string; result?: { challenge: string; comparison: string; requestId: string; endpointId?: string;
        status?: string; until?: number; directory?: WorkspaceBrowserDirectory } };
    }
    assert.equal((await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://elsewhere.example' } })).status, 403);
    if (policy === 'strict') {
      assert.deepEqual(await call({ op: 'policy' }), { error: 'strict' });
      assert.deepEqual(await call({ op: 'unlock-challenge' }), { error: 'strict' });
      return;
    }
    writeFileSync(join(dir, 'bridge.json'), JSON.stringify({ port, apiUrl: origin }), { mode: 0o600 });
    const cli = fileURLToPath(new URL('../ftown-cli.ts', import.meta.url));
    const output = execFileSync(process.execPath, ['--import', 'tsx', cli, 'invite', '--role', 'browser', '--data-dir', dir], { encoding: 'utf8', env: isolatedEnv(dir) });
    const link = new URL(JSON.parse(output).url);
    assert.equal(link.origin, origin);
    assert.equal(link.pathname + link.search, '/workspace/connect');
    const { inviteId, secret } = parseWorkspaceBrowserLink(link.hash, origin);
    const member = { role: 'browser', id: browser.endpoint.id, label: 'Laptop', endpoint: browser.endpoint,
      publicKey: passkey.publicKey, authPublicKey: passkey.publicKey, credentialId: passkey.credentialId, origin, rpId };
    const pending = (await call({ op: 'begin', inviteId, secret, member, nonce: randomBytes(32).toString('base64url') })).result!;
    const query = { inviteId, secret, requestId: pending.requestId };
    const signature = await passkey.sign(Buffer.from(pending.challenge, 'base64url'));
    assert.deepEqual(await call({ op: 'proof', ...query, proof: signature }), { result: { comparison: pending.comparison } });
    assert.deepEqual(await call({ op: 'receipt', ...query }), { result: { status: 'pending' } });
    assert.deepEqual(await call({ op: 'unlock-challenge' }), { error: 'denied' });
    approveWorkspaceJoin(dir, inviteId, pending.comparison);
    assert.deepEqual(await call({ op: 'receipt', ...query }), { result: { status: 'approved', endpointId: browser.endpoint.id } });
    assert.equal(access.unlocked(browser.endpoint.id), false);

    const gatewayOrigin = 'https://alternate.vpn.example:8443';
    const replicaDir = mkdtempSync(join(tmpdir(), 'ftown-browser-gateway-'));
    t.after(() => rmSync(replicaDir, { recursive: true, force: true }));
    const replicaMember = await localWorkspaceMember(replicaDir, workspaceId, { label: 'Alternate', browserGatewayOrigin: gatewayOrigin });
    const replicaId = replicaMember.bridgeId!;
    await bindLedgerIdentity(replicaDir, workspaceId);
    const head = readWorkspace(dir)!.head;
    transaction(dir, db => append(db, { type: 'add', member: replicaMember }, head));
    importWorkspaceState(replicaDir, exportWorkspaceState(dir), workspaceId);
    const runtime = await WorkspaceRuntime.open(replicaDir, replicaId, origin);
    const replica = runtime.identity;
    const { challenge, directory: beforePasskey } = (await call({ op: 'unlock-challenge' })).result!;
    assert.equal(beforePasskey, undefined);
    const unlock = { op: 'unlock', challenge, proof: await passkey.sign(Buffer.from(challenge, 'base64url')) };
    const approved = (await call(unlock)).result!;
    assert.ok(approved.until! > Date.now());
    assert.equal(access.unlocked(browser.endpoint.id), true);
    assert.deepEqual(await call(unlock), { error: 'denied' });
    const directory = approved.directory;
    assert.ok(directory, 'Successful unlock carries the verified gateway directory');
    assert.deepEqual(directory.peers.find(([id]) => id === replicaId),
      [replicaId, replica.endpoint.id, replica.endpoint.publicKey, gatewayOrigin]);

    const replicaApi = new LocalApiServer();
    replicaApi.setWorkspaceBrowserAccess(runtime.browserAccess);
    const security = new BridgeSecurityService(replica, replicaId, replicaDir, { workspace: runtime, relayUserId: workspaceId, browserOrigin: origin });
    const data = [{ id: 'replica-session' }];
    replicaApi.setSecurity(security, { protocolVersion: 1, ownerId: workspaceId, bridgeId: replicaId, endpoint: replica.endpoint, relayUserId: workspaceId },
      async () => data);
    const destination = { bridge: replica, bridgeId: replicaId, url: `http://127.0.0.1:${await replicaApi.start()}/api/workspace/browser` };
    t.after(async () => { replicaApi.stop(); await security.close(); });
    const minimum = { generation: directory.generation, revision: directory.revision, head: directory.head };
    api.stop();
    await assert.rejects(call({ op: 'unlock-challenge' }), TypeError);
    assert.deepEqual(await call({ op: 'unlock-challenge', minimum: { ...minimum, revision: minimum.revision + 1 } }, destination), { error: 'denied' });

    const applicationUrl = new URL('/api/security/envelope', destination.url);
    const channel = `local-http:${replicaId}`;
    const appRequestId = randomUUID();
    const now = Date.now();
    const appRequest = await seal(browser, replica.endpoint, { type: 'ftown_encrypted', version: 1, ownerId: workspaceId,
      senderId: browser.endpoint.id, recipientId: replica.endpoint.id, bridgeId: replicaId, channel, purpose: 'application', messageId: appRequestId,
      createdAt: now, expiresAt: now + 60_000, receiverEpoch: security.receiverEpoch }, Buffer.from(JSON.stringify({ type: 'application', mcp: null,
      route: { kind: 'command', command: 'list_sessions', sessionId: null, requestId: appRequestId },
      data: { type: 'list_sessions', requestId: appRequestId, payload: { bridgeId: replicaId } } })));
    const readSessions = () => fetch(applicationUrl, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(appRequest) });
    assert.equal((await readSessions()).status, 400);

    const alternateChallenge = (await call({ op: 'unlock-challenge', minimum }, destination)).result!.challenge;
    assert.deepEqual(await call({ ...unlock, challenge: alternateChallenge }, destination), { error: 'denied' });
    // A fresh challenge on the alternate uses the enrolled passkey and the same dashboard RP.
    const freshChallenge = (await call({ op: 'unlock-challenge', minimum }, destination)).result!.challenge;
    const alternate = await call({ op: 'unlock', challenge: freshChallenge,
      proof: await passkey.sign(Buffer.from(freshChallenge, 'base64url')) }, destination);
    assert.ok(alternate.result!.until! > Date.now());
    const response = await readSessions();
    assert.equal(response.status, 200);
    const plaintext = await open(browser, replica.endpoint, await response.json(), { channel, ownerId: workspaceId, bridgeId: replicaId,
      recipientId: browser.endpoint.id, purpose: 'application' });
    assert.deepEqual(JSON.parse(Buffer.from(plaintext).toString()).data, data);
  });
}
