// The renewal over a real Centrifugo and the real relay client. The broker below admits like ui/src/app/api/workspace/rendezvous/store.ts.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { freePort } from '../free-port.test.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { waitUntil } from '../wait-until.test.js';
import {
  append, createSigningKey, digest, exportWorkspaceState, importWorkspaceState, installWriter, readWorkspace, revokeWorkspaceMember, transaction,
} from './authority.js';
import type { SignalRelay } from './bridge-signal-relay.js';
import { localWorkspaceMember } from './device.js';
import { WorkspaceRendezvous } from './rendezvous.js';
import { newSignalId, parseBrokerRequest, relayPairChannel, rendezvousAddress, rendezvousCapabilityDigest, rendezvousNamespace, type BrokerGrant } from './rendezvous-wire.js';
import { startWithTest } from '../../../scripts/test-env/with-test.mjs';

const binary = process.env.FTOWN_TEST_CENTRIFUGO_BIN;

test('a bridge that was away renews its expired lease through a real relay, with a removed bridge in its old list', {
  skip: binary ? false : 'Set FTOWN_TEST_CENTRIFUGO_BIN to a Centrifugo 6 binary', timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ftown-renewal-relay-'));
  const cleanup: (() => unknown)[] = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); });
  t.mock.method(console, 'log', () => {});

  const config = JSON.parse(await readFile(new URL('../../../centrifugo/config.json', import.meta.url), 'utf8'));
  const port = await freePort();
  config.http_server = { address: '127.0.0.1', port };
  config.client.token.hmac_secret_key = newSignalId();
  await writeFile(join(root, 'centrifugo.json'), JSON.stringify(config));
  const child = startWithTest(binary!, ['--config', join(root, 'centrifugo.json')]);
  child.stdout.resume(); child.stderr.resume();
  cleanup.push(async () => { if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill(); await done; } });
  let up = false;
  await waitUntil(() => { void fetch(`http://127.0.0.1:${port}/health`).then(() => { up = true; }, () => undefined); return up; });

  const grants = new Map<string, BrokerGrant | null>();
  let refused = 0;
  const broker = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const message = parseBrokerRequest(JSON.parse(Buffer.concat(parts).toString()));
    const send = (status: number, body: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (message?.type === 'grant') {
      grants.set(`${rendezvousNamespace(message.authority)}:${message.peer}`, message.grant);
      return send(200, { accepted: true });
    }
    // Without the mailbox only the relay can carry anything.
    if (message?.type !== 'relay') return send(503, {});
    const active = (peer: string) => { const grant = grants.get(`${message.namespace}:${peer}`); return grant && grant.expiresAt > Date.now() ? grant : null; };
    if (active(message.peer)?.digest !== rendezvousCapabilityDigest(message.secret) || !message.peers.every(active)) { refused++; return send(401, {}); }
    const expiresAt = Date.now() + 120_000;
    const sign = (channel?: string) => jwt.sign({ sub: '', exp: Math.floor(expiresAt / 1000), ...(channel ? { channel } : {}) },
      config.client.token.hmac_secret_key, { audience: config.client.token.audience });
    send(200, { url: `ws://127.0.0.1:${port}/connection/websocket`, token: sign(), expiresAt, channels: message.peers.map(peer => {
      const channel = relayPairChannel(message.namespace, message.peer, peer);
      return { peer, channel, token: sign(channel) };
    }) });
  });
  broker.listen(0, '127.0.0.1'); await once(broker, 'listening');
  cleanup.push(() => new Promise<void>(resolve => { broker.closeAllConnections(); broker.close(() => resolve()); }));
  const brokerOrigin = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;

  const recovery = createSigningKey();
  const workspaceId = digest(Buffer.from(recovery.publicKey, 'base64url'));
  const dirs = ['writer', 'removed', 'away'].map(name => join(root, name));
  const members = await Promise.all(dirs.map(dir => localWorkspaceMember(dir, workspaceId)));
  // The list of the one that was away is from two days ago.
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: now - 2 * 24 * 60 * 60_000 });
  installWriter(dirs[0], recovery, members[0], 'strict');
  for (const member of members.slice(1)) {
    const { head } = readWorkspace(dirs[0])!;
    transaction(dirs[0], db => append(db, { type: 'add', member }, head));
  }
  importWorkspaceState(dirs[2], exportWorkspaceState(dirs[0]), workspaceId);
  t.mock.timers.reset();
  exportWorkspaceState(dirs[0]);
  revokeWorkspaceMember(dirs[0], members[1].id, readWorkspace(dirs[0])!.head);
  assert.ok(readWorkspace(dirs[2])!.leaseUntil <= Date.now());

  for (const index of [0, 2]) {
    const node = new WorkspaceRendezvous({
      dataDir: dirs[index], snapshot: () => readWorkspace(dirs[index])!, memberId: members[index].id, signingKey: loadPeerPqIdentity(dirs[index])!.key,
      localOnly: false, brokerOrigin, presence: true, linked: () => [],
      accept: async () => { throw new Error('no connection in this test'); }, introduce: async () => { throw new Error('no introducer'); },
    });
    cleanup.push(() => node.close());
    node.start();
    // The one that stayed on listens on the channel before the other comes back; otherwise the answer comes only with the next try.
    const { relay } = node as unknown as { relay: SignalRelay };
    if (!index) await waitUntil(() => relay.ready(rendezvousAddress(workspaceId, members[2].id)));
  }
  await waitUntil(() => readWorkspace(dirs[2])!.leaseUntil > Date.now());
  assert.equal(readWorkspace(dirs[2])!.head, readWorkspace(dirs[0])!.head);
  assert.equal(refused, 0);
});
