import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { waitUntil } from '../wait-until.test.js';
import { activeWriter, readWorkspace, transaction } from './authority.js';
import { startBrowserRelay } from './browser-relay.js';
import { authorizeBrowserDevices, initializeWorkspace } from './device.js';
import { cancelWorkspaceInvite, createWorkspaceInvite } from './enrollment.js';
import { inviteRelayId } from './pq/relay-identity.js';
import { parseBrokerRequest, rendezvousAddress } from './rendezvous-wire.js';

/** A writer's workspace and a broker that records every invitation grant and answers only when told to. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ftown-relay-invites-'));
  const received: { peer: string; active: boolean }[] = [];
  const waiting: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const message = parseBrokerRequest(JSON.parse(Buffer.concat(parts).toString()));
    if (message?.type !== 'grant') { res.writeHead(503).end(); return; }
    received.push({ peer: message.peer, active: message.grant !== null });
    waiting.push(res);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = join(root, 'writer'), kit = join(root, 'kit'), phrase = 'disposable workspace fixture passphrase';
  await initializeWorkspace(dir, kit, phrase, 'strict', { label: 'Writer' });
  await authorizeBrowserDevices(dir, kit, phrase, { origin: 'https://workspace.example', acknowledge: [] });
  const { workspaceId, writerId } = readWorkspace(dir)!;
  let service: ReturnType<typeof startBrowserRelay> | undefined;
  t.after(async () => {
    service?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  return {
    dir, received,
    address: (inviteId: string) => rendezvousAddress(workspaceId, inviteRelayId(inviteId)),
    invite: () => createWorkspaceInvite(dir, { role: 'pq-browser' }).inviteId,
    start: () => service = startBrowserRelay({ dataDir: dir, memberId: writerId,
      brokerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      application: { rpc: async () => ({ status: 200, body: '' }), openSocket: () => ({ receive() {}, close() {} }) } }),
    answer() { for (const res of waiting.splice(0)) res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"accepted":true}'); },
  };
}

test('after a restart the newest invitation is published before the end of older ones', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 6; i++) cancelWorkspaceInvite(f.dir, f.invite());
  // A minute older, so that the order does not depend on this computer's clock.
  transaction(f.dir, db => {
    activeWriter(db);
    db.exec("UPDATE invitations SET data = json_set(data, '$.issuedAt', json_extract(data, '$.issuedAt') - 60000)");
  });
  const fresh = f.invite();
  f.start();
  await waitUntil(() => f.received.length === 4);
  assert.ok(f.received.some(grant => grant.peer === f.address(fresh) && grant.active));
});

test('an invitation whose grant has run out needs no message to the broker', async t => {
  const f = await fixture(t);
  const old = f.invite(), cancelled = f.invite();
  transaction(f.dir, db => {
    activeWriter(db);
    db.prepare("UPDATE invitations SET data = json_set(data, '$.expiresAt', ?) WHERE id = ?").run(Date.now() - 1, old);
  });
  cancelWorkspaceInvite(f.dir, cancelled);
  const service = f.start();
  await waitUntil(() => f.received.length > 0);
  f.answer();
  // The next invitation arrives after everything the start had to send.
  const next = f.invite();
  await waitUntil(() => { service.tick(); return f.received.some(grant => grant.peer === f.address(next)); });
  assert.deepEqual(f.received, [
    { peer: f.address(cancelled), active: false },
    { peer: f.address(next), active: true },
  ]);
});
