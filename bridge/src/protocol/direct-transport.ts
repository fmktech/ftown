/** Frozen direct transport contract shared by the browser and bridge. See docs/plans/direct-transport-contract.md. */
export const DIRECT_PROTOCOL_VERSION = 1;
export const DATA_CHANNEL_LABEL = 'ftown';
/**
 * Connecting to a bridge's fixed address with no signaling. The browser never changes its own offer. It writes the bridge's side
 * of the exchange itself, giving the bridge an ICE username fragment (and password) of this prefix followed by the browser's own
 * ICE password. The bridge reads both of the browser's ICE credentials back out of the first STUN request, so nothing has to be
 * exchanged in advance except the bridge's address, port and certificate fingerprint.
 */
export const ADDRESSED_UFRAG_PREFIX = 'ftown+direct+v1/';
/**
 * Where a browser can reach this bridge without signaling, as `get_direct_address` answers it. Sent only inside the encrypted
 * command channel to an approved browser. None of it is a credential: it says where to knock, and the encrypted hello on the
 * connection still decides who the peer is.
 */
export interface DirectAddress {
  port: number;
  /** SHA-256 of the bridge's DTLS certificate, as SDP writes it. */
  fingerprint: string;
  /** The bridge's current non-loopback addresses (LAN, VPN). */
  addresses: string[];
}
export const MAX_DIRECT_ADDRESSES = 16;

/** The single data channel of an addressed connection: negotiated in advance on both sides, so no in-band open is needed. */
export const ADDRESSED_CHANNEL_ID = 0;
export const STUN_SERVERS = ['stun:stun.l.google.com:19302'];

export const PAIR_TIMEOUT_MS = 4_000;
export const PING_INTERVAL_MS = 15_000;
export const WATCH_HEARTBEAT_MS = 20_000;
export const WATCH_TTL_MS = 60_000;

/** Signaling + watch messages, published on the commands:rpc#{userId} channel. */
export type SignalType = 'webrtc_offer' | 'webrtc_answer' | 'webrtc_ice' | 'webrtc_close';

export interface SignalMessage {
  type: SignalType;
  /** Unique per connection attempt. */
  pairId: string;
  bridgeId: string;
  /** Unique per browser tab (uuid). */
  clientId: string;
  /** SDP (offer/answer) or JSON-serialized ICE candidate; empty for webrtc_close. */
  payload: string;
}

export interface WatchMessage {
  type: 'terminal_watch' | 'terminal_unwatch';
  sessionId: string;
  clientId: string;
}

export type DirectCommandMessage = SignalMessage | WatchMessage;

export function isSignalMessage(msg: { type?: string }): msg is SignalMessage {
  return (
    msg.type === 'webrtc_offer' ||
    msg.type === 'webrtc_answer' ||
    msg.type === 'webrtc_ice' ||
    msg.type === 'webrtc_close'
  );
}

export function isWatchMessage(msg: { type?: string }): msg is WatchMessage {
  return msg.type === 'terminal_watch' || msg.type === 'terminal_unwatch';
}

/** JSON text frames on the `ftown` DataChannel (ordered, reliable). */
export type DirectMessage =
  | { kind: 'hello'; clientId: string; protocolVersion: number }
  | { kind: 'hello_ack'; bridgeId: string; protocolVersion: number }
  /** Bridge → client, once the channel is authorized: what this channel offers beyond terminal frames. Unknown to older clients, which ignore it. */
  | { kind: 'capabilities'; commands: boolean; /** Input can be numbered, see `attach`. */ numberedInput?: boolean;
      /** `output` says how much of it was written. */ outputConfirms?: boolean;
      /** `settle` is answered. */ settles?: boolean }
  /**
   * A terminal that numbers its input names itself by a random `writer`, counts its attaches in `a`, and says the last number it has
   * `sent`. It is answered with `written`, and from then on its input is taken only from this connection.
   * `question`: only the answer is wanted, no screen, because the terminal's own attach follows. Older bridges send one.
   */
  | { kind: 'attach'; sessionId: string; writer?: string; a?: number; sent?: number; question?: true }
  /**
   * Client → bridge: answered with `settled` once all output printed before it, or a newer screen, is on its way: that comes first.
   * A client that knows this says so with its first one, right after `capabilities`; from then on its pings are answered at once.
   */
  | { kind: 'settle'; id: number }
  | { kind: 'settled'; id: number }
  /**
   * Bridge → client: `n` is the last input of this writer that was handed to the terminal. Nothing after it was, or will be before the
   * next attach. Comes at once after attach `a`, before the screen, and when input was refused. `unknown`: nobody can say any more.
   */
  | { kind: 'written'; sessionId: string; writer: string; a: number; n: number; unknown?: true }
  | { kind: 'detach'; sessionId: string }
  /** Full serialized screen; resets the output stream for the session. */
  | { kind: 'screen'; sessionId: string; data: string; seq: number; ask?: true }
  /** `ask`: also a ping, for a client that has sent `settle`. It answers with one `pong` when it has read this. */
  /** `n`: the last input that was handed to the terminal, of the writer that attached last on this channel. Older clients ignore it. */
  | { kind: 'output'; sessionId: string; data: string; seq: number; n?: number; ask?: true }
  | { kind: 'input'; sessionId: string; data: string; writer?: string; n?: number }
  | { kind: 'resize'; sessionId: string; cols: number; rows: number }
  | { kind: 'ping' }
  | { kind: 'pong' };

export interface TerminalDataHandlers {
  /** Incremental output chunk. */
  onOutput: (data: string) => void;
  /** Full screen resync; replaces terminal contents. */
  onScreen: (data: string) => void;
}
