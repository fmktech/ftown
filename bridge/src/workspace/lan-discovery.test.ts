import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parsePeerLanAddressOverrides } from '../peer-lan-address.js';
import { generateEndpoint } from '../security/crypto.js';
import type { LedgerBridge } from '../security/ledger/protocol.js';
import type { EndpointPublic } from '../security/protocol.js';
import { startWorkspaceLanDiscovery } from './lan-discovery.js';
import { openLanDiscoverySecrets } from './lan-discovery-secrets.js';
import {
  createLanAnswer, createLanQuery, deriveLanDiscoveryKeys, lanAnswerNonce, matchesLanQuery,
  openLanAnswer, parseLanQuery,
} from './lan-discovery-wire.js';

const workspace = Buffer.alloc(32, 7).toString('base64url');
const sourceA = { address: '10.40.0.12', port: 58122 };
const sourceB = { address: '10.40.0.15', port: 58125 };

function member(endpoint: EndpointPublic): LedgerBridge {
  return { bridgeId: endpoint.id, endpoint, authPublicKey: '', label: 'private host name', approvedAt: 0 };
}

test('a LAN probe is fresh, source-bound and readable only to the targeted workspace pair', async () => {
  const [a, b, c] = await Promise.all(Array.from({ length: 3 }, () => generateEndpoint(workspace, 'bridge')));
  const [fromA, fromB, foreignScope, otherPeer] = await Promise.all([
    deriveLanDiscoveryKeys(workspace, a.endpoint.id, a.keyPair.privateKey, b.endpoint),
    deriveLanDiscoveryKeys(workspace, b.endpoint.id, b.keyPair.privateKey, a.endpoint),
    deriveLanDiscoveryKeys('foreign-workspace', b.endpoint.id, b.keyPair.privateKey, a.endpoint),
    deriveLanDiscoveryKeys(workspace, c.endpoint.id, c.keyPair.privateKey, a.endpoint),
  ]);
  const now = Date.UTC(2026, 0, 1);
  const { frame, nonce } = createLanQuery(fromA, a.endpoint.id, sourceA, now);
  const query = parseLanQuery(frame, now);
  assert.ok(query);
  assert.equal(matchesLanQuery(fromB, query, a.endpoint.id, sourceA), true);
  assert.equal(matchesLanQuery(foreignScope, query, a.endpoint.id, sourceA), false);
  assert.equal(matchesLanQuery(otherPeer, query, a.endpoint.id, sourceA), false);
  assert.equal(matchesLanQuery(fromB, query, b.endpoint.id, sourceA), false);
  assert.equal(matchesLanQuery(fromB, query, a.endpoint.id, { ...sourceA, address: sourceB.address }), false);
  assert.equal(matchesLanQuery(fromB, query, a.endpoint.id, { ...sourceA, port: sourceB.port }), false);
  assert.equal(parseLanQuery(frame, now + 30_001), undefined);
  assert.equal(parseLanQuery(frame, now - 15_001), undefined);
  assert.equal(parseLanQuery(Buffer.concat([frame, Buffer.from([0])]), now), undefined);
  assert.notDeepEqual(createLanQuery(fromA, a.endpoint.id, sourceA, now).frame, frame);

  const response = createLanAnswer(fromB, nonce, b.endpoint.id, sourceB, 47641);
  assert.equal(lanAnswerNonce(response), nonce.toString('base64url'));
  assert.equal(openLanAnswer(fromA, response, b.endpoint.id, sourceB), 47641);
  assert.equal(openLanAnswer(foreignScope, response, b.endpoint.id, sourceB), undefined);
  assert.equal(openLanAnswer(fromA, response, b.endpoint.id, sourceA), undefined);
  const tampered = Buffer.from(response);
  tampered[tampered.length - 1] ^= 1;
  assert.equal(openLanAnswer(fromA, tampered, b.endpoint.id, sourceB), undefined);
});

test('discovery checks current membership, coalesces probes and cancels them on close', async t => {
  const [a, b, c] = await Promise.all(Array.from({ length: 3 }, () => generateEndpoint(workspace, 'bridge')));
  const peer = member(b.endpoint);
  let roster = [peer];
  const discovery = startWorkspaceLanDiscovery({
    workspaceId: workspace, identity: { endpointId: a.endpoint.id, keyPair: a.keyPair }, peers: () => roster, port: 47641,
  });
  t.after(() => discovery.close());

  assert.deepEqual(await discovery.find({ ...peer, endpoint: c.endpoint }), []);
  roster = [];
  assert.deepEqual(await discovery.find(peer), []);

  roster = [peer];
  const pending = discovery.find(peer);
  assert.equal(discovery.find(peer), pending);
  discovery.close();
  assert.deepEqual(await pending, []);
  assert.deepEqual(await discovery.find(peer), []);
});

test('a pending strict LAN probe settles quietly when its trust store becomes unavailable', async t => {
  const [local, remote] = await Promise.all([generateEndpoint(workspace, 'bridge'), generateEndpoint(workspace, 'bridge')]);
  const peer = member(remote.endpoint);
  const secret = Buffer.alloc(32, 1).toString('base64url');
  let available = true;
  const discovery = startWorkspaceLanDiscovery({
    workspaceId: workspace, identity: { endpointId: local.endpoint.id, keyPair: local.keyPair }, peers: () => [peer],
    pairSecret: () => {
      if (!available) throw new Error('Workspace trust unavailable');
      return secret;
    },
    port: 47641,
  });
  t.after(() => discovery.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = discovery.find(peer);
  available = false;
  t.mock.timers.runAll();
  assert.deepEqual(await pending, []);
  assert.deepEqual(await discovery.find(peer), []);
});

test('a strict LAN discovery key survives restart only for the pinned pair', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-lan-discovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const openA = () => openLanDiscoverySecrets(dir, workspace, 'a', 'a-pin');
  const openB = () => openLanDiscoverySecrets(dir, workspace, 'b', 'b-pin');

  assert.equal(openA().get('b', 'b-pin'), undefined);
  assert.equal(openB().offer('a', 'a-pin'), undefined);
  const secret = openA().offer('b', 'b-pin');
  assert.ok(secret);
  openA().accept('b', 'b-pin', Buffer.alloc(32, 1).toString('base64url'));
  assert.equal(openA().offer('b', 'b-pin'), secret);
  openB().accept('a', 'a-pin', secret);
  assert.equal(openB().get('a', 'a-pin'), secret);
  assert.equal(openB().get('a', 'rotated-a-pin'), undefined);
  assert.equal(openLanDiscoverySecrets(dir, 'other-workspace', 'a', 'a-pin').get('b', 'b-pin'), undefined);
});

test('manual LAN overrides accept bounded private literals and never admit names for lookup', () => {
  const desk = { host: '169.254.10.12', port: 47641 };
  assert.deepEqual(parsePeerLanAddressOverrides(JSON.stringify({ desk })).get('desk'), desk);
  for (const host of ['desk.local', '198.51.100.1', '::ffff:::ffff:10.0.0.1']) {
    assert.throws(() => parsePeerLanAddressOverrides(JSON.stringify({ desk: { ...desk, host } })), /private/);
  }
  assert.throws(() => parsePeerLanAddressOverrides(JSON.stringify({ desk: { ...desk, port: 0 } })), /private/);
});
