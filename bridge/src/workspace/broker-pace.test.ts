import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { readWorkspace, type WorkspaceSnapshot } from './authority.js';
import { startBrowserRelay } from './browser-relay.js';
import { authorizeBrowserDevices, initializeWorkspace } from './device.js';
import { cancelWorkspaceInvite, createWorkspaceInvite } from './enrollment.js';
import { resetBrokerGates } from './pq/broker-gate.js';
import { inviteRelayId } from './pq/relay-identity.js';
import { workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { newSignalId, parseBrokerRequest, rendezvousAddress } from './rendezvous-wire.js';
import { WorkspaceRendezvous } from './rendezvous.js';

test('messages after a restart are paced: new ones get through at once and every old one is sent', {
  skip: !workspaceRendezvousCryptoAvailable(),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-broker-pace-'));
  const dir = join(root, 'writer'), kit = join(root, 'kit'), phrase = 'disposable workspace fixture passphrase';
  await initializeWorkspace(dir, kit, phrase, 'strict', { label: 'Writer' });
  await authorizeBrowserDevices(dir, kit, phrase, { origin: 'https://workspace.example', acknowledge: [] });
  const { workspaceId, writerId } = readWorkspace(dir)!;
  const address = (id: string) => rendezvousAddress(workspaceId, id);
  const invite = () => createWorkspaceInvite(dir, { role: 'pq-browser' }).inviteId;
  const old = Array.from({ length: 200 }, newSignalId), removed = [...old];
  for (let i = 0; i < 20; i++) cancelWorkspaceInvite(dir, invite());
  const snapshot = (): WorkspaceSnapshot => {
    const state = readWorkspace(dir)!;
    return { ...state, head: state.head + removed.length, revoked: removed };
  };

  // One clock for the timers and for both ways to read the time.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const started = Date.now();
  t.mock.method(performance, 'now', () => Date.now() - started);
  const elapsed = () => Date.now() - started;
  resetBrokerGates();

  // The hosted broker: a fixed window of a minute that starts with its first message, 90 messages in it.
  let windowEnd = 0, count = 0, refused = 0;
  const accepted = new Map<string, number>(), order: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const request = parseBrokerRequest(JSON.parse(String(init.body)));
    if (request?.type !== 'grant') return Response.json({}, { status: 401 }); // No relay in this test.
    if (elapsed() >= windowEnd) { windowEnd = elapsed() + 60_000; count = 0; }
    if (++count > 90) { refused++; return Response.json({}, { status: 429 }); }
    accepted.set(request.peer, elapsed());
    order.push(request.peer);
    return Response.json({ accepted: true });
  });

  const rendezvous = new WorkspaceRendezvous({ dataDir: dir, snapshot, memberId: writerId, signingKey: loadPeerPqIdentity(dir)!.key,
    localOnly: false, brokerOrigin: 'https://broker.example', linked: () => [], signalRelay: null,
    accept: async () => { throw new Error('Unexpected offer'); }, introduce: async () => { throw new Error('Unexpected introduction'); } });
  const relay = startBrowserRelay({ dataDir: dir, memberId: writerId, brokerOrigin: 'https://broker.example',
    application: { rpc: async () => ({ status: 200, body: '' }), openSocket: () => ({ receive() {}, close() {} }) } });
  t.after(async () => { relay.close(); rendezvous.close(); resetBrokerGates(); await rm(root, { recursive: true, force: true }); });

  /** Like the bridge: look for changes once a second. Small steps, or the test itself would slow the messages down. */
  async function run(seconds: number, done: () => boolean, step = 200) {
    for (let i = 1; i <= seconds * 1000 / step && !done(); i++) {
      t.mock.timers.tick(step);
      if (i % (1000 / step) === 0) {
        relay.tick();
        void rendezvous.refreshGrants().catch(() => undefined);
      }
      for (let turn = 0; turn < 8; turn++) await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(done(), `not done after ${seconds} s`);
  }

  // Again and again while the old removals are under way, also at the end of a window.
  for (const pause of [2, 20, 38, 61]) {
    const until = elapsed() + pause * 1000;
    await run(pause + 1, () => elapsed() >= until);
    const cancelled = invite();
    await run(5, () => accepted.has(address(inviteRelayId(cancelled))));
    accepted.delete(address(inviteRelayId(cancelled)));
    cancelWorkspaceInvite(dir, cancelled);
    const fresh = invite(), device = newSignalId();
    removed.push(device);
    await run(5, () => [device, inviteRelayId(fresh), inviteRelayId(cancelled)].every(id => accepted.has(address(id))));
  }
  assert.ok(old.some(id => !accepted.has(address(id))), 'the old removals should still be under way');

  await run(15 * 60, () => old.every(id => accepted.has(address(id))), 1000);
  assert.equal(refused, 0);
  const sent = order.filter(peer => old.some(id => address(id) === peer));
  assert.deepEqual(sent, [...old].reverse().map(address));
  // Two thirds of the limit stay free for everything else.
  const times = sent.map(peer => accepted.get(peer)!);
  assert.ok(times.every((at, i) => i < 31 || at - times[i - 31] >= 60_000));
});

