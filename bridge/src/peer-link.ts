import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';
import { PeerConnection } from 'node-datachannel';
import { ICE_DISCONNECT_GRACE_MS, STUN_SERVERS } from './direct-transport/contract.js';
import type { InboundTransportContext, SecureEnvelope } from './security/protocol.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import { parseSecureEnvelope } from './security/crypto.js';
import { ROSTER_PREFIX, type RosterSync, type RosterSyncLink } from './workspace/peer-sync.js';
import { wrapPeerTlsChannel } from './peer-tls-channel.js';
import { privateHost } from './peer-lan-address.js';
import { FrameAssembler, MAX_MESSAGE_CHARS, frameMessage } from './direct-transport/framing.js';
import type { PeerForwarder } from './peer-forward.js';
import type { PortForwarder } from './port-forward.js';
import { closeChannel, retainChannel, retainReceivedChannel } from './webrtc-channels.js';

export { FrameAssembler, frameMessage };

/**
 * Direct bridge-to-bridge links.
 *
 * Two bridges of one account exchange cross-bridge requests over a WebRTC DataChannel instead of the relay. The relay carries only
 * the link setup: ONE sealed request/answer pair (`POST /api/peers/link`, the offer and the answer each with all ICE candidates
 * already gathered), authenticated like any other cross-bridge request. Because both session descriptions travel sealed between the
 * two ledger-listed bridge keys, the DTLS fingerprints and the optional hybrid TLS certificate fingerprints are authenticated.
 * Peers that advertise hybrid TLS establish it inside the DataChannel before releasing application messages.
 *
 * The link carries the same HPKE-sealed envelopes the relay would (hello/welcome, application/response); nothing is trusted because
 * of the link itself. Each direction is bound to its own channel name, `direct:bridge-link:<receiving bridgeId>:<pairId>`, so an
 * envelope sealed for the relay is not acceptable on a link and vice versa. Either bridge may send requests on an open link.
 *
 * Links open on demand and close when connectivity is lost or after an idle period. Account application requests need a data link.
 */

export const PEER_LINK_LABEL = 'ftown-bridge';
export const PEER_LINK_TRANSPORT = 'bridge-link' as const;
export const peerLinkChannel = (receivingBridgeId: string, pairId: string): string => `direct:${PEER_LINK_TRANSPORT}:${receivingBridgeId}:${pairId}`;

const MAX_INBOUND_IN_FLIGHT = 32;
const MAX_PENDING = 256;
const MAX_LINKS = 32;
/** The only one-byte binary frame on a link: it counts as traffic and is handed to nobody. */
const KEEPALIVE = Buffer.of(0);
/** Binary frames wait while more than this is buffered on the channel. */
const SEND_BUFFER_LIMIT = 2 * 1024 * 1024;
const SEND_POLL_MS = 2;
/** A link with data to send closes after this long without life. Node reports a TCP batch as sent only when all of it is, which can take most of a minute. */
const LINK_STALL_MS = 60_000;
const HELD_CHECK_MS = 5_000;
/** So many requests one after another without an answer close a link, even while other things arrive on it. */
const MAX_UNANSWERED = 3;
/** An answer to one of the last requests that ran out of time is still recognised. */
const MAX_EXPIRED = 32;
/** A check that runs this much too late means that the process did not run: the computer slept. */
const SLEPT_MS = 10_000;
export const MAX_LINK_SDP_CHARS = 20_000;

const HYBRID_ATTRIBUTE = 'a=x-ftown-peer-tls';
const SHA256_FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;

type LinkProtection = 'pinned-pq-tls' | 'hybrid-tls' | 'classical';
/** How a link reaches its peer. 'forwarded' runs end-to-end pinned TLS through another bridge, which cannot read it. */
export type PeerLinkNetwork = 'lan' | 'webrtc' | 'forwarded';
/** One exact open link, named by the channel this bridge receives on. */
export interface PeerLinkName {
  endpointId: string;
  channel: string;
  network: PeerLinkNetwork;
  /** Carrier's label (or id) for a forwarded link. */
  via?: string;
}
const NETWORK_RANK: Record<PeerLinkNetwork, number> = { lan: 0, webrtc: 1, forwarded: 2 };

export class PeerLinkRefusedError extends Error {
  constructor() { super('Peer link refused'); this.name = 'PeerLinkRefusedError'; }
}

export type PeerLinkSignal = (offer: { pairId: string; sdp: string }) => Promise<{ sdp: string }>;

export interface PeerLinkDialOptions {
  publicIce?: boolean;
  discovery?: 'on-demand' | 'background' | 'user';
  remoteFallback?: PeerLinkSignal;
}

interface LinkTlsIdentity {
  cert: string;
  key: string;
  localFingerprint: string;
  pin?: string;
}

interface NegotiatedTls extends Omit<LinkTlsIdentity, 'pin'> {
  peerFingerprint: string;
  requireMlDsa: boolean;
}

/** The outer authenticated offer/answer covers this session-level SDP attribute. Never pass it to libdatachannel. */
function readDescription(sdp: string): { sdp: string; fingerprint?: string } {
  if (!sdp || sdp.length > MAX_LINK_SDP_CHARS || /\r(?!\n)/.test(sdp)) throw new Error('Invalid link description');
  const lines = sdp.split(/\r?\n/);
  let media = false;
  let fingerprint: string | undefined;
  const retained = lines.filter(line => {
    if (line.startsWith('m=')) media = true;
    if (!line.trimStart().toLowerCase().startsWith(HYBRID_ATTRIBUTE)) return true;
    const prefix = HYBRID_ATTRIBUTE + ':1 ';
    const value = line.slice(prefix.length);
    if (media || fingerprint || !line.startsWith(prefix) || !SHA256_FINGERPRINT.test(value)) throw new Error('Invalid peer TLS capability');
    fingerprint = value;
    return false;
  });
  return { sdp: fingerprint ? retained.join(sdp.includes('\r\n') ? '\r\n' : '\n') : sdp, fingerprint };
}

const HOST_CANDIDATE = /^a=candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ host(?:\s|$)/i;
const SRFLX_CANDIDATE = /(?:^|\s)typ\s+srflx(?:\s|$)/im;

/** Local-only links keep host candidates that privateHost() accepts, IPv4 link-local included. Public, IPv6 link-local, reflexive, and relay addresses stay out of both descriptions. */
function retainPrivateHosts(sdp: string): string {
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
  return sdp.split(/\r?\n/).filter(line => {
    if (!line.toLowerCase().startsWith('a=candidate:')) return true;
    const match = HOST_CANDIDATE.exec(line);
    return match !== null && privateHost(match[1]);
  }).join(newline);
}

/** A local-only description we emit also hides the connection address: every c= line names no host. */
function localOnlyDescription(sdp: string): string {
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
  return retainPrivateHosts(sdp).split(/\r?\n/).map(line => line.startsWith('c=') ? 'c=IN IP4 0.0.0.0' : line).join(newline);
}

function hasSrflx(sdp: string): boolean {
  return SRFLX_CANDIDATE.test(sdp);
}

function advertise(sdp: string, fingerprint?: string): string {
  if (fingerprint === undefined) return sdp;
  if (!SHA256_FINGERPRINT.test(fingerprint) || readDescription(sdp).fingerprint) throw new Error('Invalid local peer TLS capability');
  const media = /^m=/m.exec(sdp);
  if (!media) throw new Error('Invalid local link description');
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
  const result = sdp.slice(0, media.index) + HYBRID_ATTRIBUTE + ':1 ' + fingerprint + newline + sdp.slice(media.index);
  if (result.length > MAX_LINK_SDP_CHARS) throw new Error('Link description exceeds limit');
  return result;
}


export interface PeerLinkTimings {
  /** ICE gathering budget before the description is sent with whatever was gathered. */
  gatherMs: number;
  /** Gathering is taken as finished when no new candidate has appeared for this long. */
  gatherQuietMs: number;
  /** A link that has not opened by then is abandoned. */
  openMs: number;
  /** A link without traffic for this long is closed. */
  idleMs: number;
  /** First retry delay after a failed attempt; doubles up to `backoffMaxMs`. */
  backoffMs: number;
  backoffMaxMs: number;
}
const DEFAULT_TIMINGS: PeerLinkTimings = { gatherMs: 3_000, gatherQuietMs: 300, openMs: 20_000, idleMs: 10 * 60_000, backoffMs: 60_000, backoffMaxMs: 3_600_000 };

