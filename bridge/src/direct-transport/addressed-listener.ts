import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { IceUdpMuxListener, PeerConnection } from 'node-datachannel';
import { ADDRESSED_CHANNEL_ID, ADDRESSED_UFRAG_PREFIX } from './contract.js';
import type { DtlsIdentity } from './dtls-identity.js';
import type { DirectDataChannel, DirectPeerConnection } from './peer-manager.js';
import { retainChannel } from '../webrtc-channels.js';

/**
 * Accepts browsers that connect to the bridge's fixed UDP port without any signaling.
 *
 * A browser that remembers the bridge's address, port and certificate fingerprint writes both halves of the WebRTC exchange
 * itself and starts sending STUN checks. The first check arrives here for a username nobody is serving yet. It carries everything
 * the bridge needs: the browser's ICE username fragment, and, inside the fragment the browser chose for the bridge, the browser's
 * ICE password (see ADDRESSED_UFRAG_PREFIX). The bridge builds the matching connection and the check succeeds on its retry.
 *
 * Reaching this port proves nothing. The connection is handed to the peer manager, where the encrypted hello decides, as on every
 * other transport, who the peer is and what it may do.
 */

/** One STUN request for a username no connection is serving, as the mux reports it. */
export interface UnhandledStunRequest {
  /** The sender's ICE username fragment. */
  ufrag: string;
  /** The username fragment the sender addressed, which is the one it chose for this bridge. */
  localUfrag: string;
  host: string;
  port: number;
}
export interface AddressedMux {
  onUnhandledStunRequest(cb: (request: UnhandledStunRequest) => void): void;
  stop(): void;
}
/** The part of a node-datachannel PeerConnection an addressed connection uses (injectable for tests). */
export interface AddressedConnection extends DirectPeerConnection {
  setLocalDescription(type: string, init: { iceUfrag: string; icePwd: string }): void;
  createDataChannel(label: string, config: { negotiated: boolean; id: number }): DirectDataChannel;
  onIceStateChange(cb: (state: string) => void): void;
  iceState(): string;
}
export interface AddressedConnectionConfig {
  iceServers: string[];
  enableIceUdpMux: true;
  portRangeBegin: number;
  portRangeEnd: number;
  disableFingerprintVerification: true;
  disableAutoNegotiation: true;
  certificatePemFile: string;
  keyPemFile: string;
}

/** One kind of name at the port, with places of its own. */
export interface AddressedDoor<Who> {
  /** Who knocks, or null for a request that is not for this door. Asked before anything is built. */
  read(request: UnhandledStunRequest): (Knock & { who: Who }) | null;
  /** Takes the connection over; false means it was refused and is closed here. */
  adopt(pc: DirectPeerConnection, channel: DirectDataChannel, knock: Knock & { who: Who; pairId: string }): boolean;
  /** Gives up a connection that was taken over, because its browser did not answer. It is closed here as well. */
  drop?(pairId: string): void;
  answered?(knock: Knock): void;
}
/** `serverUfrag`: the name the browser chose for this computer, which is its password as well. */
export interface Knock { clientUfrag: string; clientPwd: string; serverUfrag: string; host: string; port: number }

export interface AddressedListenerOptions {
  port: number;
  identity: DtlsIdentity;
  /** Takes the connection over; false means it was refused and is closed here. */
  adopt: (pc: DirectPeerConnection, channel: DirectDataChannel, pairId: string) => boolean;
  /** Gives up a connection that was taken over, because its browser did not answer. It is closed here as well. */
  drop?: (pairId: string) => void;
  muxFactory?: (port: number) => AddressedMux;
  connectionFactory?: (name: string, config: AddressedConnectionConfig) => AddressedConnection;
  now?: () => number;
  log?: (message: string) => void;
}

/** RFC 5245 ice-char. */
const ICE_CHARS = /^[A-Za-z0-9+/]+$/;
const MAX_ICE_CHARS = 256;
/** A STUN check is retransmitted until answered; the same one must not start a second connection. */
const SEEN_FOR_MS = 30_000;
const MAX_SEEN = 1_024;
/** Connections one address may complete within SEEN_FOR_MS. */
const MAX_PER_HOST = 16;
/**
 * A connection waits until the browser has answered the bridge's own check. A browser does so within a few round trips; when its
 * answers were lost, its next check starts anew. Newer connections take the place of the oldest waiting ones.
 */
