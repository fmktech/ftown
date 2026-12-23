import assert from 'node:assert/strict';
import test from 'node:test';
import { attachWorkspaceRendezvous } from './rendezvous-runtime.js';

test('only a bridge with a pinned link of its own counts as an introducer, not one reached through another', t => {
  const attached: unknown[] = [];
  const physical: Record<string, string | null> = { own: 'pinned-pq-tls', forwarded: null, hybrid: 'hybrid-tls' };
  const rendezvous = attachWorkspaceRendezvous(
    { dataDir: '', snapshot: {}, identity: { endpoint: { id: 'self' } }, tls: { independentTrust: { key: '' } } } as never,
    { peerBridges: () => Object.keys(physical).map(bridgeId => ({ bridgeId, endpoint: { id: `${bridgeId}-key` } })) } as never,
    // The best link of each peer, a forwarded one included, is pinned.
    { protection: () => 'pinned-pq-tls', physicalProtection: (id: string) => physical[id] } as never,
    { setWorkspaceRendezvous: (value: unknown) => attached.push(value) } as never,
    { setWorkspaceRendezvous: (value: unknown) => attached.push(value) } as never,
    { localOnly: true, brokerOrigin: '', presence: false });
  t.after(() => rendezvous.close());
  assert.deepEqual((rendezvous as unknown as { options: { linked(): string[] } }).options.linked(), ['own-key']);
  assert.deepEqual(attached, [rendezvous, rendezvous]);
});
