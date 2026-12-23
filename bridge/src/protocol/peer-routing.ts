import type { SecureEnvelope } from '../security/protocol.js';

/** A browser packet can traverse one authenticated bridge link to its destination. */
export const PEER_BROWSER_PACKET = '/api/peers/browser-packet';
export const PEER_RENDEZVOUS_PATH = '/api/peers/rendezvous';
/** Opens a tunnel between two bridges through a third, which carries traffic it cannot read. */
export const PEER_FORWARD_PATH = '/api/peers/forward';
export const PEER_ROUTE_LIMIT = 64;

export interface ForwardPeerPacketPayload {
  bridgeId: string;
  targetBridgeId: string;
  packet: SecureEnvelope;
}

export function peerRouteChannel(gatewayId: string, targetId: string): string {
  return `direct:peer-hop:${gatewayId}:${targetId}`;
}

/** Commands permitted to cross the account rendezvous service, including trust recovery. */
const relayControls = new Set([
  'webrtc_offer', 'webrtc_answer', 'webrtc_ice', 'webrtc_close',
  'ledger_head', 'ledger_chain', 'security_devices', 'security_invite', 'security_revoke',
]);

export function isRelayControlCommand(command: string): boolean {
  return relayControls.has(command);
}

/** The owner still classifies and authorizes every command using the original browser principal. */
export function isPeerRoutedCommand(command: string): boolean {
  // A bridge update starts only after delivery on the owner's own transport.
  return command !== 'update_bridge' && !isRelayControlCommand(command) && command !== 'terminal_watch' && command !== 'terminal_unwatch'
    && command !== 'get_peer_routes' && command !== 'forward_peer_packet';
}