export const ANSWER_TIMEOUT_MS = 2_500;
export const MAX_WAITING = 16;
export const MAX_WAITING_PER_HOST = 4;
/** Connections built per second over a longer time, and at once. */
const BUILDS_PER_SECOND = 32;
const BUILD_BURST = 64;

const stands = (iceState: string) => iceState === 'connected' || iceState === 'completed';

interface Waiting { knock: Knock; pairId: string; pc: AddressedConnection; timer: ReturnType<typeof setTimeout> }

/**
 * The pair id of an addressed connection. Both sides derive it from the browser's ICE credentials, so the encrypted channel is
 * bound to this very connection without either side having to announce an id first.
 */
export function addressedPairId(clientUfrag: string, clientPwd: string): string {
  return `a${createHash('sha256').update(`${clientUfrag}:${clientPwd}`, 'utf8').digest('base64url')}`;
}

/** Whether name, address and port of the sender are what they should be. They are written into the offer. */
export function validSender({ ufrag, host, port }: UnhandledStunRequest): boolean {
  return typeof ufrag === 'string' && ufrag.length >= 4 && ufrag.length <= MAX_ICE_CHARS && ICE_CHARS.test(ufrag)
    && isIP(host) !== 0 && Number.isInteger(port) && port >= 1 && port <= 65_535;
}

/** The browser's credentials from one unhandled STUN request, or null when the request is not a well-formed one of ours. */
export function parseAddressedRequest(request: UnhandledStunRequest): Knock | null {
  const { ufrag: clientUfrag, localUfrag: serverUfrag, host, port } = request;
  if (typeof clientUfrag !== 'string' || typeof serverUfrag !== 'string' || typeof host !== 'string') return null;
  if (!serverUfrag.startsWith(ADDRESSED_UFRAG_PREFIX) || serverUfrag.length > MAX_ICE_CHARS || !ICE_CHARS.test(serverUfrag)) return null;
  const clientPwd = serverUfrag.slice(ADDRESSED_UFRAG_PREFIX.length);
  if (clientPwd.length < 22) return null;
  if (!validSender(request)) return null;
  return { clientUfrag, clientPwd, serverUfrag, host, port };
}

/**
 * The offer the browser would have sent, rebuilt from its STUN request. The fingerprint is a placeholder: the bridge does not
 * verify the browser's certificate (it cannot know it), and relies on the encrypted hello instead.
 */
export function inferredOffer(peer: { clientUfrag: string; clientPwd: string; host: string; port: number }): string {
  const family = isIP(peer.host) === 6 ? 'IP6' : 'IP4';
  return ['v=0', `o=- 0 0 IN ${family} ${peer.host}`, 's=-', 't=0 0',
    `m=application ${peer.port} UDP/DTLS/SCTP webrtc-datachannel`, `c=IN ${family} ${peer.host}`,
    'a=mid:0', 'a=setup:active', `a=ice-ufrag:${peer.clientUfrag}`, `a=ice-pwd:${peer.clientPwd}`,
    `a=fingerprint:sha-256 ${Array<string>(32).fill('00').join(':')}`, 'a=sctp-port:5000', 'a=max-message-size:262144',
    `a=candidate:1 1 UDP 1 ${peer.host} ${peer.port} typ host`, 'a=end-of-candidates', ''].join('\r\n');
}

type Build = (pairId: string, knock: Knock) => AddressedConnection;

class Door<Who> {
  /** Connections whose browser has not answered yet, by browser credentials, oldest first. */
  private readonly waiting = new Map<string, Waiting>();
  /** Requests that are settled, by browser credentials, with when and from where. A refused one has no `host` to count for. */
  private readonly seen = new Map<string, { at: number; host?: string }>();
  private builds = BUILD_BURST;
  private buildsAt = -Infinity;

  constructor(private readonly door: AddressedDoor<Who>, private readonly build: Build, private readonly now: () => number) {}

  close(): void { for (const key of [...this.waiting.keys()]) this.giveUp(key); }