export interface LinkDataChannel {
  sendMessage(msg: string): boolean;
  sendMessageBinary?(message: Buffer): boolean;
  bufferedAmount?(): number;
  isOpen(): boolean;
  close(): void;
  onOpen(cb: () => void): void;
  onClosed(cb: () => void): void;
  onError(cb: (err: string) => void): void;
  onMessage(cb: (msg: string | Buffer | ArrayBuffer) => void): void;
}
export interface LinkPeerConnection {
  setRemoteDescription(sdp: string, type: string): void;
  localDescription(): { sdp: string; type: string } | null;
  createDataChannel(label: string): LinkDataChannel;
  gatheringState(): string;
  onGatheringStateChange(cb: (state: string) => void): void;
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void;
  onStateChange(cb: (state: string) => void): void;
  onIceStateChange?(cb: (state: string) => void): void;
  onDataChannel(cb: (dc: LinkDataChannel) => void): void;
  close(): void;
}
export type LinkConnectionFactory = (name: string, config: { iceServers: string[] }) => LinkPeerConnection;
const defaultFactory: LinkConnectionFactory = (name, config) => new PeerConnection(name, config) as unknown as LinkPeerConnection;

/** `unsent`: nothing left this bridge, so the caller may reconnect and retry. `lost`: it was sent and no answer arrived. */
export class PeerLinkError extends Error {
  constructor(readonly reason: 'unsent' | 'lost') { super(`Peer link ${reason}`); this.name = 'PeerLinkError'; }
}

/** `broken`: a path was found, and the connection failed on it before its channel opened. */
export type PeerDialOutcome = 'no-signal' | 'no-path' | 'broken' | 'refused';
export type PeerDialResult = { outcome: PeerDialOutcome; at: number };
/** The outcome of a direct dial explains later failures for this long. */
export const DIAL_OUTCOME_MS = 600_000;

function networkFingerprint(interfaces: typeof networkInterfaces): string {
  const addresses = new Set<string>();
  for (const entries of Object.values(interfaces())) for (const entry of entries ?? []) {
    if (entry.internal) continue;
    const address = entry.address.split('%')[0].toLowerCase();
    if (isIP(address) === 4) addresses.add(`4:${address}`);
    else if (isIP(address) === 6) {
      // URL canonicalization handles compressed and IPv4-mapped forms consistently.
      const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
      const [left, right] = canonical.split('::');
      const a = left ? left.split(':') : [];
      const b = right ? right.split(':') : [];
      const words = right === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill('0'), ...b];
      addresses.add(`6:${words.slice(0, 4).map(word => parseInt(word, 16).toString(16)).join(':')}`);
    }
  }
  return [...addresses].sort().join(',');
}

export interface PeerLinksOptions {
  bridgeId: string;
  /** This bridge's endpoint id (the recipient of everything arriving on a link). */
  endpointId: string;
  /** The account's other bridges right now; a link exists only with a bridge listed here. */
  peers: () => LedgerBridge[];
  /** Runs one inbound sealed packet (handshake or request) under the bridge's own policy and returns the sealed answer. */
  execute: (packet: SecureEnvelope, route: InboundTransportContext) => Promise<SecureEnvelope>;
  /** Subscribes to endpoint revocations; returns the unsubscribe. */
  onRevoked?: (listener: (endpointId: string) => void) => () => void;
  hybridTls?: {
    available: boolean;
    cert: string;
    key: string;
    fingerprint: string;
    requireHybrid: boolean;
    has(endpointId: string): boolean;
    remember(endpointId: string): void;
    independentTrust?: {
      /** In-memory lookup of a fingerprint provisioned independently of the account and its signaling channel. */
      fingerprint(endpointId: string): string | undefined;
      /** Checks local revocations and the independently provisioned bridge-to-endpoint mapping in memory. */
      accepts?(bridgeId: string, endpointId: string): boolean;
      /** Checks peer certificates against permanent local retirement records, including on first contact. */
      acceptsFingerprint?(endpointId: string, fingerprint: string): boolean;
      requireAll: boolean;
      cert: string;
      key: string;
      fingerprint256: string;
    };
  };
  roster?: RosterSync;
  iceServers?: readonly string[];
  now?: () => number;
  interfaces?: typeof networkInterfaces;
  factory?: LinkConnectionFactory;
  timings?: Partial<PeerLinkTimings>;
  log?: (message: string) => void;
}

/** `repeat`: the watch for silence starts again after everything that arrives. `signal`: an abort takes the request off the link at once. */
export interface ExchangeWait { repeat?: boolean; signal?: AbortSignal }

interface Pending {
  resolve: (packet: SecureEnvelope) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  silentTimer?: ReturnType<typeof setTimeout>;
  stopListening?: () => void;
}
interface WaitingFrame { frame: Buffer; resolve: () => void; reject: (error: unknown) => void }

class PeerLink {
  readonly pairId: string;
  readonly peer: LedgerBridge;
  private dc?: LinkDataChannel;
  private roster?: RosterSyncLink;
  protection?: LinkProtection;
  private remoteFingerprint?: string;
  private opened = false;
  refused = false;
  setupFailed = false;
  /** The raw data channel opened, before the secure link did. */
  rawOpened = false;
  /** A path to the peer was found. */
  private pathFound = false;
  /** The connection ended by itself on a path that was found, before the raw data channel opened. */
  broken = false;
  private closed = false;
  private resolveClosed!: () => void;
  readonly whenClosed = new Promise<void>(resolve => { this.resolveClosed = resolve; });
  private readonly assembler = new FrameAssembler();
  private readonly pending = new Map<string, Pending>();
  private inFlight = 0;
  private holds = 0;
  private received = 0;
  /** The same without keepalives, which a link sends whether or not anybody answers on it. */
  private receivedData = 0;
  /** Requests that ran out of time one after another since one was last answered, late or not. */
  private unanswered = 0;
  /** Requests sent so far, and how many of them when the last one counted in `unanswered` ran out: those waited together with it. */
  private requests = 0;
  private countedUpTo = 0;
  private readonly expired = new Set<string>();
  /** Binary frames waiting for room in the send buffer, in arrival order. */
  private readonly waiting = new Set<WaitingFrame>();
  private sendTimer?: ReturnType<typeof setTimeout>;
  /** What the send buffer was last seen to hold, plus what was written since. Never raised by a look: TLS over a tunnel counts new bytes twice for a moment. */
  private sendLevel = 0;
  /** Bytes of everybody handed to the channel since the link opened. */
  handed = 0;
  /** When something last arrived, or the send buffer was last seen empty or lower than before. */
  private lifeAt = 0;
  private lastUsed = Date.now();
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private heldTimer?: ReturnType<typeof setInterval>;
  private readonly openTimer: ReturnType<typeof setTimeout>;
  private readonly openWaiters: Array<(open: boolean) => void> = [];

  constructor(private readonly owner: PeerLinks, readonly pc: LinkPeerConnection | null, peer: LedgerBridge, pairId: string,
    readonly network: PeerLinkNetwork, readonly via?: LedgerBridge) {
    this.peer = peer; this.pairId = pairId;
    pc?.onIceStateChange?.(state => { if (state === 'connected' || state === 'completed') this.pathFound = true; });
    pc?.onStateChange(state => {
      if (this.closed) return;
      if (state === 'disconnected' && !this.disconnectTimer) {
        this.disconnectTimer = setTimeout(() => this.close('ICE disconnect timeout'), ICE_DISCONNECT_GRACE_MS);
        this.disconnectTimer.unref?.();
      } else if (state === 'connected') {
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = undefined;
      } else if (state === 'failed' || state === 'closed') {
        this.lost('WebRTC ' + state);
      }
    });
    this.openTimer = setTimeout(() => { if (!this.opened) this.close(); }, owner.timings.openMs);
    this.openTimer.unref?.();
  }

