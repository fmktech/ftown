import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { startPeerLan } from './peer-lan.js';
import type { PeerLanAddress } from './peer-lan-address.js';
import { PeerLinks } from './peer-link.js';
import { createPeerPqIdentity } from './peer-pq-identity.js';
import { trustPeer } from './peer-pq-trust.js';
import { loadPeerTlsPolicy } from './peer-tls-policy.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import { generateEndpoint } from './security/crypto.js';

const host = '127.0.0.1';

/** Bridges that pin each other's PQ identity; `start` runs one's links and LAN listener on loopback. */
async function fixture(t: TestContext, ...names: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-lan-contact-'));
  const instances: PeerLinks[] = [];
  t.after(async () => {
    for (const links of instances) links.closeAll();
    await rm(dir, { recursive: true, force: true });
  });
  const roster = await Promise.all(names.map(async name => {
    const dataDir = join(dir, name);
    const tls = await createPeerPqIdentity(dataDir);
    const { endpoint } = await generateEndpoint('solo:workspace', 'bridge');
    const member: LedgerBridge = { endpoint, bridgeId: name, authPublicKey: '', label: name, approvedAt: 0 };
    return { dataDir, member, tls };
  }));
  for (const local of roster) for (const remote of roster) {
    if (local !== remote) trustPeer(local.dataDir, local.member.endpoint.id, remote.member.bridgeId, remote.member.endpoint.id, remote.tls.fingerprint256);
  }
  async function start(local: typeof roster[number], peers: () => LedgerBridge[], port = 0, bootstrap: () => PeerLanAddress | undefined = () => undefined,
    find?: () => Promise<PeerLanAddress[]>) {
    const links = new PeerLinks({ bridgeId: local.member.bridgeId, endpointId: local.member.endpoint.id, peers,
      hybridTls: loadPeerTlsPolicy(local.dataDir, local.member.endpoint.id, 'pinned'), execute: async () => { throw Error('No application request expected'); },
      log: () => {} });
    instances.push(links);
    const lan = await startPeerLan({ dataDir: local.dataDir, scope: 'test-workspace', links, host, port, peers,
      discovery: !!find, bootstrap, ...(find && { discoveryIdentity: {} as never, startDiscovery: () => ({ find, close() {} }) }) });
    return { lan, links };
  }
  return { roster, start };
}

test('a reused private address cannot open the wrong bridge; a fresh contact recovers the intended peer', async t => {
  const { roster: [studio, desk, air], start } = await fixture(t, 'studio', 'desk', 'air');
  // Remote listeners have no route back to the source. The source alone drives recovery.
  let deskRoster: LedgerBridge[] = [];
  const firstDesk = await start(desk, () => deskRoster);
  deskRoster = [studio.member];
  const firstStudio = await start(studio, () => [desk.member], 0, () => ({ host, port: firstDesk.lan.port }));
  assert.equal(await firstStudio.lan.dial(desk.member), true);
  firstDesk.links.closeAll();
  firstStudio.links.closeAll();

  let airRoster: LedgerBridge[] = [];
  const reused = await start(air, () => airRoster, firstDesk.lan.port);
  airRoster = [studio.member];
  deskRoster = [];
  const moved = await start(desk, () => deskRoster);
  deskRoster = [studio.member];
  const next = await start(studio, () => [desk.member]);
  assert.equal(await next.lan.dial(desk.member), false);
  assert.equal(reused.links.channel(studio.member.bridgeId), null);
  next.lan.introduce(desk.member, { host, port: moved.lan.port });
  assert.equal(await next.lan.dial(desk.member), true);
  assert.equal(next.links.network(desk.member.bridgeId), 'lan');
  assert.equal(next.links.protection(desk.member.bridgeId), 'pinned-pq-tls');
  assert.equal(reused.links.channel(studio.member.bridgeId), null);
});

test('a forwarded link holds back neither a LAN dial, the reconnect loop nor the accepting side', { timeout: 20_000 }, async t => {
  // The loop runs on demand, and a busy machine cannot expire a handshake.
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { roster: [studio, desk], start } = await fixture(t, 'studio', 'desk');
  let address: PeerLanAddress | undefined;
  const bootstrap = t.mock.fn(() => address);
  const target = await start(desk, () => [studio.member]);
  const source = await start(studio, () => [desk.member], 0, bootstrap);
  for (const { links } of [source, target]) {
    const own = links.channel.bind(links);
    t.mock.method(links, 'channel', (peer: string, physical?: boolean) => own(peer, physical) ?? (physical ? null : 'forwarded'));
  }
  assert.equal(await source.lan.dial(desk.member), false, 'a forwarded link is no answer to a LAN dial');

  // The first candidate reaches the wrong bridge (this one). That failed attempt must not count as linked either.
  source.lan.introduce(desk.member, { host, port: source.lan.port });
  address = { host, port: target.lan.port };
  const looked = bootstrap.mock.callCount();
  t.mock.timers.tick(2_000);
  assert.equal(bootstrap.mock.callCount(), looked + 1, 'the reconnect loop dials');
  assert.equal(await source.lan.dial(desk.member), true, 'joins the dial in progress');
  assert.equal(source.links.network(desk.member.bridgeId), 'lan');
  assert.equal(target.links.network(studio.member.bridgeId), 'lan');
});

test('with a LAN link open neither side dials again, nor is a second one accepted', { timeout: 20_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { roster: [studio, desk], start } = await fixture(t, 'studio', 'desk');
  const toStudio = t.mock.fn(() => ({ host, port: source.lan.port }));
  const toDesk = t.mock.fn(() => ({ host, port: target.lan.port }));
  let deskRoster: LedgerBridge[] = [];
  const target = await start(desk, () => deskRoster, 0, toStudio);
  deskRoster = [studio.member];
  const source: Awaited<ReturnType<typeof start>> = await start(studio, () => [desk.member], 0, toDesk);
  assert.equal(await source.lan.dial(desk.member), true);
  const pair = target.links.status();
  assert.equal(pair.length, 1);

  t.mock.timers.tick(2_000);
  assert.deepEqual(await Promise.all([source.lan.dial(desk.member), target.lan.dial(studio.member)]), [true, true]);
  assert.deepEqual([toDesk.mock.callCount(), toStudio.mock.callCount()], [1, 0]);

  // The same bridge started again knows no link, while the other end still holds one.
  const again = await start(studio, () => [desk.member], 0, toDesk);
  assert.equal(await again.lan.dial(desk.member), false);
  assert.equal(again.links.channel(desk.member.bridgeId), null);
  assert.deepEqual(target.links.status(), pair);
});

test('while a forwarded link is open, a LAN dial still tries every discovered address and reports only a link of its own', { timeout: 20_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { roster: [studio, desk], start } = await fixture(t, 'studio', 'desk');
  const found: PeerLanAddress[] = [];
  const target = await start(desk, () => [studio.member]);
  const source = await start(studio, () => [desk.member], 0, undefined, async () => found);
  const own = source.links.channel.bind(source.links);
  t.mock.method(source.links, 'channel', (peer: string, physical?: boolean) => own(peer, physical) ?? (physical ? null : 'forwarded'));
  assert.equal(await source.lan.dial(desk.member), false, 'nothing was found');
  // The first address belongs to the wrong bridge (this one); the new contact ends the backoff.
  found.push({ host, port: source.lan.port }, { host, port: target.lan.port });
  source.lan.introduce(desk.member, { host, port: source.lan.port });
  assert.equal(await source.lan.dial(desk.member), true);
  assert.equal(source.links.network(desk.member.bridgeId), 'lan');
});
