import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import type { Command } from 'commander';
import { resolveDefaultDataDir } from './ftown-home.js';
import { createPeerPqIdentity, loadPeerPqIdentity } from './peer-pq-identity.js';
import { certFingerprint, peerBridgeId, readPeerPins, revokePeerPin, trustPeer } from './peer-pq-trust.js';
import { readLedgerIdentity } from './security/bridge/ledger-identity.js';

/** Provisioning is OS-local. No network or existing account signature can add a certificate pin. */
export function registerPeerPqCommands(program: Command, print: (message: string) => void): void {
  const pq = program.command('pq').description('Provision independently verified post-quantum bridge identities');
  const local = async () => {
    const dir = resolve(program.opts().dataDir ?? process.env.FTOWN_DATA_DIR ?? resolveDefaultDataDir());
    const bound = await readLedgerIdentity(dir);
    if (!bound?.accountId) throw new Error('A paired account bridge is required in the selected data directory');
    const bridge = peerBridgeId(readFileSync(join(dir, 'bridge-id'), 'utf8').trim());
    return { dir, endpoint: bound.endpointId, bridge };
  };
  pq.command('init').description('Create or show this bridge’s public pairing details').action(async () => {
    const { dir, endpoint, bridge } = await local();
    const { fingerprint256 } = await createPeerPqIdentity(dir);
    print(JSON.stringify({ bridgeId: bridge, endpointId: endpoint, fingerprint: fingerprint256 }, null, 2));
  });
  pq.command('trust <bridge-id> <endpoint-id> <fingerprint>').description('Pin the three values verified on the other computer').action(async (bridge, endpoint, fingerprint) => {
    const own = await local();
    const identity = loadPeerPqIdentity(own.dir);
    if (!identity) throw new Error('Run ftown security pq init on this machine first');
    if (bridge === own.bridge || certFingerprint(fingerprint) === identity.fingerprint256) throw new Error('Expected another bridge’s pairing details');
    trustPeer(own.dir, own.endpoint, bridge, endpoint, fingerprint);
    print('Pin saved. Pin this bridge on the other computer as well. Restart the bridge processes to apply.');
  });
  pq.command('list').description('Show locally stored public peer pins').action(async () => {
    const own = await local();
    print(JSON.stringify(readPeerPins(own.dir, own.endpoint), null, 2));
  });
  pq.command('revoke <endpoint-id>').description('Block a pinned peer on this bridge after restart').action(async remote => {
    const own = await local();
    revokePeerPin(own.dir, own.endpoint, remote);
    print('Revocation saved. Restart this bridge to close existing links and enforce it.');
  });
}