  get isClosed(): boolean { return this.closed; }
  /** A link of its own, not carried through another bridge. */
  get physical(): boolean { return this.network !== 'forwarded'; }
  /** The name this bridge receives on; also the binding of a forwarded tunnel leg. */
  get inboundChannel(): string { return peerLinkChannel(this.owner.bridgeId, this.pairId); }
  private get name(): string {
    const peer = this.peer.label || this.peer.bridgeId;
    return this.via ? `${peer} via ${this.via.label || this.via.bridgeId}` : peer;
  }
  get isOpen(): boolean {
    return this.opened && !this.closed && !this.drainingRoster && !!this.dc?.isOpen() && this.permitted;
  }
  get drainingRoster(): boolean { return this.roster?.draining() === true; }
  get permitted(): boolean {
    return !!this.protection && this.owner.permits(this.peer, this.protection, this.remoteFingerprint);
  }

  /** Marks rawOpened when the underlying channel opens, without replacing the TLS wrapper's single onOpen. */
  private observeRawOpen(raw: LinkDataChannel): LinkDataChannel {
    if (raw.isOpen()) this.rawOpened = true;
    let openListener: (() => void) | undefined;
    return {
      sendMessage: message => raw.sendMessage(message),
      ...(raw.sendMessageBinary ? { sendMessageBinary: (message: Buffer) => raw.sendMessageBinary!(message) } : {}),
      ...(raw.bufferedAmount ? { bufferedAmount: () => raw.bufferedAmount!() } : {}),
      isOpen: () => raw.isOpen(),
      close: () => closeChannel(raw),
      onOpen: cb => {
        openListener = cb;
        raw.onOpen(() => { this.rawOpened = true; openListener?.(); });
        if (raw.isOpen()) this.rawOpened = true;
      },
      onClosed: cb => retainChannel(raw, cb),
      onError: cb => raw.onError(cb),
      onMessage: cb => raw.onMessage(cb),
    };
  }

  bind(raw: LinkDataChannel, server: boolean, tls: NegotiatedTls | undefined): void {
    if (this.dc || this.closed) { closeChannel(raw); return; }
    this.protection = tls ? (tls.requireMlDsa ? 'pinned-pq-tls' : 'hybrid-tls') : 'classical';
    this.remoteFingerprint = tls?.peerFingerprint;
    if (!this.permitted) { this.refused = true; this.close(); return; }
    const watched = this.observeRawOpen(raw);
    try {
      this.dc = tls ? wrapPeerTlsChannel(watched, { server, cert: tls.cert, key: tls.key,
        peerFingerprint: tls.peerFingerprint, requireMlDsa: tls.requireMlDsa }) : watched;
    } catch { this.setupFailed = true; this.close(); return; }
    this.bindChannel(this.dc, !!tls);
  }

  bindLan(dc: LinkDataChannel, fingerprint: string): void {
    this.protection = 'pinned-pq-tls';
    this.remoteFingerprint = fingerprint;
    this.dc = dc;
    this.bindChannel(dc, true);
  }

  private bindChannel(dc: LinkDataChannel, encrypted: boolean): void {
    dc.onMessage(message => {
      try { this.incoming(message); }
      catch (error) {
        console.error(`[Peers] Handling a message from ${this.name} failed; its link is closed:`, error);
        this.close('message handling failed');
      }
    });
    dc.onClosed(() => this.lost('channel closed'));
    dc.onError(reason => {
      if (encrypted && !this.opened) {
        if (reason === 'Peer TLS certificate verification failed') this.refused = true;
        else this.setupFailed = true;
      }
      this.close('channel error');
    });
    const open = () => {
      if (this.closed || this.opened) return;
      if (!this.owner.isPeer(this.peer) || !this.permitted) { this.refused = true; this.close(); return; }
      if (encrypted) {
        try { this.owner.confirmHybrid(this.peer); }
        catch { this.refused = true; this.close(); return; }
      }
      this.opened = true; clearTimeout(this.openTimer); this.lastUsed = Date.now(); this.lifeAt = this.owner.now(); this.armIdle(this.owner.timings.idleMs);
      if (this.protection === 'pinned-pq-tls' && this.owner.roster) {
        this.roster = this.owner.roster.attach({ id: this.peer.endpoint.id, fingerprint: this.remoteFingerprint!, local: this.owner.endpointId },
          frame => (this.drainingRoster || (this.isOpen && this.owner.isPeer(this.peer))) && (this.sendText(dc, frame) || dc.isOpen()), () => this.close('roster synchronization ended'));
      }
      this.owner.log(`[Peers] ${this.physical ? 'Direct' : 'Forwarded'} link open with ${this.name}`);
      if (!this.physical) this.owner.forwardOpened(this.pairId);
      for (const waiter of this.openWaiters.splice(0)) waiter(true);
      this.owner.notifyOpen(this.peer, this.physical);
    };
    if (dc.isOpen()) open(); else dc.onOpen(open);
  }

  private incoming(message: string | Buffer | ArrayBuffer): void {
    this.received += 1;
    if (typeof message === 'string' || message.byteLength !== KEEPALIVE.length) this.receivedData += 1;
    this.lifeAt = this.owner.now();
    if (!this.isOpen && !this.drainingRoster) return;
    if (typeof message === 'string' && message.startsWith(ROSTER_PREFIX)) {
      if (!this.roster || (!this.drainingRoster && !this.owner.isPeer(this.peer))) { this.close(); return; }
      try { this.roster.receive(message); } catch { this.close('roster synchronization refused'); }
    } else if (this.drainingRoster) { this.close(); return; }
    else if (typeof message === 'string') this.receive(message);
    else if (this.owner.isPeer(this.peer) && !this.closed) {
      this.lastUsed = Date.now();
      if (message.byteLength === KEEPALIVE.length) return;
      this.owner.receiveBinary(this.peer.endpoint.id, this.inboundChannel,
        Buffer.isBuffer(message) ? message : Buffer.from(message), this.physical);
    }
  }

  /** Resolves true once the link is open, false if it closes first. */
  whenOpen(): Promise<boolean> {
    if (this.isOpen) return Promise.resolve(true);
    if (this.closed) return Promise.resolve(false);
    return new Promise(resolve => { this.openWaiters.push(resolve); });
  }