  accept(request: UnhandledStunRequest): boolean {
    const knock = this.door.read(request);
    if (!knock) return false;
    const now = this.now();
    for (const [key, entry] of this.seen) if (now - entry.at >= SEEN_FOR_MS) this.seen.delete(key);
    const key = `${knock.clientUfrag}:${knock.clientPwd}`;
    if (this.waiting.has(key) || this.seen.has(key)) return true;
    let fromHost = 0;
    for (const entry of this.seen.values()) if (entry.host === knock.host) fromHost++;
    if (fromHost >= MAX_PER_HOST || this.seen.size >= MAX_SEEN || !this.mayBuild(now)) return true;
    this.makeRoom(knock.host);

    const pairId = addressedPairId(knock.clientUfrag, knock.clientPwd);
    const pc = this.build(pairId, knock);
    try {
      pc.onIceStateChange(state => {
        if (stands(state)) this.answered(key);
        else if (state === 'failed') this.giveUp(key);
      });
      const channel = pc.createDataChannel('', { negotiated: true, id: ADDRESSED_CHANNEL_ID });
      retainChannel(channel);
      pc.setRemoteDescription(inferredOffer(knock), 'offer');
      // The bridge answers under the name the browser gave it; that name is also its password.
      pc.setLocalDescription('answer', { iceUfrag: knock.serverUfrag, icePwd: knock.serverUfrag });
      if (!this.door.adopt(pc, channel, { ...knock, pairId })) {
        this.seen.set(key, { at: now });
        pc.close();
        return true;
      }
      // After a standstill of this process the timer can come before the news that the browser has answered long ago.
      const timer = setTimeout(() => { if (stands(pc.iceState())) this.answered(key); else this.giveUp(key); }, ANSWER_TIMEOUT_MS);
      timer.unref?.();
      this.waiting.set(key, { knock, pairId, pc, timer });
    } catch (error) {
      this.seen.set(key, { at: now });
      try { pc.close(); } catch { /* already gone */ }
      throw error;
    }
    return true;
  }

  /** The browser proved that it receives at its address: only now does the connection count for that address. */
  private answered(key: string): void {
    const entry = this.waiting.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.waiting.delete(key);
    this.seen.set(key, { at: this.now(), host: entry.knock.host });
    this.door.answered?.(entry.knock);
  }

  /** Frees the place of a connection whose browser did not answer. Its next check may start a new one. */
  private giveUp(key: string): void {
    const entry = this.waiting.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.waiting.delete(key);
    this.door.drop?.(entry.pairId);
    try { entry.pc.close(); } catch { /* already gone */ }
  }

  private makeRoom(host: string): void {
    const own = [...this.waiting].filter(([, entry]) => entry.knock.host === host);
    if (own.length >= MAX_WAITING_PER_HOST) this.giveUp(own[0][0]);
    else if (this.waiting.size >= MAX_WAITING) this.giveUp(this.waiting.keys().next().value!);
  }

  private mayBuild(now: number): boolean {
    this.builds = Math.min(BUILD_BURST, this.builds + Math.max(0, now - this.buildsAt) / 1000 * BUILDS_PER_SECOND);
    this.buildsAt = now;
    if (this.builds < 1) return false;
    this.builds--;
    return true;
  }
}

export class AddressedListener {
  readonly port: number;
  private readonly log: (message: string) => void;
  private readonly mux: AddressedMux;
  private readonly build: Build;
  private readonly now: () => number;
  private readonly doors: { accept(request: UnhandledStunRequest): boolean; close(): void }[] = [];
  private stopped = false;

  constructor(options: AddressedListenerOptions) {
    this.port = options.port;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (message => console.log(message));
    const connect = options.connectionFactory ?? ((name, config) => new PeerConnection(name, config) as unknown as AddressedConnection);
    this.build = pairId => connect(`ftown-addressed-${pairId.slice(0, 12)}`, { iceServers: [], enableIceUdpMux: true, portRangeBegin: this.port, portRangeEnd: this.port,
      disableFingerprintVerification: true, disableAutoNegotiation: true, certificatePemFile: options.identity.certPath, keyPemFile: options.identity.keyPath });
    this.open<null>({
      read: request => { const peer = parseAddressedRequest(request); return peer && { ...peer, who: null }; },
      adopt: (pc, channel, { pairId }) => options.adopt(pc, channel, pairId), drop: options.drop,
    });
    this.mux = (options.muxFactory ?? (port => new IceUdpMuxListener(port, '0.0.0.0') as unknown as AddressedMux))(options.port);
    this.mux.onUnhandledStunRequest(request => {
      if (this.stopped) return;
      try { this.doors.some(door => door.accept(request)); } catch (error) { this.log(`[DirectTransport] Addressed connection failed: ${error instanceof Error ? error.message : String(error)}`); }
    });
  }

  /** Also takes connections of another kind. What waits at one door takes no place at another. */
  open<Who>(door: AddressedDoor<Who>): void { this.doors.push(new Door(door, this.build, this.now)); }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const door of this.doors) door.close();
    try { this.mux.stop(); } catch { /* already stopped */ }
  }
}
