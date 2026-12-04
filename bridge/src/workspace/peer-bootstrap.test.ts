import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startPeerLan } from '../peer-lan.js';
import { PeerLinks } from '../peer-link.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { bindLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { createSigningKey, digest, installWriter } from './authority.js';
import { localWorkspaceMember } from './device.js';
import { approveWorkspaceJoin, createWorkspaceInvite } from './enrollment.js';
import { joinNativeWorkspace, nativeLocator, startWorkspaceEnrollmentListener } from './listener.js';
import { WorkspaceRuntime } from './runtime.js';

test('first dial uses the reachable invitation host and signed peer port after a bridge joins without a LAN flag', { timeout: 15_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-first-peer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writerDir = join(dir, 'writer'), replicaDir = join(dir, 'replica');
  const recovery = createSigningKey(), scope = digest(Buffer.from(recovery.publicKey, 'base64url'));
  const writer = await localWorkspaceMember(writerDir, scope);
  const identity = loadPeerPqIdentity(writerDir)!;
  let owner: WorkspaceRuntime | undefined;
  const writerLinks = new PeerLinks({ bridgeId: writer.bridgeId!, endpointId: writer.id, peers: () => owner?.peerBridges() ?? [],
    hybridTls: { ...identity, available: true, fingerprint: identity.fingerprint256, has: () => true, requireHybrid: true, remember() {},
      independentTrust: { ...identity, requireAll: true, fingerprint: id => owner?.tls.independentTrust?.fingerprint(id) } },
    execute: async () => { throw new Error('Unexpected application request'); }, log() {} });
  t.after(() => writerLinks.closeAll());
  const host = '127.0.0.1';
  const listener = await startPeerLan({ dataDir: writerDir, links: writerLinks, scope, host, port: 0, discovery: false,
    peers: () => owner?.peerBridges() ?? [] });
  // The enrolled bridge advertises a different interface. Its listening port remains authoritative.
  writer.lan = { host: '127.0.0.2', port: listener.port };
  installWriter(writerDir, recovery, writer, 'strict');
  await bindLedgerIdentity(writerDir, scope);
  owner = await WorkspaceRuntime.open(writerDir, writer.bridgeId!, 'http://localhost');
  const enrollment = await startWorkspaceEnrollmentListener(writerDir, { host, port: 0 });
  t.after(() => enrollment.close());
  const invite = createWorkspaceInvite(writerDir, { role: 'bridge' });
  const locator = nativeLocator({ workspaceId: scope, host, port: enrollment.port, fingerprint: identity.fingerprint256 }, invite.inviteId);
  const joined = await joinNativeWorkspace(replicaDir, locator, invite.secret, { role: 'bridge',
    onPending(compare, id) { approveWorkspaceJoin(writerDir, id, compare); } });
  const replica = joined.members.find(m => m.id !== writer.id)!;
  const runtime = await WorkspaceRuntime.open(replicaDir, replica.bridgeId!, 'http://localhost');
  const peer = runtime.peerBridges().find(p => p.endpoint.id === writer.id)!;
  assert.deepEqual(runtime.peerAddresses(writer.id), [{ host, port: listener.port }, writer.lan]);
  const links = new PeerLinks({ bridgeId: replica.bridgeId!, endpointId: replica.id, peers: () => runtime.peerBridges(), hybridTls: runtime.tls,
    execute: async () => { throw new Error('Unexpected application request'); }, log() {} });
  t.after(() => links.closeAll());
  await startPeerLan({ dataDir: replicaDir, links, scope, host, port: 0, discovery: false, peers: () => runtime.peerBridges(),
    bootstrap: p => runtime.peerAddresses(p.endpoint.id) });
  assert.equal(await links.ensureLan(peer), true);
  assert.equal(links.network(writer.bridgeId!), 'lan');
});
