import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { extractBridgeOption, PEER_GROUPS, peerReachability, runBridges } from './peers-cli.js';
import { secureFixture } from './security/bridge/fixtures.test.js';
import { classifyHttp } from './security/bridge/permissions.js';
import { LocalApiServer } from './local-api-server.js';
import type { PeerControl } from './peer-control.js';
import type { BridgeSecurityService } from './security/bridge/security.js';
import type { VerifiedApplication } from './security/protocol.js';

test('--bridge is taken from anywhere before --, in both spellings, and the last one wins', () => {
  assert.deepEqual(extractBridgeOption(['list', '--bridge', 'desk']), { args: ['list'], target: 'desk' });
  assert.deepEqual(extractBridgeOption(['--bridge=desk', 'screen', 'abc', '-n', '20']), { args: ['screen', 'abc', '-n', '20'], target: 'desk' });
  assert.deepEqual(extractBridgeOption(['list', '--bridge', 'a', '--bridge=b']), { args: ['list'], target: 'b' });
  assert.deepEqual(extractBridgeOption(['list']), { args: ['list'], target: null });
});

test('text after -- is never read as --bridge', () => {
  assert.deepEqual(extractBridgeOption(['keys', 'abc', '--', '--bridge', 'x']), { args: ['keys', 'abc', '--', '--bridge', 'x'], target: null });
});

test('--bridge without a value is an error', () => {
  assert.throws(() => extractBridgeOption(['list', '--bridge']), /requires a bridge/);
  assert.throws(() => extractBridgeOption(['list', '--bridge', '--json']), /requires a bridge/);
  assert.throws(() => extractBridgeOption(['list', '--bridge=']), /requires a bridge/);
});

test('forwarding covers the session-control groups, never local-machine or security ones', () => {
  for (const group of ['sessions', 'board', 'events', 'worktrees', 'plan', 'brief', 'attention', 'status']) assert.ok(PEER_GROUPS.has(group), group);
  for (const group of ['security', 'setup', 'start', 'env', 'accounts', 'quota', 'harness', 'bridges']) assert.ok(!PEER_GROUPS.has(group), group);
});

test('the peers routes are classified: list is read, forwarding is control, anything else is refused', () => {
  assert.equal(classifyHttp('GET', '/api/peers').permission, 'read');
  assert.equal(classifyHttp('GET', '/api/peers?probe=1').permission, 'read');
  assert.equal(classifyHttp('POST', '/api/peers/http').permission, 'control');
  assert.throws(() => classifyHttp('POST', '/api/peers'));
  assert.throws(() => classifyHttp('GET', '/api/peers?other=1'));
  assert.throws(() => classifyHttp('GET', '/api/peers/http'));
  assert.throws(() => classifyHttp('POST', '/api/peers/http?x=1'));
});

test('the peer list answers the CLI as an HTTP response the CLI can read', async () => {
  const server = new LocalApiServer();
  const peers = [{ bridgeId: 'peer-1', label: 'Desk', endpointId: 'ep-2', approvedAt: '2026-11-10T12:00:00.000Z', direct: false }];
  const probes: boolean[] = [];
  server.setSecurity({ bridgeId: 'bridge-1', revalidate: async () => {} } as unknown as BridgeSecurityService,
    { bridgeId: 'bridge-1' } as Parameters<LocalApiServer['setSecurity']>[1], async () => null);
  server.setPeerControl({ list: async (probe: boolean) => { probes.push(probe); return peers; } } as unknown as PeerControl);
  const ask = (path: string) => server.dispatchSecure({
    principal: { endpoint: { id: 'cli-1', ownerId: 'owner-1', kind: 'local-cli', publicKey: '', createdAt: 0 }, permission: 'admin' },
    application: { type: 'application', route: { kind: 'http', requestId: 'req-1', method: 'GET', path }, data: {}, mcp: null },
  } as unknown as VerifiedApplication);
  // The shape cli-client's apiResponse requires: without `status` the CLI fails with "Invalid encrypted API response".
  assert.deepEqual(await ask('/api/peers'), { status: 200, body: { bridgeId: 'bridge-1', peers } });
  assert.deepEqual(await ask('/api/peers?probe=1'), { status: 200, body: { bridgeId: 'bridge-1', peers } });
  assert.deepEqual(probes, [false, true]);
});