  exchange(packet: SecureEnvelope, timeoutMs: number, closeOnTimeout = true, silentMs?: number, { repeat = false, signal }: ExchangeWait = {}): Promise<SecureEnvelope> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.isOpen || this.pending.has(packet.messageId) || this.pending.size >= MAX_PENDING) return Promise.reject(new PeerLinkError('unsent'));
    const message = JSON.stringify(packet);
    if (message.length > MAX_MESSAGE_CHARS) return Promise.reject(new PeerLinkError('unsent'));
    return new Promise<SecureEnvelope>((resolve, reject) => {
      const receivedData = this.receivedData, number = ++this.requests;
      const timer = setTimeout(() => {
        if (!this.takePending(packet.messageId)) return;
        reject(new PeerLinkError('lost'));
        this.expired.add(packet.messageId);
        if (this.expired.size > MAX_EXPIRED) this.expired.delete(this.expired.values().next().value!);
        if (!closeOnTimeout) return;
        if (number > this.countedUpTo) { this.unanswered += 1; this.countedUpTo = this.requests; }
        // A slow link that still delivers other things serves other requests, so only this one has failed.
        if (this.receivedData === receivedData || this.unanswered >= MAX_UNANSWERED) this.close('request timeout');
      }, timeoutMs);
      const pending: Pending = { resolve, reject, timer };
      this.pending.set(packet.messageId, pending);
      if (signal) {
        const abort = () => { this.takePending(packet.messageId); reject(signal.reason); };
        signal.addEventListener('abort', abort, { once: true });
        pending.stopListening = () => signal.removeEventListener('abort', abort);
      }
      if (silentMs !== undefined) this.watchSilence(pending, silentMs, repeat);
      if (!this.write(message)) {
        // The channel may have closed after accepting the final frame.
        this.takePending(packet.messageId); reject(new PeerLinkError('lost')); this.close('send failed');
      }
    });
  }

  /** Closes the link when nothing arrives for `silentMs`. While its send buffer holds data the request may still wait there, so then only a stall
   *  counts; a buffer that emptied since the last check may have released the request just now, so its period starts again. Anything that arrives
   *  ends the watch, or with `repeat` starts it again. */
  private watchSilence(pending: Pending, silentMs: number, repeat: boolean): void {
    const received = this.received, wasEmpty = this.observeSendBuffer() === 0;
    const dueAt = this.owner.now() + silentMs;
    pending.silentTimer = setTimeout(() => {
      if (this.received !== received) { if (repeat) this.watchSilence(pending, silentMs, repeat); return; }
      if (this.slept(dueAt)) this.watchSilence(pending, silentMs, repeat);
      else if ((this.observeSendBuffer() === 0 && wasEmpty) || this.stalled) this.close('no answer');
      else this.watchSilence(pending, silentMs, repeat);
    }, silentMs);
  }

  private takePending(messageId: string): Pending | undefined {
    const pending = this.pending.get(messageId);
    if (!pending) return undefined;
    clearTimeout(pending.timer); clearTimeout(pending.silentTimer);
    pending.stopListening?.();
    this.pending.delete(messageId);
    return pending;
  }

  /**
   * The connection ended without this side closing it. A refusal of the secure link travels over the raw channel, so it comes after that
   * opened. The other side may still have closed on purpose; then it refuses the second offer.
   */
  private lost(reason: string): void {
    if (this.closed) return;
    this.broken = this.pathFound && !this.rawOpened;
    this.close(reason);
  }

  close(reason = 'link validation failed'): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.disconnectTimer);
    this.resolveClosed();
    this.roster?.close();
    clearTimeout(this.openTimer); if (this.idleTimer) clearTimeout(this.idleTimer);
    clearInterval(this.heldTimer);
    for (const waiter of this.openWaiters.splice(0)) waiter(false);
    for (const id of this.pending.keys()) this.takePending(id)?.reject(new PeerLinkError('lost'));
    this.failWaiting();
    try { this.dc?.close(); } catch { /* gone */ }
    try { this.pc?.close(); } catch { /* gone */ }
    if (this.opened) this.owner.log(`[Peers] ${this.physical ? 'Direct' : 'Forwarded'} link closed with ${this.name} (${this.network === 'webrtc' ? 'WebRTC' : this.network === 'lan' ? 'LAN' : 'forwarded'}, ${reason})`);
    this.owner.closed(this);
  }

  /** Keeps the link from idling out until released; the idle period starts again at the release. */
  hold(): () => void {
    this.holds += 1;
    // The pending idle check can be a full idle period away, which is too late for a keepalive.
    if (this.holds === 1 && !this.physical) this.armIdle(this.owner.timings.idleMs / 2);
    if (this.holds === 1) this.watchHeld();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.holds -= 1;
      if (this.holds === 0) clearInterval(this.heldTimer);
      this.lastUsed = Date.now();
    };
  }

  /** Without a waiting frame or request nothing else would notice that written bytes never leave. An empty buffer is life, and a healthy link that
   *  is quiet empties its buffer, also through a tunnel. */
  private watchHeld(): void {
    let dueAt = this.owner.now() + HELD_CHECK_MS;
    this.heldTimer = setInterval(() => {
      this.slept(dueAt);
      dueAt = this.owner.now() + HELD_CHECK_MS;
      this.observeSendBuffer();
      if (this.stalled) this.close('send stalled');
    }, HELD_CHECK_MS);
    this.heldTimer.unref?.();
  }

  private armIdle(delay: number): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.holds > 0) {
        this.armIdle(this.physical ? this.owner.timings.idleMs : this.owner.timings.idleMs / 2);
        // The bridge that carries a forwarded link closes it, and its own links, when nothing passes.
        if (!this.physical) this.sendBinary(KEEPALIVE, new AbortController().signal).catch(() => { /* The link reports its own end. */ });
        return;
      }
      const quiet = Date.now() - this.lastUsed;
      if (quiet >= this.owner.timings.idleMs && this.pending.size === 0 && this.inFlight === 0) {
        // Discovery immediately redials missing workspace peers. Keep one authenticated
        // roster link alive; both ends use the same pair ID to retire idle duplicates.
        if (this.roster && this.owner.keepWorkspaceLink(this)) this.armIdle(this.owner.timings.idleMs);
        else this.close('idle timeout');
      } else if (!this.closed) this.armIdle(Math.max(1_000, this.owner.timings.idleMs - quiet));
    }, delay);
    this.idleTimer.unref?.();
  }

  /** False when the message could not be handed to the channel in full. */
  private write(message: string): boolean {
    if (!this.isOpen || message.length > MAX_MESSAGE_CHARS) return false;
    this.lastUsed = Date.now();
    try {
      const dc = this.dc!;
      for (const frame of frameMessage(message)) {
        // The native channel returns false when it queues a valid send. Ordered
        // frames are delivered once the SCTP send buffer drains.
        if (!this.sendText(dc, frame) && !(dc.isOpen() && dc.bufferedAmount)) return false;
      }
    }
    catch { return false; }
    return true;
  }

  /** Every write looks at the send buffer first, so that whatever left it since the last one is noticed. */
  private sendText(dc: LinkDataChannel, frame: string): boolean {
    this.observeSendBuffer();
    const sent = dc.sendMessage(frame);
    if (sent || dc.isOpen()) this.wrote(Buffer.byteLength(frame));
    return sent;
  }

  private wrote(bytes: number): void { this.sendLevel += bytes; this.handed += bytes; }

  private observeSendBuffer(): number {
    const level = this.dc?.bufferedAmount?.() ?? 0;
    if (level === 0 || level < this.sendLevel) { this.lifeAt = this.owner.now(); this.sendLevel = level; }
    return level;
  }

  private get stalled(): boolean { return this.owner.now() - this.lifeAt >= LINK_STALL_MS; }

  /** Whether a check that was due at `dueAt` runs only after a sleep. The stall period then starts again, because the socket had no chance to report yet. */
  private slept(dueAt: number): boolean {
    if (this.owner.now() - dueAt <= SLEPT_MS) return false;
    this.lifeAt = this.owner.now();
    return true;
  }

  /** Hands the frame over at once when nothing waits and the buffer has room; otherwise it waits behind the frames that came before. */
  async sendBinary(frame: Buffer, signal: AbortSignal): Promise<void> {
    const dc = this.dc;
    if (!dc?.sendMessageBinary) throw new PeerLinkError('unsent');
    signal.throwIfAborted();
    if (this.closed) throw new PeerLinkError('lost');
    if (this.waiting.size === 0 && this.observeSendBuffer() <= SEND_BUFFER_LIMIT) { this.handOver(frame); return; }
    let abort = () => {};
    try {
      await new Promise<void>((resolve, reject) => {
        const entry: WaitingFrame = { frame, resolve, reject };
        abort = () => { this.waiting.delete(entry); reject(signal.reason); };
        signal.addEventListener('abort', abort, { once: true });
        this.waiting.add(entry);
        this.pollLater();
      });
    } finally { signal.removeEventListener('abort', abort); }
  }

  /** The trust check is too expensive to poll: it runs once per frame, here. */
  private handOver(frame: Buffer): void {
    if (!this.isOpen || !this.owner.isPeer(this.peer)) throw new PeerLinkError('lost');
    const dc = this.dc!;
    if (!dc.sendMessageBinary!(frame) && !dc.isOpen()) throw new PeerLinkError('lost');
    this.wrote(frame.length);
    this.lastUsed = Date.now();
  }

  private pollLater(): void {
    if (this.sendTimer) return;
    const dueAt = this.owner.now() + SEND_POLL_MS;
    this.sendTimer = setTimeout(() => { this.slept(dueAt); this.sendWaiting(); }, SEND_POLL_MS);
  }

  /** The only poller of a full link. A stall ends the link and not only its frames: the other end must learn that its streams are over. */
  private sendWaiting(): void {
    this.sendTimer = undefined;
    const dc = this.dc!;
    for (const entry of this.waiting) {
      if (!dc.isOpen()) { this.failWaiting(); return; }
      if (this.observeSendBuffer() > SEND_BUFFER_LIMIT) break;
      this.waiting.delete(entry);
      try { this.handOver(entry.frame); entry.resolve(); } catch (error) { entry.reject(error); }
    }
    if (this.waiting.size === 0) return;
    if (this.stalled) this.close('send stalled');
    else this.pollLater();
  }

  private failWaiting(): void {
    clearTimeout(this.sendTimer);
    this.sendTimer = undefined;
    for (const entry of this.waiting) entry.reject(new PeerLinkError('lost'));
    this.waiting.clear();
  }

  private receive(frame: string): void {
    if (this.closed) return;
    let packet: SecureEnvelope;
    try {
      const message = this.assembler.push(frame);
      if (message === null) return;
      packet = parseSecureEnvelope(JSON.parse(message));
    } catch { this.close(); return; }
    this.lastUsed = Date.now();
    // The link was set up with exactly one ledger-listed bridge: nothing else may speak on it, in either direction.
    if (packet.senderId !== this.peer.endpoint.id || packet.recipientId !== this.owner.endpointId
      || !this.owner.isPeer(this.peer)) { this.close(); return; }
    const waiting = this.takePending(packet.messageId);
    if (waiting || this.expired.delete(packet.messageId)) { this.unanswered = 0; waiting?.resolve(packet); return; }
    // Only a handshake or a request starts work here; a late or unknown answer is dropped.
    if (packet.purpose !== 'hello' && packet.purpose !== 'application') return;
    if (this.inFlight >= MAX_INBOUND_IN_FLIGHT) return;
    this.inFlight += 1;
    const route: InboundTransportContext = { transport: PEER_LINK_TRANSPORT, channel: this.inboundChannel,
      bridgeId: this.owner.bridgeId, pairId: this.pairId,
      ...(this.protection === 'pinned-pq-tls' ? { authenticatedEndpointId: this.peer.endpoint.id } : {}),
      ...(this.physical ? {} : { forwarded: true as const }) };
    void this.owner.execute(packet, route).then(answer => { if (!this.closed) this.write(JSON.stringify(answer)); },
      () => { /* Unauthenticated or tampered: never answered. */ }).finally(() => { this.inFlight -= 1; });
  }
}

