/** Local CLI to its own bridge: add, list and stop forwards. Never reachable from another device. */
export const PORT_FORWARD_LOCAL = '/api/forward';
/** Bridge link only: opens one TCP connection to a port on the receiving bridge's own computer. */
export const PORT_FORWARD_WIRE = '/api/peers/port';

/** Largest whole binary frame: 16-byte stream id, 1-byte kind, payload. */
export const PORT_FORWARD_MAX_FRAME = 60 * 1024;
export const PORT_FORWARD_HEADER = 17;
export const PORT_FORWARD_MAX_PAYLOAD = PORT_FORWARD_MAX_FRAME - PORT_FORWARD_HEADER;
/** Frame kinds. CREDIT carries a uint32 BE byte count; FIN and RESET carry nothing. */
export const PORT_FORWARD_DATA = 0;
export const PORT_FORWARD_CREDIT = 1;
export const PORT_FORWARD_FIN = 2;
export const PORT_FORWARD_RESET = 3;

/** Uncredited DATA payload bytes, and DATA frames, allowed per stream and direction. */
export const PORT_FORWARD_WINDOW = 1024 * 1024;
export const PORT_FORWARD_MAX_UNCREDITED_FRAMES = 1024;
/** The receiver returns CREDIT once this many bytes, or this many frames, were accepted by its TCP socket. */
export const PORT_FORWARD_CREDIT_BATCH = 256 * 1024;
export const PORT_FORWARD_CREDIT_FRAMES = 256;

export type PortForwardNetwork = 'lan' | 'webrtc' | 'forwarded';

/** The sealed wire request. The receiving bridge always connects to its own loopback, so there is no host. */
export interface PortForwardOpen { type: 'open'; streamId: string; port: number }

export interface PortForwardLink {
  bridgeId: string;
  endpointId: string;
  /** Names one exact link; frames, requests and holds for a stream never use another. */
  channel: string;
  network: PortForwardNetwork;
  /** Name of the bridge that carries a forwarded link. */
  via?: string;
}

/** Links to other bridges: implemented over PeerLinks in the bridge and by a fake in tests. */
export interface PortForwardLinks {
  /** The preferred open link, at once when there is one; otherwise dials. `error` is a plain sentence for the user. */
  connect(bridge: string, kind: 'user' | 'on-demand'): Promise<PortForwardLink | { error: string }>;
  /**
   * Sends the sealed request on exactly that link; rejects if it is gone. An abort gives up a request that was not sent yet; one that
   * was sent still settles with its answer, because the other end may have opened a connection.
   */
  request(endpointId: string, channel: string, body: unknown, signal: AbortSignal): Promise<{ status: number }>;
  send(endpointId: string, channel: string, frame: Buffer, signal: AbortSignal): Promise<void>;
  isOpen(endpointId: string, channel: string): boolean;
  /** Keeps the link from idling out while a stream is open; returns the release. */
  hold(channel: string): () => void;
  /**
   * Display name of a bridge, given its bridge id or the endpoint id of a link; null only when a current roster no longer lists it,
   * undefined while the roster is unknown.
   */
  bridgeName(id: string): string | null | undefined;
}

export interface PortForwardTimings {
  /** Listening end: the whole wait for the answer to one open request. */
  openMs: number;
  /** Serving end: the whole TCP connect, over both loopback addresses. */
  connectMs: number;
  /** One send() on a link. A backstop: the link itself fails a send that makes no progress, but one that waits its turn may take long. */
  sendMs: number;
  /** Delay before CREDIT below both batch limits is returned. */
  creditIdleMs: number;
  /** Either end of an aborted stream: the longest it may take to hand on the data that came before the abort. */
  flushMs: number;
  /** Between attempts to listen on a saved forward's local port. */
  retryMs: number;
  /** TCP keepalive delay on both sockets. */
  keepAliveMs: number;
  setTimer(callback: () => void, delayMs: number): () => void;
}

export interface PortForwardLimits { forwards: number; streamsPerLink: number; streams: number }

export interface PortForwarderOptions {
  links: PortForwardLinks;
  /** File that holds the forwards across restarts. */
  file: string;
  /** False refuses every open from other bridges; forwards of this bridge still work. */
  enabled: boolean;
  /** Ports the bridge itself listens on, read at every open. The forwarder adds its own local ports. */
  ownPorts(): Iterable<number>;
  timings?: Partial<PortForwardTimings>;
  /** May only lower the defaults. */
  limits?: Partial<PortForwardLimits>;
  log?(line: string): void;
}

/** `listening` accepts connections, `error` could not take its local port and retries, `removed` lost its bridge for good. */
export type PortForwardState = 'listening' | 'error' | 'removed';

export interface PortForwardInfo {
  id: string;
  localPort: number;
  bridge: { id: string; name: string };
  remotePort: number;
  state: PortForwardState;
  /** Why it is not listening, or why the latest connection failed. */
  detail?: string;
  /** Open connections now. */
  connections: number;
  /** Payload to and from the other bridge since this bridge started. */
  bytesSent: number;
  bytesReceived: number;
}

/** Body of a PORT_FORWARD_LOCAL request. */
export type PortForwardCommand =
  | { action: 'add'; bridge: string; port: number; localPort?: number }
  | { action: 'list' }
  | { action: 'stop'; id: string };

/** What answered on the remote port when the forward was created. */
export type PortForwardProbe = 'listening' | 'nothing' | 'unconfirmed';

export interface PortForwardAdded {
  forward: PortForwardInfo;
  network: PortForwardNetwork;
  via?: string;
  remote: PortForwardProbe;
}

export interface PortForwardList { forwards: PortForwardInfo[] }

/** 200 bodies are PortForwardAdded, PortForwardList and `{ stopped: id }`; every other status carries `error`. */
export type PortForwardReply =
  | { status: 200; body: PortForwardAdded | PortForwardList | { stopped: string } }
  | { status: 400 | 404 | 409 | 502; body: { error: string } };
