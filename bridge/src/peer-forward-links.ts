import type { LocalApiServer } from './local-api-server.js';
import type { PeerControl, PeerSecurity } from './peer-control.js';
import { PeerForwarder, type OuterLinks } from './peer-forward.js';
import type { PeerLinks } from './peer-link.js';
import type { LedgerBridge } from './security/ledger/protocol.js';

/**
 * The forwarder's outer links over this bridge's own pinned links. Channels are the names this bridge receives on, so a tunnel leg
 * bound at setup matches the frames that later arrive on the same link. Setup requests travel on exactly the link they name.
 */
export function peerForwardLinks(links: Pick<PeerLinks, 'forwardChannel' | 'isForwardChannel' | 'forwardRequestChannel' | 'sendForward'>,
  control: Pick<PeerControl, 'forwardRequest'>, selfEndpointId: string, peers: () => LedgerBridge[]): OuterLinks {
  return {
    physical: endpointId => links.forwardChannel(endpointId),
    isPhysical: (endpointId, channel) => links.isForwardChannel(endpointId, channel),
    send: (endpointId, channel, frame, signal) => links.sendForward(endpointId, channel, frame, signal),
    request: async (endpointId, channel, body, signal) => {
      const target = links.forwardRequestChannel(endpointId, channel);
      if (!target) throw new Error('Forward link closed');
      return control.forwardRequest(target.bridgeId, target.channel, body, signal);
    },
    // This bridge is a member too, although the peer list leaves it out.
    isBridge: endpointId => endpointId === selfEndpointId || peers().some(peer => peer.endpoint.id === endpointId),
  };
}

/**
 * Tunnels through another bridge of the account, end-to-end pinned: this bridge opens them for its own requests and accepts them. It
 * also carries them for others unless FTOWN_PEER_FORWARD=0.
 */
export function attachPeerForwarding(security: PeerSecurity & { endpoint: { id: string } }, links: PeerLinks, control: PeerControl,
  api: Pick<LocalApiServer, 'setPeerForwarder'>, env: { FTOWN_PEER_FORWARD?: string }): PeerForwarder {
  const forwarder = new PeerForwarder({
    selfEndpointId: security.endpoint.id,
    links: peerForwardLinks(links, control, security.endpoint.id, () => security.peerBridges()),
    enabled: env.FTOWN_PEER_FORWARD !== '0',
    adopt: (peer, tunnelId, raw, server, via) => links.adoptForwarded(peer, tunnelId, raw, server, via),
  });
  links.setForwarder(forwarder);
  links.onOpen(peer => control.linkOpened(peer));
  control.setForwarding(forwarder);
  api.setPeerForwarder(forwarder);
  return forwarder;
}
