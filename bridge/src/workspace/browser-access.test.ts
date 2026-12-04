import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalApiServer } from '../local-api-server.js';
import { generateEndpoint } from '../security/crypto.js';
import { createSoftPasskey } from '../security/ledger/testing.js';
import { createSigningKey, digest, installWriter, type WorkspacePolicy } from './authority.js';
import { createWorkspaceInvite, approveWorkspaceJoin } from './enrollment.js';
import { WorkspaceBrowserAccess } from './browser-access.js';
import { workspaceBrowserLink, parseWorkspaceBrowserLink } from './browser-invitation.js';
import { openWorkspaceMessage, sealWorkspaceMessage } from './browser-exchange.js';

const origin = 'https://workspace.example';
const rpId = 'workspace.example';
const bridgeId = 'writer';
const unsupported = Number(process.versions.node.split('.')[0]) < 24;
for (const policy of ['standard', 'strict'] as WorkspacePolicy[]) {
  test(`local browser joins and unlocks according to the ${policy} workspace policy`, { skip: unsupported }, async t => {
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
    async function call(command: unknown) {
      const requestId = randomUUID();
      const envelope = await sealWorkspaceMessage(browser, bridge.endpoint, bridgeId, 'enroll', command, requestId);
      const response = await fetch(url, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: browser.endpoint, envelope }) });
      assert.equal(response.status, 200);
      const { body } = await openWorkspaceMessage(browser, bridge.endpoint, bridgeId, 'enrolled', await response.json(), requestId);
      return body as { error?: string; result?: { challenge: string; comparison: string; requestId: string; endpointId?: string; status?: string; until?: number } };
    }
    assert.equal((await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://elsewhere.example' } })).status, 403);
    if (policy === 'strict') {
      assert.deepEqual(await call({ op: 'policy' }), { error: 'strict' });
      assert.deepEqual(await call({ op: 'unlock-challenge' }), { error: 'strict' });
      return;
    }
    const invite = createWorkspaceInvite(dir, { role: 'browser', origin });
    const link = new URL(workspaceBrowserLink(origin, port, invite));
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
    const { challenge } = (await call({ op: 'unlock-challenge' })).result!;
    const unlock = { op: 'unlock', challenge, proof: await passkey.sign(Buffer.from(challenge, 'base64url')) };
    assert.ok((await call(unlock)).result!.until! > Date.now());
    assert.equal(access.unlocked(browser.endpoint.id), true);
    assert.deepEqual(await call(unlock), { error: 'denied' });
  });
}
