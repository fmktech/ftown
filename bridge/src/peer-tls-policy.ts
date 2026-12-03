import { X509Certificate, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { selfSignedCertificate } from './direct-transport/dtls-identity.js';
import { peerHybridTlsAvailable } from './peer-tls-channel.js';
import type { PeerLinksOptions } from './peer-link.js';

import { loadPeerPqIdentity } from './peer-pq-identity.js';
import { peerEndpointId, readPeerTrust } from './peer-pq-trust.js';

/** A successful authenticated upgrade is a minimum for this pair across restarts. */
export function loadPeerTlsPolicy(dataDir: string, localId: string, mode = 'prefer'): NonNullable<PeerLinksOptions['hybridTls']> {
  if (mode !== 'prefer' && mode !== 'required' && mode !== 'pinned') throw new Error('FTOWN_PEER_HYBRID_TLS must be prefer, required or pinned');
  const history = join(dataDir, 'security', 'peer-hybrid');
  const dir = join(history, peerEndpointId(localId));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Retain learned minimums for this data directory when the local account endpoint changes.
  const pinned = new Set<string>();
  for (const identity of readdirSync(history, { withFileTypes: true })) {
    if (!identity.isDirectory()) continue;
    for (const remote of readdirSync(join(history, identity.name))) pinned.add(remote);
  }
  const available = peerHybridTlsAvailable();
  // The authenticated offer binds a fresh certificate fingerprint for every new link.
  // This transport key need not be persisted or shared with the WebRTC listener.
  let key = '', cert = '', fingerprint = '';
  if (available) {
    key = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
    const now = Date.now();
    cert = selfSignedCertificate(key, 'ftown-peer', new Date(now - 86_400_000), new Date(now + 10 * 365 * 86_400_000));
    fingerprint = new X509Certificate(cert).fingerprint256;
  }
  const localIdentity = loadPeerPqIdentity(dataDir);
  const { pins: records, retiredEndpoints, retiredFingerprints } = readPeerTrust(dataDir, localId);
  if (!localIdentity && (records.length || mode === 'pinned')) throw new Error('Local PQ identity missing. Initialize or restore it before starting the bridge.');
  const byEndpoint = new Map(records.map(pin => [pin.endpoint, pin]));
  const byBridge = new Map(records.map(pin => [pin.bridge, pin]));
  const byFingerprint = new Map(records.map(pin => [pin.fingerprint, pin]));
  return {
    independentTrust: localIdentity ? {
      ...localIdentity, requireAll: mode === 'pinned',
      fingerprint: id => byEndpoint.get(id)?.fingerprint,
      acceptsFingerprint(id, fingerprint) {
        const pin = byFingerprint.get(fingerprint);
        return !retiredFingerprints.has(fingerprint) && (!pin || (pin.endpoint === id && pin.revoked === 0));
      },
      accepts(bridge, id) {
        if (retiredEndpoints.has(id)) return false;
        const pin = byEndpoint.get(id) ?? byBridge.get(bridge);
        return pin ? pin.revoked === 0 && pin.bridge === bridge && pin.endpoint === id : mode !== 'pinned';
      },
    } : undefined,
    available, requireHybrid: mode !== 'prefer', cert, key, fingerprint,
    has: id => pinned.has(peerEndpointId(id)),
    remember(id) {
      const name = peerEndpointId(id);
      if (pinned.has(name)) return;
      // A directory entry is atomic. A failed write prevents admitting this connection.
      mkdirSync(join(dir, name), { mode: 0o700, recursive: true });
      pinned.add(name);
    },
  };
}
