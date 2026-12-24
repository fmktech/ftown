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

/** A writer's workspace and a broker that records every invitation grant and answers when told to, or up to a limit. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ftown-relay-invites-'));
  const received: { peer: string; active: boolean }[] = [], accepted: typeof received = [];
  let remaining: number | undefined;
  const waiting: ServerResponse[] = [];
  const accept = (res: ServerResponse) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"accepted":true}');
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const message = parseBrokerRequest(JSON.parse(Buffer.concat(parts).toString()));
    if (message?.type !== 'grant') { res.writeHead(503).end(); return; }
    const grant = { peer: message.peer, active: message.grant !== null };
    received.push(grant);
    if (remaining === undefined) { waiting.push(res); return; }
    if (remaining-- <= 0) { res.writeHead(429).end(); return; }
    accepted.push(grant);
    accept(res);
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
    dir, received, accepted,
    address: (inviteId: string) => rendezvousAddress(workspaceId, inviteRelayId(inviteId)),
    invite: () => createWorkspaceInvite(dir, { role: 'pq-browser' }).inviteId,
    start: () => service = startBrowserRelay({ dataDir: dir, memberId: writerId,
      brokerOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      application: { rpc: async () => ({ status: 200, body: '' }), openSocket: () => ({ receive() {}, close() {} }) } }),
    answer() { waiting.splice(0).forEach(accept); },
    limit(messages: number) { remaining = messages; },
  };
}

/** Moves invitations back in time, as if they had been issued earlier. */
function age(dir: string, ids: string[], ms: number) {
  transaction(dir, db => {
    activeWriter(db);
    const update = db.prepare("UPDATE invitations SET data = json_set(data, '$.issuedAt', json_extract(data, '$.issuedAt') - ?1, '$.expiresAt', json_extract(data, '$.expiresAt') - ?1) WHERE id = ?2");
    for (const id of ids) update.run(ms, id);
  });
}

test('after a restart open and ended invitations do not wait for each other', async t => {
  const f = await fixture(t);
  // Five of each: one more than the broker is sent at a time.
  const ended = Array.from({ length: 5 }, f.invite), open = Array.from({ length: 5 }, f.invite);
  ended.forEach((id, i) => { cancelWorkspaceInvite(f.dir, id); age(f.dir, [id], (20 - i) * 1000); });
  open.forEach((id, i) => age(f.dir, [id], (10 - i) * 1000));
  f.start();
  // No answer yet, so these are the first messages: the oldest ended and the newest open ones.
  await waitUntil(() => f.received.length === 8);
  const sent = (active: boolean) => f.received.filter(grant => grant.active === active).map(grant => grant.peer).sort();
  assert.deepEqual(sent(false), ended.slice(0, 4).map(f.address).sort());
  assert.deepEqual(sent(true), open.slice(1).map(f.address).sort());
});

test('a hundred old invitations use up nothing of the limit of the broker', async t => {
  const f = await fixture(t);
  const old = Array.from({ length: 100 }, f.invite);
  age(f.dir, old, 60 * 60_000);
  const cancelled = f.invite();
  cancelWorkspaceInvite(f.dir, cancelled);
  const fresh = f.invite();
  // Like the hosted broker: 90 messages a minute, then every one is refused.
  f.limit(90);
  const service = f.start();
  await waitUntil(() => { service.tick(); return f.accepted.length === 2; });
  assert.deepEqual(f.accepted.map(grant => grant.peer).sort(), [cancelled, fresh].map(f.address).sort());
  assert.equal(f.received.length, 2);
});

test('an invitation whose grant has run out needs no message to the broker', async t => {
  const f = await fixture(t);
  const old = f.invite(), cancelled = f.invite();
  age(f.dir, [old], 60 * 60_000);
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

test('the end of an approved invitation is sent while its longer time runs', async t => {
  const f = await fixture(t);
  const approved = f.invite();
  age(f.dir, [approved], 11 * 60_000);
  // Its own time is over, but approval prolonged the grant. The device is no longer a member.
  transaction(f.dir, db => {
    activeWriter(db);
    db.prepare("UPDATE invitations SET data = json_set(data, '$.approved', json('true'), '$.approvedAt', ?) WHERE id = ?").run(Date.now() - 60_000, approved);
  });
  f.start();
  await waitUntil(() => f.received.length > 0);
  assert.deepEqual(f.received, [{ peer: f.address(approved), active: false }]);
});