export class PeerLinks {
  readonly bridgeId: string;
  readonly endpointId: string;
  readonly timings: PeerLinkTimings;
  readonly execute: PeerLinksOptions['execute'];
  readonly roster?: RosterSync;
  readonly hybridTls: PeerLinksOptions['hybridTls'];
  readonly log: (message: string) => void;
  private readonly peers: () => LedgerBridge[];
  private readonly factory: LinkConnectionFactory;
  private readonly iceServers: readonly string[];
  private readonly links = new Set<PeerLink>();
  /** Outbound attempts in progress, by peer bridgeId. */
  private readonly connecting = new Map<string, Promise<boolean>>();
  /** Failed outbound attempts: when the next one is allowed, and the delay after that. */
  private readonly backoff = new Map<string, { until: number; delay: number; fingerprint: string }>();
  readonly now: () => number;
  private readonly interfaces: typeof networkInterfaces;
  private lastFingerprint = '';
  private readonly userAttempts = new Map<string, number>();
  /** When an automated caller last used a network-change bypass, so flaps cannot reset backoff. */
  private readonly networkBypassAt = new Map<string, number>();
  private readonly failures = new Map<string, PeerDialResult>();
  private lan?: { dial(peer: LedgerBridge): Promise<boolean>; close(): void };
  private forwarder?: Pick<PeerForwarder, 'receive' | 'outerClosed' | 'rosterChanged' | 'tlsOpened' | 'close'>;
  private portForwarder?: Pick<PortForwarder, 'receive' | 'linkClosed' | 'rosterChanged'>;
  private readonly stopRevocation: () => void;
  private stopped = false;

  constructor(options: PeerLinksOptions) {
    this.bridgeId = options.bridgeId; this.endpointId = options.endpointId; this.peers = options.peers; this.execute = options.execute;
    this.now = options.now ?? (() => performance.now()); this.interfaces = options.interfaces ?? networkInterfaces;
    this.hybridTls = options.hybridTls;
    this.roster = options.roster;
    this.iceServers = options.iceServers ?? STUN_SERVERS;
    this.factory = options.factory ?? defaultFactory; this.timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.log = options.log ?? (message => console.log(message));
    this.stopRevocation = options.onRevoked?.(endpointId => {
      for (const link of [...this.links]) if (link.peer.endpoint.id === endpointId && !link.drainingRoster) link.close('enrollment revoked');
      this.forwarder?.rosterChanged();
      this.portForwarder?.rosterChanged();
    }) ?? (() => {});
  }

  private readonly openListeners: ((peerBridgeId: string) => void)[] = [];

  /** Called whenever a data link to a peer becomes usable, whichever side opened it. */
  onOpen(listener: (peerBridgeId: string) => void): void { this.openListeners.push(listener); }

