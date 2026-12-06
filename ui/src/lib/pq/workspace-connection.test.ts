// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { refreshDeviceRoster } from './workspace-connection';
import type { StoredDevice } from './device-store';
import { ML_DSA_87_PUBLIC_BYTES, ML_DSA_87_SPKI_PREFIX } from '../../../../bridge/src/workspace/pq/ledger-core';

const connectSession = vi.hoisted(() => vi.fn());
const accept = vi.hoisted(() => vi.fn());
const relayPeers: string[] = [];
vi.mock('./wasm', () => ({ loadPageWasm: async () => ({}) }));
vi.mock('./device-signer', () => ({ deviceSigner: () => ({ memberId: 'browser' }) }));
vi.mock('../../../../bridge/src/workspace/pq/relay-identity', () => ({ relayAddress: (_wasm: unknown, _workspace: string, id: string) => id }));
vi.mock('../../../../bridge/src/workspace/pq/session-client', () => ({ connectBrowserSession: connectSession }));
vi.mock('../../../../bridge/src/workspace/pq/relay-client', () => ({
  RelayClient: class {
    constructor(readonly options: { peers: string[] }) {}
    async connect() {
      const [peer] = this.options.peers;
      relayPeers.push(peer);
      if (peer === 'writer') throw new Error('Offline');
      return [{ ready: async () => {}, onPublication() {} }];
    }
    close() {}
  },
}));
vi.mock('../../../../bridge/src/workspace/pq/relay-stream', () => ({
  RelayStreamMux: class { openWhenReady() { return {}; } close() {} },
  relayCarrier: () => ({}),
}));
vi.mock('./ledger-store', () => ({
  loadRoster: async () => cached, acceptRosterUpdate: accept, RosterQuarantinedError: class extends Error {},
}));

const publicKey = Buffer.concat([ML_DSA_87_SPKI_PREFIX, new Uint8Array(ML_DSA_87_PUBLIC_BYTES)]).toString('base64url');
const bridge = (id: string) => ({ id, role: 'bridge', publicKey, certFingerprint: 'AB'.repeat(32),
  rendezvousGrantDigest: id, endpoint: { publicKey } });
const cached = { workspaceId: 'workspace', writerId: 'writer', rendezvousNamespace: 'namespace',
  members: [bridge('replica'), bridge('writer'), { role: 'pq-browser', id: 'browser', publicKey, account: 'account' }],
  browserDevices: { origin: location.origin } };

it('uses a reachable replica and publishes its verified roster without presenting the saved unlock receipt', async () => {
  const session = { view: { head: 'next' }, fetchRoster: vi.fn(async () => 'signed bundle'), unlock: vi.fn(),
    unlockState: { unlocked: false }, resumeUnlock: vi.fn(), close: vi.fn() };
  connectSession.mockResolvedValue(session);
  const next = { ...cached, members: [...cached.members, bridge('mac-studio')], head: 'next', leaseUntil: Date.now() + 60_000 };
  accept.mockResolvedValue({ snapshot: next, unlockReceipt: { body: { member: 'browser', account: 'account' } } });
  const publish = vi.fn();
  const device = { workspaceId: 'workspace', publicKey, account: { id: 'account' }, endpoint: { endpoint: { id: 'browser' } } } as StoredDevice;
  await refreshDeviceRoster(device, new AbortController().signal, publish);
  expect(relayPeers).toEqual(['writer', 'replica']);
  expect(accept).toHaveBeenCalledWith('workspace', 'signed bundle', expect.anything());
  expect(publish).toHaveBeenCalledWith(next, 'replica');
  expect(session.unlock).not.toHaveBeenCalled();
  expect(session.resumeUnlock).not.toHaveBeenCalled();
  expect(session.close).toHaveBeenCalledOnce();
});
