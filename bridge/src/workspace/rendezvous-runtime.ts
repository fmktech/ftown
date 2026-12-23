import type { LocalApiServer } from '../local-api-server.js';
import type { PeerControl, PeerSecurity } from '../peer-control.js';
import type { PeerLinks } from '../peer-link.js';
import type { WorkspaceRuntime } from './runtime.js';
import { WorkspaceRendezvous } from './rendezvous.js';

interface Options {
  localOnly: boolean;
  brokerOrigin: string;
  presence: boolean;
}

/** Adds a signal-only fallback after verified LAN routes. The caller starts inbound polling once the bridge is ready. */
export function attachWorkspaceRendezvous(
  workspace: WorkspaceRuntime, security: PeerSecurity, links: PeerLinks,
  control: PeerControl, api: LocalApiServer, options: Options,
): WorkspaceRendezvous {
  const rendezvous: WorkspaceRendezvous = new WorkspaceRendezvous({
    ...options,
    dataDir: workspace.dataDir,
    snapshot: () => workspace.snapshot,
    memberId: workspace.identity.endpoint.id,
    signingKey: workspace.tls.independentTrust!.key,
    // Introductions count pinned links of their own only; a forwarded link never makes a bridge an introducer.
    linked: () => security.peerBridges().filter(peer => links.physicalProtection(peer.bridgeId) === 'pinned-pq-tls').map(peer => peer.endpoint.id),
    accept: (memberId, { pairId, sdp }, publicIce) => {
      const peer = security.peerBridges().find(candidate => candidate.endpoint.id === memberId);
      if (!peer) return Promise.reject(new Error('Workspace peer unavailable'));
      return links.accept(peer, pairId, sdp, publicIce && rendezvous.publicIceAllowed);
    },
    introduce: (via, message, signal) => control.directRendezvous(via, message, signal),
  });
  control.setWorkspaceRendezvous(rendezvous);
  api.setWorkspaceRendezvous(rendezvous);
  return rendezvous;
}