test('forwarded CLI requests use user discovery', async () => {
  const server = new LocalApiServer();
  let discovery: string | undefined;
  server.setSecurity({ bridgeId: 'self', revalidate: async () => {} } as unknown as BridgeSecurityService,
    { bridgeId: 'self' } as Parameters<LocalApiServer['setSecurity']>[1], async () => null);
  server.setPeerControl({ http: async (_target: string, _method: string, _path: string, _body: unknown, _timeout: number, mode: string) => {
    discovery = mode; return { status: 200, body: {} };
  } } as unknown as PeerControl);
  await server.dispatchSecure({ principal: { endpoint: { kind: 'local-cli' }, permission: 'admin' },
    application: { type: 'application', route: { kind: 'http', requestId: 'req', method: 'POST', path: '/api/peers/http' },
      data: { body: { bridge: 'desk', method: 'GET', path: '/api/sessions' } }, mcp: null } } as unknown as VerifiedApplication);
  assert.equal(discovery, 'user');
});


test('recent no-path diagnosis changes only the offline probe label', () => {
  const now = 1_000_000;
  assert.equal(peerReachability({ online: false, lastDial: { outcome: 'no-path', at: now - 1 } }, now), '  reachable, no direct path');
  assert.equal(peerReachability({ online: false, lastDial: { outcome: 'broken', at: now - 1 } }, now), '  reachable, connection broke');
  assert.equal(peerReachability({ online: false, lastDial: { outcome: 'no-path', at: now - 600_000 } }, now), '  offline');
  assert.equal(peerReachability({ online: false, lastDial: { outcome: 'no-path', at: now + 1_000 } }, now), '  reachable, no direct path', 'the clock was set back');
  assert.equal(peerReachability({ online: false, lastDial: { outcome: 'no-path', at: now + 600_000 } }, now), '  offline');
  assert.equal(peerReachability({ online: true, lastDial: { outcome: 'no-path', at: now } }, now), '  online');
});

async function listBridges(t: TestContext, peers: unknown[], args: string[]): Promise<{ lines: string[]; status: number }> {
  const root = mkdtempSync(join(tmpdir(), 'ftown-bridges-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.FTOWN_DATA_DIR;
  process.env.FTOWN_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.FTOWN_DATA_DIR; else process.env.FTOWN_DATA_DIR = previous; });
  const secure = await secureFixture(join(root, 'secure'), (async () =>
    new Response(JSON.stringify({ bridgeId: 'bridge-1', peers }))) as typeof fetch);
  t.after(() => secure.security.close());
  writeFileSync(join(root, 'bridge.json'), JSON.stringify(secure.pointer));
  t.mock.method(globalThis, 'fetch', secure.fetch);
  const lines: string[] = [];
  t.mock.method(console, 'log', (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); });
  const status = await runBridges(args);
  return { lines, status };
}

const relay = { bridgeId: 'relay-1', label: 'Relay', approvedAt: '2026-11-10T12:00:00.000Z', network: 'lan', protection: 'pinned-pq-tls' };
const far = { bridgeId: 'far-1', label: 'Far', approvedAt: '2026-11-10T12:00:00.000Z', network: 'forwarded', via: 'relay-1' };

test('a forwarded peer names the listed bridge it is routed through', async t => {
  const { lines, status } = await listBridges(t, [relay, far], []);
  assert.equal(status, 0);
  assert.ok(lines.includes('far-1  Far  via Relay (end-to-end pinned ML-DSA, hybrid key exchange)'), lines.join('\n'));
});

test('a forwarded peer whose via is not listed shows the bridge id', async t => {
  const { lines } = await listBridges(t, [relay, { ...far, via: 'ghost-9' }], []);
  assert.ok(lines.includes('far-1  Far  via ghost-9 (end-to-end pinned ML-DSA, hybrid key exchange)'), lines.join('\n'));
});

test('a forwarded peer without a via shows another bridge', async t => {
  const { lines } = await listBridges(t, [{ ...far, via: null }], []);
  assert.ok(lines.includes('far-1  Far  via another bridge (end-to-end pinned ML-DSA, hybrid key exchange)'), lines.join('\n'));
});

test('--json passes the forwarded network and via bridge id through unchanged', async t => {
  const { lines, status } = await listBridges(t, [relay, far], ['--json']);
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(lines.join('\n')), { bridgeId: 'bridge-1', peers: [relay, far] });
});
