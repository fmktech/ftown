import type { TerminalDataHandlers } from '@ftown/protocol/direct-transport';

export * from '@ftown/protocol/direct-transport';

/** How long a connection to a remembered address may take. The address either answers at once or is not reachable from here. */
export const ADDRESSED_TIMEOUT_MS = 2_500;
/** Loopback WS rung: TCP connect + hello round-trip budget on 127.0.0.1. */
export const LOOPBACK_TIMEOUT_MS = 1_500;

/**
 * Local-rung reachability info a bridge advertises inside its bridges:presence
 * connInfo. Presence visibility is scoped to the owning user's JWT, so nonce
 * possession + loopback reachability proves same user, same machine (L2).
 */
export interface BridgeLocalAdvert {
  localPort: number;
  /** Legacy fixture compatibility; never authorization or transmitted. */
  localNonce?: string;
}

export type TerminalTransportMode = 'direct' | 'local' | 'centrifugo' | 'connecting' | 'unavailable';

/**
 * Why a terminal lost or could not establish its direct connection. `null` when direct
 * (or not yet resolved). UI-only diagnostic — additive extension to the
 * frozen wire contract above (no wire-format change), following the same
 * precedent as `onNewWatcher`.
 */
export type FallbackReason = 'pairing_failed' | 'peer_lost' | null;

/**
 * The ONLY surface useTerminal may consume. Implemented by HybridTerminalTransport.
 * Enforces R1 (single active path per session, resync on every switch) and R3
 * (direct-attached sessions neither subscribe to terminal:* nor send watch heartbeats).
 */
export interface TerminalTransportApi {
  /** Returns an unsubscribe function. Idempotent per (sessionId, handlers) pair. */
  subscribeTerminal(
    sessionId: string,
    bridgeId: string,
    handlers: TerminalDataHandlers,
  ): () => void;
  sendInput(sessionId: string, data: string): void;
  sendResize(sessionId: string, cols: number, rows: number): void;
  /** True as soon as no typed input to this bridge waits for its confirmation; false when the connection ended before. */
  inputSettled?(bridgeId: string): Promise<boolean>;
  getMode(sessionId: string): TerminalTransportMode;
  onModeChange(cb: (sessionId: string, mode: TerminalTransportMode) => void): () => void;
  /** Bridge ids with a currently attached Local or P2P transport. */
  getDirectlyReachableBridgeIds(): string[];
  /** Fires when a bridge gains or loses its direct Local/P2P path. */
  onBridgeReachabilityChange(cb: (bridgeId: string, reachable: boolean) => void): () => void;
  /** Reports the current bridges offering dashboard commands over an attached Local/P2P channel, then every change. */
  onDirectCommandBridgesChange(cb: (bridgeIds: readonly string[]) => void): () => void;
  /** Why the direct connection is unavailable; `null` for direct/connecting. */
  getFallbackReason(sessionId: string): FallbackReason;
  dispose(): void;
}

/** How long after a direct channel connects the client waits to hear whether the bridge serves commands on it. */
export const COMMANDS_ANNOUNCE_MS = 1_500;

/** A command that never left this client on the direct channel; sending it another way cannot duplicate it. */
export class DirectUnsentError extends Error {
  constructor() { super('Direct command was not sent'); this.name = 'DirectUnsentError'; }
}

/** One command in flight on a direct channel: `sent` settles when it has left (or could not), `answer` with the bridge's reply. */
export interface DirectCommandHandle<T> { sent: Promise<void>; answer: Promise<T> }