  /** A forwarded link leaves the direct backoff, the user floor and the last direct outcome as they were. */
  notifyOpen(peer: LedgerBridge, physical = true): void {
    if (physical) { this.backoff.delete(peer.bridgeId); this.failures.delete(peer.bridgeId); this.userAttempts.delete(peer.bridgeId); }
    // Called from the events of a connection, where nobody could catch an error.
    for (const listener of this.openListeners) {
      try { listener(peer.bridgeId); }
      catch (error) { this.log(`[Peers] Could not act on the open link with ${peer.label || peer.bridgeId}: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  /** Tunnels this bridge ends or carries; set once at startup. */
  setForwarder(forwarder: Pick<PeerForwarder, 'receive' | 'outerClosed' | 'rosterChanged' | 'tlsOpened' | 'close'>): void {
    this.forwarder = forwarder;
  }

  /** TCP streams this bridge opens or serves; set once at startup. */
  setPortForwarder(forwarder: Pick<PortForwarder, 'receive' | 'linkClosed' | 'rosterChanged'>): void {
    this.portForwarder = forwarder;
  }

  /** @internal The secure channel of a forwarded link opened. */
  forwardOpened(pairId: string): void { this.forwarder?.tlsOpened(pairId); }

  /**
   * Adopts one end of a tunnel through `viaEndpointId` as an ordinary link. Both ends run the pinned ML-DSA TLS of a LAN link over it
   * with the fingerprint each already pins for the other; without a pin there is no tunnel.
   */
  adoptForwarded(peerEndpointId: string, tunnelId: string, raw: LinkDataChannel, server: boolean, viaEndpointId: string): boolean {
    const peers = this.peers();
    const peer = peers.find(item => item.endpoint.id === peerEndpointId);
    const via = peers.find(item => item.endpoint.id === viaEndpointId);
    const trust = this.hybridTls?.independentTrust;
    const pin = trust?.fingerprint(peerEndpointId);
    if (this.stopped || !peer || !via || peer === via || !trust || !this.hybridTls?.available || pin === undefined
      || !SHA256_FINGERPRINT.test(pin) || !this.permits(peer, 'pinned-pq-tls', pin)
      || this.links.size >= MAX_LINKS || [...this.links].some(link => link.pairId === tunnelId)) return false;
    const link = new PeerLink(this, null, peer, tunnelId, 'forwarded', via);
    this.links.add(link);
    link.bind(raw, server, { cert: trust.cert, key: trust.key, localFingerprint: trust.fingerprint256, peerFingerprint: pin, requireMlDsa: true });
    return !link.isClosed;
  }

  /** Changes when this computer joins another network; automated dials then start over. */
  networkFingerprint(): string {
    // The system refuses when this process has no file descriptor left: then the network counts as the one known last.
    try { this.lastFingerprint = networkFingerprint(this.interfaces); } catch { /* As before. */ }
    return this.lastFingerprint;
  }

  noteNoSignal(peerBridgeId: string): void { this.noteUnlessRefused(peerBridgeId, 'no-signal'); }

  /** For what is not the end of a dial: it says nothing against a recent refusal. Only the outcome of a later dial does. */
  private noteUnlessRefused(peerBridgeId: string, outcome: PeerDialOutcome): void {
    const last = this.failures.get(peerBridgeId);
    if (last?.outcome === 'refused' && Math.abs(Date.now() - last.at) < DIAL_OUTCOME_MS) return;
    this.failures.set(peerBridgeId, { outcome, at: Date.now() });
  }

  lastDial(peerBridgeId: string): PeerDialResult | undefined { return this.failures.get(peerBridgeId); }

  setLan(lan: { dial(peer: LedgerBridge): Promise<boolean>; close(): void }): void {
    this.lan = lan;
  }

  async ensureLan(peer: LedgerBridge): Promise<boolean> {
    if (this.stopped || !this.isPeer(peer)) return false;
    if (this.open(peer.bridgeId, true)) return true;
    return (await this.lan?.dial(peer)) ?? false;
  }

  /** Receives a mutually authenticated TCP connection only after both ends agreed on its channel binding. */
  adoptLan(peer: LedgerBridge, pairId: string, dc: LinkDataChannel, fingerprint: string): boolean {
    if (this.stopped || !this.isPeer(peer) || !this.permits(peer, 'pinned-pq-tls', fingerprint)
      || this.links.size >= MAX_LINKS || [...this.links].some(link => link.pairId === pairId)) return false;
    const link = new PeerLink(this, null, peer, pairId, 'lan');
    this.links.add(link);
    link.bindLan(dc, fingerprint);
    return link.isOpen;
  }

  isPeer(peer: LedgerBridge): boolean {
    return this.peers().some(item => item.bridgeId === peer.bridgeId && item.endpoint.id === peer.endpoint.id);
  }

  /** Re-read the in-memory policy, including while an existing link is still carrying traffic. */
  permits(peer: LedgerBridge, protection: LinkProtection, remoteFingerprint?: string): boolean {
    const trust = this.hybridTls?.independentTrust;
    if (trust?.accepts?.(peer.bridgeId, peer.endpoint.id) === false) return false;
    if (remoteFingerprint && trust?.acceptsFingerprint?.(peer.endpoint.id, remoteFingerprint) === false) return false;
    const pinned = trust?.fingerprint(peer.endpoint.id);
    if (pinned !== undefined) return protection === 'pinned-pq-tls' && remoteFingerprint === pinned;
    if (trust?.requireAll || protection === 'pinned-pq-tls') return false;
    return protection === 'hybrid-tls' || (!this.hybridTls?.requireHybrid && !this.hybridTls?.has(peer.endpoint.id));
  }

  /** Choose the local certificate before signaling. A provisioned peer always uses the independently managed identity. */
  private identity(peer: LedgerBridge): LinkTlsIdentity | undefined {
    const tls = this.hybridTls;
    const trust = tls?.independentTrust;
    if (trust?.accepts?.(peer.bridgeId, peer.endpoint.id) === false) throw new Error('Peer identity is revoked or conflicts with the independently provisioned bridge');
    const pinned = trust?.fingerprint(peer.endpoint.id);
    if (pinned !== undefined && trust) {
      if (!tls?.available) throw new Error('Peer link requires hybrid TLS');
      if (!SHA256_FINGERPRINT.test(pinned)) throw new Error('Invalid independently provisioned peer fingerprint');
      return { cert: trust.cert, key: trust.key, localFingerprint: trust.fingerprint256, pin: pinned };
    }
    if (trust?.requireAll) throw new Error('Peer link requires an independently provisioned fingerprint');
    if (tls?.available) return { cert: tls.cert, key: tls.key, localFingerprint: tls.fingerprint };
    return undefined;
  }

  private negotiate(peer: LedgerBridge, identity: LinkTlsIdentity | undefined, advertised?: string): NegotiatedTls | undefined {
    if (identity?.pin !== undefined && advertised !== identity.pin) throw new Error('Peer TLS fingerprint does not match the independently provisioned key');
    if (!identity || !advertised) {
      if (!this.permits(peer, 'classical')) throw new Error('Peer link requires hybrid TLS');
      return undefined;
    }
    const requireMlDsa = identity.pin !== undefined;
    const peerFingerprint = identity.pin ?? advertised;
    if (!this.permits(peer, requireMlDsa ? 'pinned-pq-tls' : 'hybrid-tls', peerFingerprint)) throw new Error('Peer TLS policy changed during negotiation');
    return { cert: identity.cert, key: identity.key, localFingerprint: identity.localFingerprint, peerFingerprint, requireMlDsa };
  }

  confirmHybrid(peer: LedgerBridge): void {
    this.hybridTls!.remember(peer.endpoint.id);
    for (const link of this.links) {
      if (link.peer.endpoint.id === peer.endpoint.id && link.protection && !link.permitted) link.close('peer policy changed');
    }
  }

  network(peerBridgeId: string): PeerLinkNetwork | null {
    return this.open(peerBridgeId)?.network ?? null;
  }

  /** The bridge a forwarded link to the peer runs through; null for a link of its own or none. */
  via(peerBridgeId: string): string | null {
    return this.open(peerBridgeId)?.via?.bridgeId ?? null;
  }

  protection(peerBridgeId: string): LinkProtection | null {
    return this.open(peerBridgeId)?.protection ?? null;
  }

  /** Protection of the best link of its own, for checks that a forwarded link must never satisfy. */
  physicalProtection(peerBridgeId: string): LinkProtection | null {
    return this.open(peerBridgeId, true)?.protection ?? null;
  }

  /** The best open link: LAN, then WebRTC, then forwarded. With `physical`, never a forwarded one. */
  private open(peerBridgeId: string, physical = false): PeerLink | undefined {
    let best: PeerLink | undefined;
    for (const link of this.links) {
      if (link.peer.bridgeId !== peerBridgeId || !link.isOpen || (physical && !link.physical) || !this.isPeer(link.peer)) continue;
      if (!best || NETWORK_RANK[link.network] < NETWORK_RANK[best.network]) best = link;
    }
    return best;
  }

  /** The exact open link to `endpointId`, of its own or forwarded, whose inbound channel is `channel`. */
  private exactLink(endpointId: string, channel: string): PeerLink | undefined {
    for (const link of this.links) {
      if (link.peer.endpoint.id === endpointId && link.inboundChannel === channel && link.isOpen && this.isPeer(link.peer)) return link;
    }
    return undefined;
  }

  /** The same, only when it is a pinned link of its own: nothing else carries a tunnel. */
  private physicalLink(endpointId: string, channel: string): PeerLink | undefined {
    const link = this.exactLink(endpointId, channel);
    return link?.physical && link.protection === 'pinned-pq-tls' ? link : undefined;
  }

  /** The best open link: LAN, then WebRTC, then forwarded. */
  preferredLink(peerBridgeId: string): PeerLinkName | null {
    const link = this.open(peerBridgeId);
    return link ? { endpointId: link.peer.endpoint.id, channel: link.inboundChannel, network: link.network,
      ...(link.via ? { via: link.via.label || link.via.bridgeId } : {}) } : null;
  }

  /** Whether that exact link is open, of its own or forwarded. */
  isLinkOpen(endpointId: string, channel: string): boolean {
    return this.exactLink(endpointId, channel) !== undefined;
  }

  /** The channel requests on that exact link are sealed for; null if it is gone. */
  linkRequestChannel(endpointId: string, channel: string): { bridgeId: string; channel: string } | null {
    const link = this.exactLink(endpointId, channel);
    return link ? { bridgeId: link.peer.bridgeId, channel: peerLinkChannel(link.peer.bridgeId, link.pairId) } : null;
  }

  /** Sends one binary frame on exactly that link, which checks once, when the frame leaves, that the peer is still trusted. */
  async sendOnLink(endpointId: string, channel: string, frame: Buffer, signal: AbortSignal): Promise<void> {
    for (const link of this.links) {
      if (link.peer.endpoint.id === endpointId && link.inboundChannel === channel) return link.sendBinary(frame, signal);
    }
    throw new PeerLinkError('unsent');
  }

  /** Keeps the open link that receives on `channel` from idling out; returns the release. */
  holdLink(channel: string): () => void {
    for (const link of this.links) if (link.inboundChannel === channel && link.isOpen) return link.hold();
    return () => {};
  }

  /** Forwarding: the inbound channel of the preferred open, pinned link of its own to `endpointId`. */
  forwardChannel(endpointId: string): string | null {
    const peer = this.peers().find(item => item.endpoint.id === endpointId);
    const link = peer && this.open(peer.bridgeId, true);
    return link && link.protection === 'pinned-pq-tls' ? link.inboundChannel : null;
  }

  /** Forwarding: whether that exact link is open, pinned and not forwarded. */
  isForwardChannel(endpointId: string, channel: string): boolean {
    return this.physicalLink(endpointId, channel) !== undefined;
  }

  /** Forwarding: the channel requests on that exact link are sealed for; null if it is gone. */
  forwardRequestChannel(endpointId: string, channel: string): { bridgeId: string; channel: string } | null {
    return this.physicalLink(endpointId, channel) ? this.linkRequestChannel(endpointId, channel) : null;
  }

  /** Forwarding: sends one tunnel frame on exactly that link. */
  async sendForward(endpointId: string, channel: string, frame: Buffer, signal: AbortSignal): Promise<void> {
    const link = this.physicalLink(endpointId, channel);
    if (!link) throw new PeerLinkError('unsent');
    await link.sendBinary(frame, signal);
  }

  private binaryHandler?: (endpoint: string, channel: string, frame: Buffer) => void;

  setBinaryHandler(handler: (endpoint: string, channel: string, frame: Buffer) => void): void {
    this.binaryHandler = handler;
  }

  /** A forwarded link never carries a tunnel: only frames from a link of its own are offered to the forwarder first. Port streams use any link. */
  receiveBinary(endpoint: string, channel: string, frame: Buffer, physical = true): void {
    if (physical && this.forwarder?.receive(endpoint, channel, frame)) return;
    if (this.portForwarder?.receive(endpoint, channel, frame)) return;
    this.binaryHandler?.(endpoint, channel, frame);
  }

  /** Sends on the best open link, or with `channel` on exactly the link requests on it are sealed for. */
  async sendBinary(peerBridgeId: string, frame: Buffer, signal: AbortSignal, channel?: string): Promise<void> {
    const link = channel === undefined ? this.open(peerBridgeId) : this.namedLink(peerBridgeId, channel);
    if (!link) throw new PeerLinkError('unsent');
    await link.sendBinary(frame, signal);
  }

  /** The open link to `peerBridgeId` whose requests are sealed for `channel`. */
  private namedLink(peerBridgeId: string, channel: string): PeerLink | undefined {
    return [...this.links].find(item => item.peer.bridgeId === peerBridgeId && item.isOpen && this.isPeer(item.peer)
      && peerLinkChannel(peerBridgeId, item.pairId) === channel);
  }

  /** How many bytes everybody has handed to exactly that link so far; null when it is not open. */
  handedOver(peerBridgeId: string, channel: string): number | null {
    return this.namedLink(peerBridgeId, channel)?.handed ?? null;
  }

  /** The channel name requests to `peerBridgeId` must be sealed for, when a link to it is open. With `physical`, never a forwarded one. */
  channel(peerBridgeId: string, physical = false): string | null {
    const link = this.open(peerBridgeId, physical);
    return link ? peerLinkChannel(peerBridgeId, link.pairId) : null;
  }

  /**
   * Sends one sealed packet to the peer over the open link named by `packet.channel` and resolves with its sealed answer. With `silentMs`,
   * the link closes when the request is unanswered after that long and nothing at all arrived on the link since it was sent. While data waits
   * in the send buffer, or left it since the last check, the check repeats; with data waiting the link closes only after a stall. A request that
   * runs out of time closes the link, unless `closeOnTimeout` is false or other data arrived meanwhile, and at the third one after another in any case.
   */
  exchange(peerBridgeId: string, packet: SecureEnvelope, timeoutMs: number, closeOnTimeout?: boolean, silentMs?: number, wait?: ExchangeWait): Promise<SecureEnvelope> {
    for (const link of this.links) {
      if (link.peer.bridgeId === peerBridgeId && link.isOpen && peerLinkChannel(peerBridgeId, link.pairId) === packet.channel) {
        if (packet.recipientId !== link.peer.endpoint.id || !this.isPeer(link.peer)) break;
        return link.exchange(packet, timeoutMs, closeOnTimeout, silentMs, wait);
      }
    }
    return Promise.reject(new PeerLinkError('unsent'));
  }

  /**
   * Starts opening a link to `peer` unless one is open, being opened, or a recent attempt failed. `signal` delivers our offer to the
   * peer (sealed, over the relay) and resolves with its answer. Never throws; resolves whether a link is open afterwards.
   */
  ensure(peer: LedgerBridge, signal: PeerLinkSignal, options: PeerLinkDialOptions = {}): Promise<boolean> {
    if (this.stopped || !this.isPeer(peer)) return Promise.resolve(false);
    if (this.open(peer.bridgeId, true)) return Promise.resolve(true);
    const running = this.connecting.get(peer.bridgeId);
    if (running) return running;
    const fingerprint = this.networkFingerprint();
    const now = this.now();
    const user = options.discovery === 'user';
    const lastUser = this.userAttempts.get(peer.bridgeId);
    const insideFloor = user && lastUser !== undefined && now - lastUser < 10_000;
    const previous = this.backoff.get(peer.bridgeId);
    const bypassAt = this.networkBypassAt.get(peer.bridgeId);
    const bypassReady = bypassAt === undefined || now - bypassAt >= 60_000;
    // A changed network may dial immediately. Automated callers get that once a minute and keep the accumulated delay.
    const networkBypass = !user && previous !== undefined && previous.fingerprint !== fingerprint && previous.until > now && bypassReady;
    // A user dial inside the floor does not go out and does not move the window. Opening a link still clears it.
    if (insideFloor) return Promise.resolve(false);
    if (!user && previous && !networkBypass && previous.until > now) return Promise.resolve(false);
    if (networkBypass) this.networkBypassAt.set(peer.bridgeId, now);
    if (user) this.userAttempts.set(peer.bridgeId, now);
    // libdatachannel 0.24.6 breaks about one connection in 10,000 while it is being set up (paullouisageneau/libdatachannel#1657 and #1672),
    // and a lost network can do it too. The path was fine, so an attempt dials once more for that at once, instead of after the pause.
    let extra = true;
    const dial = async (by: PeerLinkSignal) => {
      const first = await this.dial(peer, by, options.publicIce !== false);
      if (first.ok || first.outcome !== 'broken' || !extra || this.stopped || !this.isPeer(peer) || this.open(peer.bridgeId, true)) return first;
      extra = false;
      this.log(`[Peers] The connection with ${peer.label || peer.bridgeId} broke while it was being set up; dialing once more`);
      // A caller may stop waiting during the second dial. It should learn what the first one found, also when nobody answers the second.
      this.noteUnlessRefused(peer.bridgeId, first.outcome);
      const second = await this.dial(peer, by, options.publicIce !== false);
      return second.outcome === 'no-signal' ? first : second;
    };
    const attempt = (async () => {
      let result = await dial(signal);
      if (result.ok || this.open(peer.bridgeId, true)) return true;
      if (result.fallback && options.remoteFallback && !this.stopped && this.isPeer(peer)) {
        const introduced = result;
        // A caller may stop waiting during the second dial. It should learn what the first one found.
        this.noteUnlessRefused(peer.bridgeId, introduced.outcome);
        result = await dial(options.remoteFallback);
        if (!result.ok && result.outcome === 'no-signal' && (introduced.outcome === 'no-path' || introduced.outcome === 'broken')) result = introduced;
      }
      if (result.ok || this.open(peer.bridgeId, true)) return true;
      if (!this.stopped && this.isPeer(peer)) {
        this.failures.set(peer.bridgeId, { outcome: result.outcome, at: Date.now() });
        this.log(`[Peers] Direct link not opened with ${peer.label || peer.bridgeId}: ${result.outcome}`);
      }
      return false;
    })().then(ok => {
      if (ok || this.open(peer.bridgeId, true)) { this.backoff.delete(peer.bridgeId); this.failures.delete(peer.bridgeId); return true; }
      if (!user && !this.stopped && this.isPeer(peer)) {
        const delay = Math.min(previous ? previous.delay * 2 : this.timings.backoffMs, this.timings.backoffMaxMs);
        this.backoff.set(peer.bridgeId, { until: this.now() + delay, delay, fingerprint });
      }
      return false;
    }).finally(() => { this.connecting.delete(peer.bridgeId); });
    this.connecting.set(peer.bridgeId, attempt);
    return attempt;
  }

  private async dial(peer: LedgerBridge, signal: PeerLinkSignal, publicIce: boolean): Promise<{ ok: boolean; outcome: PeerDialOutcome; fallback: boolean }> {
    const fail = (outcome: PeerDialOutcome, fallback = false) => ({ ok: false, outcome, fallback });
    if (this.links.size >= MAX_LINKS) return fail('no-signal');
    const pairId = randomUUID();
    let link: PeerLink | undefined;
    let channel: LinkDataChannel | undefined;
    let stage: 'identity' | 'setup' | 'signal' | 'description' | 'negotiate' | 'ice' = 'identity';
    let answerSrflx = false;
    try {
      const identity = this.identity(peer);
      stage = 'setup';
      const pc = this.factory(`ftown-link-${pairId}`, { iceServers: publicIce ? [...this.iceServers] : [] });
      link = new PeerLink(this, pc, peer, pairId, 'webrtc');
      this.links.add(link);
      const gathered = this.gathered(link);
      const dc = channel = pc.createDataChannel(PEER_LINK_LABEL);
      retainChannel(dc); // most failed dials end before the channel is bound
      const offer = await gathered;
      if (link.isClosed || !offer || offer.type !== 'offer') return fail('no-signal');
      const localSdp = publicIce ? offer.sdp : localOnlyDescription(offer.sdp);
      const advertised = advertise(localSdp, identity?.localFingerprint);
      stage = 'signal';
      const answer = await Promise.race([signal({ pairId, sdp: advertised }), link.whenClosed]);
      if (link.isClosed || !answer) return fail('no-signal', true);
      stage = 'description';
      if (typeof answer.sdp !== 'string' || !answer.sdp || answer.sdp.length > MAX_LINK_SDP_CHARS) return fail('refused');
      const remote = readDescription(answer.sdp);
      answerSrflx = hasSrflx(remote.sdp);
      stage = 'negotiate';
      const tls = this.negotiate(peer, identity, remote.fingerprint);
      stage = 'description';
      pc.setRemoteDescription(publicIce ? remote.sdp : retainPrivateHosts(remote.sdp), 'answer');
      stage = 'ice';
      link.bind(dc, false, tls);
      if (!await link.whenOpen()) {
        if (link.refused || link.rawOpened || link.setupFailed) return fail('refused');
        return fail(link.broken ? 'broken' : 'no-path', !answerSrflx);
      }
      return { ok: true, outcome: 'no-path', fallback: false };
    } catch (error) {
      if (link?.rawOpened) return fail('refused');
      if (stage === 'signal' && error instanceof PeerLinkRefusedError) return fail('refused');
      if (stage === 'identity' || stage === 'negotiate' || stage === 'description') return fail('refused');
      if (stage === 'signal') return fail('no-signal', true);
      return fail('no-signal');
    } finally {
      if (link && !link.isOpen) {
        // A channel that was never bound reports its end only if it is closed itself.
        if (channel) closeChannel(channel);
        link.close();
      }
    }
  }

  /** Answers a peer bridge's offer. The caller has already authenticated the request as coming from `peer`. */
  async accept(peer: LedgerBridge, pairId: string, sdp: string, publicIce = true): Promise<{ sdp: string }> {
    if (this.stopped || !this.isPeer(peer)) throw new Error('Unknown peer');
    const remote = readDescription(sdp);
    const tls = this.negotiate(peer, this.identity(peer), remote.fingerprint);
    // Each dial allocates a fresh pair ID. A repeated setup leaves the first negotiation and its data channel intact.
    for (const link of this.links) {
      if (link.pairId === pairId && link.peer.bridgeId === peer.bridgeId && link.peer.endpoint.id === peer.endpoint.id) {
        throw new Error('Peer link pair ID already in use');
      }
    }
    if (this.links.size >= MAX_LINKS) throw new Error('Too many links');
    const pc = this.factory(`ftown-link-${pairId}`, { iceServers: publicIce ? [...this.iceServers] : [] });
    const link = new PeerLink(this, pc, peer, pairId, 'webrtc');
    this.links.add(link);
    try {
      pc.onDataChannel(dc => { retainReceivedChannel(dc); link.bind(dc, true, tls); });
      const gathered = this.gathered(link);
      pc.setRemoteDescription(publicIce ? remote.sdp : retainPrivateHosts(remote.sdp), 'offer');
      const answer = await gathered;
      if (link.isClosed || !answer || answer.type !== 'answer' || answer.sdp.length > MAX_LINK_SDP_CHARS) throw new Error('No answer');
      const answerSdp = publicIce ? answer.sdp : localOnlyDescription(answer.sdp);
      return { sdp: advertise(answerSdp, tls?.localFingerprint) };
    } catch (error) {
      link.close();
      throw error;
    }
  }

  /**
   * The local description with its ICE candidates, so one message carries everything (no trickle). Gathering is finished when the
   * library says so, when candidates stop appearing (with a STUN server configured it may never report completion), or when the
   * budget runs out.
   */
  private gathered(link: PeerLink): Promise<{ sdp: string; type: string } | null> {
    const pc = link.pc;
    if (!pc) throw new Error('ICE gathering requires a WebRTC connection');
    return new Promise(resolve => {
      let done = false;
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const finish = () => { if (done) return; done = true; clearTimeout(budget); clearTimeout(quiet); resolve(link.isClosed ? null : pc.localDescription()); };
      const budget = setTimeout(finish, this.timings.gatherMs);
      void link.whenClosed.then(finish);
      pc.onGatheringStateChange(state => { if (state === 'complete') finish(); });
      pc.onLocalCandidate(() => { if (done) return; clearTimeout(quiet); quiet = setTimeout(finish, this.timings.gatherQuietMs); });
    });
  }

  /** @internal */
  keepWorkspaceLink(link: PeerLink): boolean {
    // A forwarded link is never kept alive when idle; discovery redials links of their own.
    if (!link.physical || this.links.size >= MAX_LINKS || !link.isOpen || !this.isPeer(link.peer)) return false;
    for (const other of this.links) {
      if (other === link || !other.physical || other.peer.endpoint.id !== link.peer.endpoint.id ||
          other.protection !== 'pinned-pq-tls' || !other.isOpen) continue;
      // Prefer a LAN socket when both transports exist, then break ties identically on both ends.
      if (other.pc === null && link.pc !== null) return false;
      if ((other.pc === null) === (link.pc === null) && other.pairId < link.pairId) return false;
    }
    return true;
  }

  /** @internal */
  closed(link: PeerLink): void {
    this.links.delete(link);
    // Tunnels carried on a link of its own close with it, and CLOSE goes on their other leg.
    if (link.physical) this.forwarder?.outerClosed(link.peer.endpoint.id, link.inboundChannel);
    this.portForwarder?.linkClosed(link.peer.endpoint.id, link.inboundChannel);
  }

  revalidate(): void {
    for (const link of this.links) {
      if (!link.drainingRoster && (!this.isPeer(link.peer) || (link.protection && !link.permitted))) link.close('peer policy changed');
    }
    this.forwarder?.rosterChanged();
    this.portForwarder?.rosterChanged();
  }

  /** Open links, for diagnostics. */
  status(): { bridgeId: string; pairId: string }[] {
    return [...this.links].filter(link => link.isOpen).map(link => ({ bridgeId: link.peer.bridgeId, pairId: link.pairId }));
  }

  closeAll(): void {
    this.stopped = true; this.stopRevocation(); this.lan?.close(); this.forwarder?.close();
    for (const link of [...this.links]) link.close('bridge shutdown');
    this.roster?.close();
  }
}
