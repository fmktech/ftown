import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startPeerLan } from './peer-lan.js';
import { PeerLinks } from './peer-link.js';
import { createPeerPqIdentity } from './peer-pq-identity.js';
import { trustPeer } from './peer-pq-trust.js';
import { loadPeerTlsPolicy } from './peer-tls-policy.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import { generateEndpoint } from './security/crypto.js';

test('a reused private address cannot open the wrong bridge; a fresh contact recovers the intended peer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-lan-contact-'));
  const instances: PeerLinks[] = [];
  t.after(async () => {
    for (const links of instances) links.closeAll();
    await rm(dir, { recursive: true, force: true });
  });
  async function identity(name: string) {
    const dataDir = join(dir, name);
    const tls = await createPeerPqIdentity(dataDir);
    const { endpoint } = await generateEndpoint('solo:workspace', 'bridge');
    const member: LedgerBridge = { endpoint, bridgeId: name, authPublicKey: '', label: name, approvedAt: 0 };
    return { dataDir, member, tls };
  }
  const [studio, desk, air] = await Promise.all(['studio', 'desk', 'air'].map(identity));
  const roster = [studio, desk, air];
  for (const local of roster) for (const remote of roster) {
    if (local !== remote) trustPeer(local.dataDir, local.member.endpoint.id, remote.member.bridgeId, remote.member.endpoint.id, remote.tls.fingerprint256);
  }
  const host = '127.0.0.1';
  async function start(local: typeof studio, peers: () => LedgerBridge[], port: number, bootstrapPort?: number) {
    const links = new PeerLinks({ bridgeId: local.member.bridgeId, endpointId: local.member.endpoint.id, peers,
      hybridTls: loadPeerTlsPolicy(local.dataDir, local.member.endpoint.id, 'pinned'), execute: async () => { throw Error('No application request expected'); },
      log: () => {} });
    instances.push(links);
    const lan = await startPeerLan({ dataDir: local.dataDir, scope: 'test-workspace', links, host, port, peers,
      discovery: false, bootstrap: () => bootstrapPort ? { host, port: bootstrapPort } : undefined });
    return { lan, links };
  }
  // Remote listeners have no route back to the source. The source alone drives recovery.
  let deskRoster: LedgerBridge[] = [];
  const firstDesk = await start(desk, () => deskRoster, 0);
  deskRoster = [studio.member];
  const firstStudio = await start(studio, () => [desk.member], 0, firstDesk.lan.port);
  assert.equal(await firstStudio.lan.dial(desk.member), true);
  firstDesk.links.closeAll();
  firstStudio.links.closeAll();

  let airRoster: LedgerBridge[] = [];
  const reused = await start(air, () => airRoster, firstDesk.lan.port);
  airRoster = [studio.member];
  deskRoster = [];
  const moved = await start(desk, () => deskRoster, 0);
  deskRoster = [studio.member];
  const next = await start(studio, () => [desk.member], 0);
  assert.equal(await next.lan.dial(desk.member), false);
  assert.equal(reused.links.channel(studio.member.bridgeId), null);
  next.lan.introduce(desk.member, { host, port: moved.lan.port });
  assert.equal(await next.lan.dial(desk.member), true);
  assert.equal(next.links.network(desk.member.bridgeId), 'lan');
  assert.equal(next.links.protection(desk.member.bridgeId), 'pinned-pq-tls');
  assert.equal(reused.links.channel(studio.member.bridgeId), null);
});
