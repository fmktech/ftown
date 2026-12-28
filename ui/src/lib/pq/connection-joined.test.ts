// @vitest-environment jsdom
/** The page's own connection against the computer's own session server. Only the relay between them, the storage and the device's key are stood in for. */
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createPeerPqIdentity } from '../../../../bridge/src/peer-pq-identity';
import { BrowserSessionServer, type BrowserSessionAuthority } from '../../../../bridge/src/workspace/browser-session';
import type { TlsEngine, TlsPins } from '../../../../bridge/src/workspace/pq/session-client';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import { RelayStreamMux, relayCarrier, type RelayFrame } from '../../../../bridge/src/workspace/pq/relay-stream';
import type { StoredDevice } from './device-store';
import { openDeviceSession } from './workspace-connection';

const net = vi.hoisted(() => ({ publish: undefined as unknown as (frame: unknown) => void, page: [] as ((frame: unknown) => void)[], roster: undefined as unknown,
  sign: undefined as unknown as (message: Uint8Array) => Uint8Array, engines: [] as { closed: boolean }[] }));
vi.mock('./web-reach', () => ({ askWeb: async () => {}, suspectOutage() {}, webSilent: () => false }));
vi.mock('./local-dial', () => ({ localWay: () => null, noteLocalTry() {}, dialLocal: async () => { throw new Error('No local way'); } }));
vi.mock('./early-socket', () => ({ earlySocket: () => undefined }));
vi.mock('./device-signer', () => ({ deviceSigner: (device: StoredDevice) => ({ memberId: device.endpoint.endpoint.id, sign: async (message: Uint8Array) => net.sign(message) }) }));
vi.mock('./ledger-store', () => ({ loadRoster: async () => net.roster, acceptStoredRoster: async () => ({ snapshot: net.roster }), RosterQuarantinedError: class extends Error {} }));
vi.mock('../../../../bridge/src/workspace/pq/relay-client', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../bridge/src/workspace/pq/relay-client')>(),
  RelayClient: class {
    async connect() { return [{ ready: async () => {}, publish: async (frame: unknown) => net.publish(frame), onPublication: (listener: (frame: unknown) => void) => { net.page.push(listener); } }]; }
    async connected() {}
    close() {}
  },
}));
vi.mock('./wasm', async () => {
  const { readFileSync } = await import('node:fs'), path = await import('node:path');
  const { loadFtownTls } = await import('../../../wasm/ftown-tls/ftown-tls.node.mjs');
  const tls = await loadFtownTls(readFileSync(path.resolve('wasm/ftown-tls/dist/ftown-tls.wasm')));
  const begin = (tls as TlsEngine).tlsClient.bind(tls);
  Object.defineProperty(tls, 'tlsClient', { value(pins: TlsPins) {
    const engine = begin(pins), seen = { closed: false }, close = engine.close.bind(engine);
    net.engines.push(seen);
    engine.close = () => { seen.closed = true; close(); };
    return engine;
  } });
  return { loadPageWasm: async () => tls };
});

const dir = mkdtempSync(join(tmpdir(), 'ftown-connection-joined-')), id = () => randomBytes(32).toString('base64url');
const servers: BrowserSessionServer[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** `takes`: whether the computer has a place for the stream. */
async function joined(takes: boolean) {
  const { cert, key } = await createPeerPqIdentity(dir), x509 = new X509Certificate(cert);
  const spki = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64url');
  const pair = (generateKeyPairSync as unknown as (type: string) => { publicKey: KeyObject; privateKey: KeyObject })('ml-dsa-87');
  const computer = { id: id(), role: 'bridge', label: 'Computer', publicKey: spki(x509.publicKey), certFingerprint: createHash('sha256').update(x509.raw).digest('hex').toUpperCase().match(/../g)!.join(':'),
    endpoint: { publicKey: 'endpoint' } };
  const page = { id: id(), role: 'pq-browser', label: 'Page', publicKey: spki(pair.publicKey), account: id() };
  const roster = { workspaceId: id(), generation: 1, revision: 1, head: id(), policy: 'strict', writerId: computer.id, leaseUntil: Date.now() + 86_400_000, rendezvousNamespace: 'namespace',
    members: [computer, page], revoked: [], delegationVersion: 4, browserDevices: { version: 1, origin: location.origin, rpId: location.hostname },
    accounts: [{ id: page.account, credentials: [], revokedCredentials: [] }] } as unknown as WorkspaceSnapshot;
  const server = new BrowserSessionServer({ workspaceId: roster.workspaceId, bridgeMemberId: computer.id, identity: { cert, key }, snapshot: () => roster, isWriter: () => true,
    onMembershipChanged: () => () => {} } as unknown as BrowserSessionAuthority, { rpc: async (_: unknown, __: unknown, packet: unknown) => ({ status: 200, body: { echo: packet } }) } as never);
  servers.push(server);
  const sent: RelayFrame[] = [];
  const mux = new RelayStreamMux({ publish: async frame => { setImmediate(() => { for (const listener of net.page) listener(frame); }); },
    accept: takes ? stream => server.accept(relayCarrier(stream), { mode: 'session', memberId: page.id }) : undefined });
  Object.assign(net, { page: [], engines: [], roster, sign: (message: Uint8Array) => new Uint8Array(sign(null, message, pair.privateKey)),
    publish: (frame: RelayFrame) => { sent.push(frame); setImmediate(() => mux.receive(frame)); } });
  const device = { workspaceId: roster.workspaceId, publicKey: page.publicKey, account: { id: page.account }, endpoint: { endpoint: { id: page.id } }, relaySecret: 'secret' } as unknown as StoredDevice;
  return { sent, open: () => openDeviceSession(device, computer as unknown as WorkspaceMember, new AbortController().signal) };
}

it('a page opens a session at a computer, with one encryption that begins together with the question for a stream', async () => {
  const { sent, open } = await joined(true), link = await open();
  expect(link.session.view.revision).toBe(1);
  expect(sent.slice(0, 2).map(frame => [frame.t, frame.n, frame.s === sent[0].s])).toEqual([['open', 0, true], ['data', 1, true]]);
  expect(net.engines).toEqual([{ closed: false }]);
  await link.close();
  expect(net.engines).toEqual([{ closed: true }]);
});

it('a computer without a place for the page leaves no encryption behind', async () => {
  const { open } = await joined(false);
  await expect(open()).rejects.toThrow('refused to open another relay stream');
  expect(net.engines).toEqual([{ closed: true }]);
});
