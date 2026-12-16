import type { SessionStatus } from '@/types';

/**
 * Derive the status shown by the dashboard from both available transport planes.
 * Centrifugo presence remains the fallback signal; an attached Local/P2P path is
 * authoritative for liveness when cloud presence is temporarily absent.
 */
export function deriveSessionReachabilityStatus(
  status: SessionStatus,
  bridgeId: string,
  cloudBridgeIds: ReadonlySet<string>,
  directlyReachableBridgeIds: ReadonlySet<string>,
): SessionStatus {
  if (
    status === 'running' &&
    cloudBridgeIds.size > 0 &&
    !cloudBridgeIds.has(bridgeId) &&
    !directlyReachableBridgeIds.has(bridgeId)
  ) {
    return 'disconnected';
  }
  return status;
}

/** Whether a session's computer can be reached right now. The session's own status is left untouched. */
export type SessionReachability = 'live' | 'offline';

export interface ReachabilityInputs {
  /** False until the first presence result has arrived; nothing is offline before then. */
  presenceLoaded: boolean;
  /** Bridges reachable by any path: relay presence, a direct attachment, or a gateway peer route. */
  reachableBridgeIds: ReadonlySet<string>;
}

export function deriveSessionReachability(bridgeId: string, inputs: ReachabilityInputs): SessionReachability {
  if (!inputs.presenceLoaded) return 'live';
  return inputs.reachableBridgeIds.has(bridgeId) ? 'live' : 'offline';
}

/** Union of every path that counts as reachable: relay presence, direct attachments and gateway routes. */
export function reachableBridgeIds(...sources: Iterable<string>[]): Set<string> {
  const ids = new Set<string>();
  for (const source of sources) for (const id of source) ids.add(id);
  return ids;
}

export interface OfflineBridge { lastSeen?: number }

/** The offline subset of the given bridge ids, each with the last time this browser saw it. */
export function deriveOfflineBridges(bridgeIds: Iterable<string>, inputs: ReachabilityInputs,
  lastSeen: ReadonlyMap<string, number>): Map<string, OfflineBridge> {
  const offline = new Map<string, OfflineBridge>();
  for (const id of bridgeIds) {
    if (offline.has(id) || deriveSessionReachability(id, inputs) === 'live') continue;
    offline.set(id, { lastSeen: lastSeen.get(id) });
  }
  return offline;
}

export function formatLastSeen(lastSeen: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - lastSeen) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Short badge label, e.g. "Offline · last seen 5m ago". */
export function offlineLabel(bridge: OfflineBridge, now = Date.now()): string {
  return bridge.lastSeen ? `Offline · last seen ${formatLastSeen(bridge.lastSeen, now)}` : 'Offline';
}

/** Full notice for the terminal and preview, e.g. "laptop is offline (last seen 5m ago). Reconnects automatically." */
export function offlineNotice(computerName: string, bridge: OfflineBridge, now = Date.now()): string {
  const seen = bridge.lastSeen ? ` (last seen ${formatLastSeen(bridge.lastSeen, now)})` : '';
  return `${computerName} is offline${seen}. Reconnects automatically.`;
}
