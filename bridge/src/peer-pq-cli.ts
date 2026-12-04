import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import type { Command } from 'commander';
import { EndpointIdCommand } from './endpoint-id-command.js';
import { resolveDefaultDataDir } from './ftown-home.js';
import { createPeerPqIdentity, loadPeerPqIdentity } from './peer-pq-identity.js';
import { certFingerprint, peerBridgeId, readPeerPins, rebindLocalPins, revokePeerPin, rotatePeerPin, trustPeer } from './peer-pq-trust.js';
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
  new EndpointIdCommand(pq, 'trust', '<bridge-id> <endpoint-id> <fingerprint>').description('Pin the three values verified on the other computer').action(async (bridge, endpoint, fingerprint) => {
    const own = await local();
    const identity = loadPeerPqIdentity(own.dir);
    if (!identity) throw new Error('Run ftown security pq init on this machine first');
    if (bridge === own.bridge || certFingerprint(fingerprint) === identity.fingerprint256) throw new Error('Expected another bridge’s pairing details');
    trustPeer(own.dir, own.endpoint, bridge, endpoint, fingerprint);
    print('Pin saved. Pin this bridge on the other computer as well. Restart the bridge processes to apply.');
  });
  new EndpointIdCommand(pq, 'rotate', '<bridge-id> <old-endpoint-id> <old-fingerprint> <new-endpoint-id> <new-fingerprint>')
    .description('Replace a peer binding after verifying its new public details independently')
    .action(async (bridge, oldEndpoint, oldFingerprint, newEndpoint, newFingerprint) => {
      const own = await local();
      const identity = loadPeerPqIdentity(own.dir);
      if (!identity) throw new Error('Restore or initialize this bridge’s PQ identity first');
      if (bridge === own.bridge || certFingerprint(newFingerprint) === identity.fingerprint256) throw new Error('Expected another bridge’s pairing details');
      rotatePeerPin(own.dir, own.endpoint, bridge, oldEndpoint, oldFingerprint, newEndpoint, newFingerprint);
      print('Peer pin rotated. Restart this bridge to apply the replacement.');
    });
  new EndpointIdCommand(pq, 'rebind-local', '<old-local-endpoint-id> <verified-local-fingerprint>')
    .description('Move all pins and revocations to this bridge’s new local account endpoint')
    .action(async (previous, fingerprint) => {
      const own = await local();
      const identity = loadPeerPqIdentity(own.dir);
      if (!identity || identity.fingerprint256 !== certFingerprint(fingerprint)) {
        throw new Error('Restore and independently verify the original local PQ identity before rebinding pins');
      }
      rebindLocalPins(own.dir, previous, own.endpoint);
      print('Local trust bindings moved. Verify your new endpoint on each peer and restart the bridges.');
    });
  pq.command('list').description('Show locally stored public peer pins').action(async () => {
    const own = await local();
    print(JSON.stringify(readPeerPins(own.dir, own.endpoint), null, 2));
  });
  new EndpointIdCommand(pq, 'revoke', '<endpoint-id>').description('Block a pinned peer on this bridge after restart').action(async remote => {
    const own = await local();
    revokePeerPin(own.dir, own.endpoint, remote);
    print('Revocation saved. Restart this bridge to close existing links and enforce it.');
  });
}