test('a removal while the bridge runs does not wait for the retry of another message', {
  skip: !workspaceRendezvousCryptoAvailable(),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-broker-retry-'));
  const dir = join(root, 'writer'), kit = join(root, 'kit'), phrase = 'disposable workspace fixture passphrase';
  await initializeWorkspace(dir, kit, phrase, 'strict', { label: 'Writer' });
  await authorizeBrowserDevices(dir, kit, phrase, { origin: 'https://workspace.example', acknowledge: [] });
  const { workspaceId, writerId } = readWorkspace(dir)!;
  const removed: string[] = [], sent: string[] = [];
  const snapshot = (): WorkspaceSnapshot => {
    const state = readWorkspace(dir)!;
    return { ...state, head: state.head + removed.length, revoked: removed };
  };
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const request = parseBrokerRequest(JSON.parse(String(init.body)));
    if (request?.type !== 'grant') return Response.json({}, { status: 401 });
    sent.push(request.peer);
    // The broker holds a newer grant of the writer and refuses this one, however often it comes.
    return request.grant ? Response.json({ error: 'stale_grant' }, { status: 409 }) : Response.json({ accepted: true });
  });
  const rendezvous = new WorkspaceRendezvous({ dataDir: dir, snapshot, memberId: writerId, signingKey: loadPeerPqIdentity(dir)!.key,
    localOnly: false, brokerOrigin: 'https://broker.example', linked: () => [], signalRelay: null,
    accept: async () => { throw new Error('Unexpected offer'); }, introduce: async () => { throw new Error('Unexpected introduction'); } });
  t.after(async () => { rendezvous.close(); resetBrokerGates(); await rm(root, { recursive: true, force: true }); });

  await assert.rejects(rendezvous.refreshGrants(), { status: 409 });
  await assert.rejects(rendezvous.refreshGrants(), { status: 503 }); // Waiting for the retry.
  sent.length = 0;
  removed.push(newSignalId());
  await assert.rejects(rendezvous.refreshGrants(), { status: 409 });
  assert.deepEqual(sent, [removed[0], writerId].map(id => rendezvousAddress(workspaceId, id)));
});

for (const [name, failure] of Object.entries({
  'no network': () => { throw new TypeError('fetch failed'); },
  'a broker that is down': () => Response.json({}, { status: 503 }),
  'a broker over its limit': () => Response.json({}, { status: 429 }),
  'a refusal of the newest one': undefined,
})) test(`old removals after a start with ${name}: ${failure ? 'the newest still goes first' : 'the others go on and it follows'}`, {
  skip: !workspaceRendezvousCryptoAvailable(),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-broker-start-'));
  const dir = join(root, 'writer'), kit = join(root, 'kit'), phrase = 'disposable workspace fixture passphrase';
  await initializeWorkspace(dir, kit, phrase, 'strict', { label: 'Writer' });
  await authorizeBrowserDevices(dir, kit, phrase, { origin: 'https://workspace.example', acknowledge: [] });
  const { workspaceId, writerId } = readWorkspace(dir)!;
  const old = Array.from({ length: 8 }, newSignalId);
  const newestFirst = [...old].reverse().map(id => rendezvousAddress(workspaceId, id));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const started = Date.now();
  t.mock.method(performance, 'now', () => Date.now() - started);
  resetBrokerGates();
  const accepted: string[] = [];
  let failures = 0;
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const request = parseBrokerRequest(JSON.parse(String(init.body)));
    if (failure && Date.now() - started < 30_000) { failures++; return failure(); }
    if (request?.type !== 'grant') return Response.json({}, { status: 401 });
    if (request.grant) return Response.json({ accepted: true });
    if (!failure && request.peer === newestFirst[0] && failures++ === 0) return Response.json({ error: 'stale_grant' }, { status: 409 });
    accepted.push(request.peer);
    return Response.json({ accepted: true });
  });
  const rendezvous = new WorkspaceRendezvous({ dataDir: dir, snapshot: () => ({ ...readWorkspace(dir)!, revoked: old }), memberId: writerId,
    signingKey: loadPeerPqIdentity(dir)!.key, localOnly: false, brokerOrigin: 'https://broker.example', linked: () => [], signalRelay: null,
    accept: async () => { throw new Error('Unexpected offer'); }, introduce: async () => { throw new Error('Unexpected introduction'); } });
  t.after(async () => { rendezvous.close(); resetBrokerGates(); await rm(root, { recursive: true, force: true }); });
  for (let second = 0; second < 10 * 60 && accepted.length < old.length; second++) {
    t.mock.timers.tick(1000);
    void rendezvous.refreshGrants().catch(() => undefined);
    for (let turn = 0; turn < 8; turn++) await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(failures > 0);
  assert.deepEqual(accepted, failure ? newestFirst : [...newestFirst.slice(1), newestFirst[0]]);
});
