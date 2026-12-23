import type { PeerControl } from './peer-control.js';
import type { OuterLinks } from './peer-forward.js';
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
