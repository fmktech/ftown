import type { SecureEnvelope } from '../security/protocol.js';

/** A browser packet can traverse one authenticated bridge link to its destination. */
export const PEER_BROWSER_PACKET = '/api/peers/browser-packet';
export const PEER_ROUTE_LIMIT = 64;

export interface ForwardPeerPacketPayload {
  bridgeId: string;
  targetBridgeId: string;
  packet: SecureEnvelope;
}

export function peerRouteChannel(gatewayId: string, targetId: string): string {
  return `direct:peer-hop:${gatewayId}:${targetId}`;
}

const routableCommands = new Set([
  'list_sessions', 'get_attention_summary', 'get_session_attention',
  'answer_session_attention', 'resolve_session_attention', 'send_message',
]);

export function isPeerRoutedCommand(command: string): boolean {
  return routableCommands.has(command);
}
