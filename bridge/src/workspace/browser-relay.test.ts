import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { waitUntil } from '../wait-until.test.js';
import { generateEndpoint } from '../security/crypto.js';
import { createSoftPasskey } from '../security/ledger/testing.js';
import { activeWriter, createSigningKey, readWorkspace, signPq, transaction } from './authority.js';
import { createBrowserSessionAuthority } from './browser-authority.js';
import type { BrowserSessionAuthority } from './browser-session.js';
import { ENDED_PER_MINUTE, startBrowserRelay } from './browser-relay.js';
import { authorizeBrowserDevices, initializeWorkspace } from './device.js';
import { approveWorkspaceJoin, cancelWorkspaceInvite, createWorkspaceInvite, workspaceJoinReceipt } from './enrollment.js';
import { resetBrokerGates } from './pq/broker-gate.js';
import { inviteRelayId } from './pq/relay-identity.js';
import { parseBrokerRequest, rendezvousAddress } from './rendezvous-wire.js';

/** A writer's workspace and a broker that records every invitation grant and answers when told to, or up to a limit. */
async function fixture(t: TestContext) {
  resetBrokerGates();
  const root = await mkdtemp(join(tmpdir(), 'ftown-relay-invites-'));
  const received: { peer: string; active: boolean }[] = [], accepted: typeof received = [];
  let remaining: number | undefined, retryAfter: string | undefined;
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
    if (remaining-- <= 0) { res.writeHead(429, retryAfter ? { 'Retry-After': retryAfter } : {}).end(); return; }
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
    limit(messages: number, after?: string) { remaining = messages; retryAfter = after; },
    writerId,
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

/** A device that enrolls as it should, up to the owner's approval: its three requests, and the code to compare. */
async function enrolling(dir: string, pairing: BrowserSessionAuthority['pairing'], invite: { inviteId: string; secret: string }) {
  const query = { inviteId: invite.inviteId, secret: invite.secret }, random = () => randomBytes(32).toString('base64url');
  const passkey = await createSoftPasskey({ origin: 'https://workspace.example', rpId: 'workspace.example' }), key = createSigningKey();
  const { endpoint } = await generateEndpoint(readWorkspace(dir)!.workspaceId, 'browser');
  const begin = { ...query, nonce: random(), credential: { credentialId: passkey.credentialId, publicKey: passkey.publicKey },
    member: { role: 'pq-browser', id: endpoint.id, label: 'Browser', endpoint, publicKey: key.publicKey, keyProtection: 'wrapped', appContext: 'browser',
      account: random(), rendezvousGrantDigest: random() } };
  const started = await pairing.request('begin', begin, invite.inviteId) as { requestId: string; challenge: string; comparison: string };
  const receipt = { ...query, requestId: started.requestId }, challenge = Buffer.from(started.challenge, 'base64url');
  const proof = { ...receipt, proof: { account: await passkey.sign(challenge), device: signPq(key.privateKey, challenge), credentialId: passkey.credentialId } };
  return { requests: [['begin', begin], ['proof', proof], ['receipt', receipt]] as const, comparison: started.comparison };
}

test('after a restart open and ended invitations do not wait for each other', async t => {
  const f = await fixture(t);
  // Five of each: one more than the broker is sent at a time.
  const ended = Array.from({ length: 5 }, f.invite), open = Array.from({ length: 5 }, f.invite);
  ended.forEach((id, i) => { cancelWorkspaceInvite(f.dir, id); age(f.dir, [id], (20 - i) * 1000); });
  open.forEach((id, i) => age(f.dir, [id], (10 - i) * 1000));
  f.start();
  // No answer yet, so these are the first messages: the newest of each.
  await waitUntil(() => f.received.length === 8);
  const sent = (active: boolean) => f.received.filter(grant => grant.active === active).map(grant => grant.peer).sort();
  assert.deepEqual(sent(false), ended.slice(1).map(f.address).sort());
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

test('many invitations that ended just before a restart leave room for a new one, and are all announced later', async t => {
  const f = await fixture(t);
  const ended = Array.from({ length: 2 * ENDED_PER_MINUTE + 10 }, f.invite);
  for (const id of ended) cancelWorkspaceInvite(f.dir, id);
  // The hosted broker's minute.
  f.limit(90);
  const service = f.start();
  const told = () => f.accepted.filter(grant => !grant.active).length;
  await waitUntil(() => { service.tick(); return told() === ENDED_PER_MINUTE; });
  const fresh = f.invite();
  await waitUntil(() => { service.tick(); return f.accepted.some(grant => grant.active && grant.peer === f.address(fresh)); });
  assert.equal(f.received.length, ENDED_PER_MINUTE + 1);
  // Each later minute takes its share, until the broker knows about every one.
  const now = performance.now.bind(performance);
  let later = 0;
  t.mock.method(performance, 'now', () => now() + later);
  for (const total of [2 * ENDED_PER_MINUTE, ended.length]) {
    later += 60_001;
    await waitUntil(() => { service.tick(); return told() === total; });
  }
  assert.deepEqual(new Set(f.accepted.filter(grant => !grant.active).map(grant => grant.peer)), new Set(ended.map(f.address)));
  assert.equal(f.received.length, ended.length + 1);
});

test('an ended invitation is refused by the bridge itself while the broker has not heard of it', async t => {
  const f = await fixture(t);
  const invite = createWorkspaceInvite(f.dir, { role: 'pq-browser' });
  const { pairing } = createBrowserSessionAuthority(f.dir, f.writerId, () => () => {});
  const service = f.start();
  await waitUntil(() => f.received.length === 1);
  f.answer();
  const { requests } = await enrolling(f.dir, pairing, invite);
  for (const [op, body] of requests) await pairing.request(op, body, invite.inviteId);
  assert.equal(pairing.inviteActive(invite.inviteId), true);
  // The broker takes nothing any more: for it the invitation stays open.
  f.limit(0);
  cancelWorkspaceInvite(f.dir, invite.inviteId);
  await waitUntil(() => { service.tick(); return f.received.length === 2; });
  assert.equal(f.accepted.length, 0);
  assert.equal(pairing.inviteActive(invite.inviteId), false);
  // The very requests that were accepted before.
  for (const [op, body] of requests) await assert.rejects(pairing.request(op, body, invite.inviteId), /refused/, op);
});

test('a used invitation is refused by the bridge itself once its last collection time is over', async t => {
  const f = await fixture(t);
  const invite = createWorkspaceInvite(f.dir, { role: 'pq-browser' });
  const { pairing } = createBrowserSessionAuthority(f.dir, f.writerId, () => () => {});
  const { requests, comparison } = await enrolling(f.dir, pairing, invite);
  for (const [op, body] of requests) await pairing.request(op, body, invite.inviteId);
  approveWorkspaceJoin(f.dir, invite.inviteId, comparison);
  const [, , [, receipt]] = requests;
  assert.equal((await pairing.request('receipt', receipt, invite.inviteId) as { status: string }).status, 'approved');
  transaction(f.dir, db => {
    activeWriter(db);
    db.prepare("UPDATE invitations SET data = json_set(data, '$.approvedAt', json_extract(data, '$.approvedAt') - 3600000) WHERE id = ?").run(invite.inviteId);
  });
  // The enrollment itself would still hand out this receipt: only the bridge's look at the invitation refuses it.
  assert.equal(workspaceJoinReceipt(f.dir, receipt).status, 'approved');
  await assert.rejects(pairing.request('receipt', receipt, invite.inviteId), /refused/);
});

test('a new invitation is announced as soon as the broker takes messages again, and the wait is logged once', async t => {
  const f = await fixture(t);
  const lines: string[] = [];
  t.mock.method(console, 'warn', (line: string) => { lines.push(line); });
  f.limit(0, '1');
  const service = f.start();
  const ids = [f.invite(), f.invite()];
  await waitUntil(() => { service.tick(); return f.received.length >= 1 && lines.length > 0; });
  f.limit(90);
  const started = performance.now();
  await waitUntil(() => { service.tick(); return f.accepted.length === 2; });
  // The broker asked for one second. Without its answer the wait is a minute.
  assert.ok(performance.now() - started < 20_000);
  const about = lines.filter(line => line.includes('did not take a change of an invitation'));
  assert.equal(about.length, 1);
  assert.match(about[0], /too many requests/);
  for (const id of ids) assert.ok(![id, f.address(id), f.address(id).slice(0, 8)].some(part => about[0].includes(part)));
});
