import { TerminalFaults } from './terminal-faults.js';
import { JoinedOutput } from './joined-output.js';
import type { InputWriters, Written } from './input-writers.js';
import { PeerConnection } from 'node-datachannel';
import type { BridgeSecurityService } from '../security/bridge/security.js';
import { EncryptedPeerChannel, type DirectCommands } from '../security/bridge/direct.js';

import {
  DATA_CHANNEL_LABEL,
  DIRECT_PROTOCOL_VERSION,
  ICE_DISCONNECT_GRACE_MS,
  PING_INTERVAL_MS,
  STUN_SERVERS,
  type DirectMessage,
  type SignalMessage,
} from './contract.js';
import { closeChannel, retainChannel, retainReceivedChannel } from '../webrtc-channels.js';

/** Minimal structural view of a node-datachannel DataChannel (injectable for tests). */
export interface DirectDataChannel {
  sendMessage(msg: string): boolean;
  isOpen(): boolean;
  close(): void;
  onOpen(cb: () => void): void;
  onClosed(cb: () => void): void;
  onError(cb: (err: string) => void): void;
  onMessage(cb: (msg: string | Buffer | ArrayBuffer) => void): void;
}

/** Minimal structural view of a node-datachannel PeerConnection (injectable for tests). */
export interface DirectPeerConnection {
  setRemoteDescription(sdp: string, type: string): void;
  addRemoteCandidate(candidate: string, mid: string): void;
  onLocalDescription(cb: (sdp: string, type: string) => void): void;
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void;
  onStateChange(cb: (state: string) => void): void;
  onDataChannel(cb: (dc: DirectDataChannel) => void): void;
  close(): void;
}

export type PeerConnectionFactory = (
  peerName: string,
  config: { iceServers: string[] },
) => DirectPeerConnection;

export interface DirectPeerManagerOptions {
  /** No public ICE discovery for a private-only bridge. */
  localOnly?: boolean;
  security?: BridgeSecurityService;
  /** This bridge's identity (as advertised on bridges:presence). */
  bridgeId: string;
  /** Emits bridge-originated answers/ICE over the signaling channel. */
  sendSignal: (msg: SignalMessage) => void;
  /** DataChannel `input` frames feed here (same sink as terminal-input). */
  onInput: (sessionId: string, data: string) => void;
  /** Input that pages have numbered. One for all kinds of connections. Without it, input is taken as it comes. */
  writers?: InputWriters;
  /** DataChannel `resize` frames feed here (same sink as terminal-input). */
  onResize: (sessionId: string, cols: number, rows: number) => void;
  /**
   * Supplies the full serialized screen for a session on attach: either returned
   * directly, or handed to `deliver` later (return nothing). The peer joins the
   * session's output stream at the moment the screen is delivered, so it never
   * receives output that precedes its own snapshot.
   */
  onAttach: (sessionId: string, deliver: (screen: string) => void) => string | void;
  /** Serves dashboard commands arriving on a peer's channel. */
  onCommand?: DirectCommands;
  /** node-datachannel PeerConnection factory; defaults to the real module. */
  peerConnectionFactory?: PeerConnectionFactory;
  /** Injectable clock for keepalive/teardown timers (defaults to Date.now). */
  now?: () => number;
  /** The stops of this computer so far, see own-stop.ts. */
  stops?: () => number;
}

const MAX_MISSED_PINGS = 2;
/** Peers that never reach channel-open within this window are torn down (leak guard). */
const PAIRING_TIMEOUT_MS = 30_000;
/**
 * A peer that connected to the bridge's fixed address has proved nothing until its encrypted hello is accepted. It gets this long
 * to do so, and only this many such peers may be waiting at once, up to MAX_WAITING of them for a first answer; a signaled peer, by contrast, was introduced by a sealed offer.
 */
export const ADDRESSED_AUTH_TIMEOUT_MS = 10_000;
export const MAX_UNAUTHENTICATED_ADDRESSED = 32;
/**
 * Max chars per DataChannel frame `data` field. Worst-case UTF-8 is 4 bytes per
 * 2 chars, so 32k chars stays under ~128 KiB — safely below the ~256 KiB max
 * message size negotiated by libdatachannel and browsers. Larger payloads are
 * chunked: for screens, one `screen` frame (stream reset) followed by `output`
 * continuation frames — receivers apply them sequentially, reconstructing the
 * full serialized screen without any wire-format change.
 */
const MAX_FRAME_DATA_CHARS = 32_000;

function chunkData(data: string): string[] {
  if (data.length <= MAX_FRAME_DATA_CHARS) return [data];
  const chunks: string[] = [];
  for (let i = 0; i < data.length; i += MAX_FRAME_DATA_CHARS) {
    chunks.push(data.slice(i, i + MAX_FRAME_DATA_CHARS));
  }
  return chunks;
}

interface IceCandidatePayload {
  candidate: string;
  mid: string;
}

const defaultPeerConnectionFactory: PeerConnectionFactory = (peerName, config) =>
  // Verified structural match against node-datachannel's PeerConnection surface.
  new PeerConnection(peerName, config) as unknown as DirectPeerConnection;

/**
 * One WebRTC peer (one connection attempt, keyed by pairId). Owns its
 * PeerConnection + DataChannel, per-session monotonic seq, attach set, and
 * keepalive/teardown timers.
 */
class DirectPeer {
  readonly pairId: string;
  readonly clientId: string;
  readonly pc: DirectPeerConnection;
  private readonly manager: DirectPeerManager;
  private dc?: DirectDataChannel;
  private helloOk = false;
  private closed = false;
  private readonly attached = new Set<string>();
  /** Attach requests still waiting for their screen, by session. */
  private readonly attaching = new Map<string, object>();
  private readonly seq = new Map<string, number>();
  private pingTimer?: ReturnType<typeof setInterval>;
  private missedPings = 0;
  private iceDisconnectTimer?: ReturnType<typeof setTimeout>;
  private pairingTimer?: ReturnType<typeof setTimeout>;
  /** Addressed peers only: closes the peer unless its encrypted hello is accepted in time. */
  private authTimer?: ReturnType<typeof setTimeout>;
  private secure?: EncryptedPeerChannel;
  private readonly output = new JoinedOutput((sessionId, data) => this.sendChunks(sessionId, data));

  /**
   * `addressed`: the peer connected to the bridge's fixed address with no signaling. Nothing is signaled back for it, and it must
   * pass the encrypted hello within ADDRESSED_AUTH_TIMEOUT_MS.
   */
  constructor(
    manager: DirectPeerManager,
    pc: DirectPeerConnection,
    pairId: string,
    clientId: string,
    readonly addressed = false,
  ) {
    this.manager = manager;
    this.pc = pc;
    this.pairId = pairId;
    this.clientId = clientId;

    if (!addressed) {
      pc.onLocalDescription((sdp, type) => {
        if (type === 'answer') {
          this.manager.emitSignal({ type: 'webrtc_answer', pairId, clientId, payload: sdp });
        }
      });
      pc.onLocalCandidate((candidate, mid) => {
        const payload: IceCandidatePayload = { candidate, mid };
        this.manager.emitSignal({ type: 'webrtc_ice', pairId, clientId, payload: JSON.stringify(payload) });
      });
      pc.onDataChannel((dc) => { retainReceivedChannel(dc); this.bindDataChannel(dc); });
    }
    pc.onStateChange((state) => this.onStateChange(state));

    // Leak guard: tear down attempts that never reach channel-open (client
    // vanished pre-ICE); keepalive only starts once the channel opens.
    this.pairingTimer = setTimeout(() => this.manager.teardown(this.pairId), PAIRING_TIMEOUT_MS);
    this.pairingTimer.unref?.();
    if (addressed) {
      this.authTimer = setTimeout(() => this.manager.teardown(this.pairId), ADDRESSED_AUTH_TIMEOUT_MS);
      this.authTimer.unref?.();
    }
  }

  /** An addressed peer whose hello has not been accepted yet. */
  get unauthenticatedAddressed(): boolean { return this.addressed && !this.helloOk; }
  /** Binds the channel of an addressed peer (it is negotiated in advance, so no channel event announces it). */
  adopt(dc: DirectDataChannel): void { this.bindDataChannel(dc); }
  private authenticated(): void {
    this.helloOk = true;
    if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = undefined; }
  }

  hasAttached(sessionId: string): boolean {
    return this.attached.has(sessionId);
  }
  async drain(): Promise<void> { await this.secure?.drain(); }

  /** Throws on native rejection of the SDP; the manager catches and tears down. */
  applyOffer(sdp: string): void {
    this.pc.setRemoteDescription(sdp, 'offer');
  }

  applyIce(payload: string): void {
    let parsed: IceCandidatePayload;
    try {
      parsed = JSON.parse(payload) as IceCandidatePayload;
    } catch {
      return;
    }
    if (typeof parsed.candidate !== 'string') return;
    try {
      this.pc.addRemoteCandidate(parsed.candidate, parsed.mid ?? '');
    } catch {
      // Malformed candidate ⇒ drop it; ICE can still complete on other candidates.
    }
  }

  sendScreen(sessionId: string, data: string): void {
    if (!this.attached.has(sessionId)) return;
    // Large screens are chunked: `screen` resets the stream (seq 0), `output`
    // continuation frames carry the remainder; receivers apply them in order.
    this.output.forget(sessionId); // this screen has everything
    const chunks = chunkData(data);
    this.seq.set(sessionId, chunks.length - 1);
    this.send({ kind: 'screen', sessionId, data: chunks[0], seq: 0 });
    for (let i = 1; i < chunks.length; i++) {
      this.send({ kind: 'output', sessionId, data: chunks[i], seq: i, ...this.manager.writers?.writtenOn(this, sessionId) });
    }
  }

  sendOutput(sessionId: string, data: string): void {
    if (!this.attached.has(sessionId)) return;
    const told = this.manager.writers?.startedAnew(this, sessionId);
    if (told) this.refuse(told);
    this.output.push(sessionId, data);
  }

  /** The answer to the ping shows that the page has read it. */
  private refuse(refused: Written): void { this.send(refused); this.send({ kind: 'ping' }, () => this.manager.writers?.refusalRead(this, refused)); }

  private sendChunks(sessionId: string, data: string): void {
    for (const chunk of chunkData(data)) {
      const next = (this.seq.get(sessionId) ?? 0) + 1;
      this.seq.set(sessionId, next);
      this.send({ kind: 'output', sessionId, data: chunk, seq: next, ...this.manager.writers?.writtenOn(this, sessionId) });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.manager.writers?.end(this);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.iceDisconnectTimer) clearTimeout(this.iceDisconnectTimer);
    if (this.pairingTimer) clearTimeout(this.pairingTimer);
    if (this.authTimer) clearTimeout(this.authTimer);
    this.output.stop();
    this.attached.clear();
    this.seq.clear();
    this.secure?.close();
    if (this.dc) closeChannel(this.dc);
    try { this.pc.close(); } catch { /* already gone */ }
  }

  private bindDataChannel(dc: DirectDataChannel): void {
    this.dc = dc;
    retainChannel(dc, () => this.manager.teardown(this.pairId));
    if (!this.manager.security) { this.manager.teardown(this.pairId); return; }
    this.secure = new EncryptedPeerChannel(this.manager.security, { transport: 'webrtc', channel: `direct:webrtc:${this.manager.bridgeId}:${this.pairId}`,
      bridgeId: this.manager.bridgeId, pairId: this.pairId }, json => { if (dc.isOpen()) dc.sendMessage(json); },
      (frame, device) => this.handleFrame(JSON.stringify(frame), device), () => this.authenticated(), () => this.manager.teardown(this.pairId), this.manager.onCommand, this.manager.stops, !!this.manager.writers);
    dc.onMessage((msg) => {
      if (typeof msg !== 'string') return;
      return this.secure?.receive(msg);
    });
    dc.onError(() => this.manager.teardown(this.pairId));
    if (dc.isOpen()) this.startKeepalive();
    else dc.onOpen(() => this.startKeepalive());
  }

  private startKeepalive(): void {
    if (this.pairingTimer) {
      clearTimeout(this.pairingTimer);
      this.pairingTimer = undefined;
    }
    if (this.pingTimer) return;
    this.missedPings = 0;
    this.pingTimer = setInterval(() => {
      if (this.missedPings >= MAX_MISSED_PINGS) {
        this.manager.teardown(this.pairId);
        return;
      }
      this.missedPings += 1;
      this.send({ kind: 'ping' });
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private readonly faults = new TerminalFaults();

  private handleFrame(raw: string, device: string): void {
    let msg: DirectMessage;
    try {
      msg = JSON.parse(raw) as DirectMessage;
    } catch {
      return;
    }
    // Whatever the page says shows that it is there. On a slow line its pong waits behind the keys it has sent.
    if (this.helloOk) this.missedPings = 0;
    switch (msg.kind) {
      case 'hello': {
        if (msg.protocolVersion !== DIRECT_PROTOCOL_VERSION) {
          this.manager.teardown(this.pairId);
          return;
        }
        this.authenticated();
        this.send({ kind: 'hello_ack', bridgeId: this.manager.bridgeId, protocolVersion: DIRECT_PROTOCOL_VERSION });
        return;
      }
      case 'attach': {
        if (!this.helloOk) return;
        const sessionId = msg.sessionId;
        // Before the screen, which can take a while or never come.
        const written = this.manager.writers?.attach(this, device, msg);
        if (written) this.send(written);
        if (msg.question) return;
        const request = {};
        this.attaching.set(sessionId, request);
        const deliver = (screen: string): void => {
          // Superseded by a newer attach or a detach. A peer closed meanwhile
          // is out of its owner's set and cannot send, so nothing reaches it.
          if (this.closed || this.attaching.get(sessionId) !== request) return;
          this.attaching.delete(sessionId);
          this.attached.add(sessionId);
          this.sendScreen(sessionId, screen);
        };
        const immediate = this.faults.run('attach', sessionId, () => this.manager.getScreen(sessionId, deliver));
        if (typeof immediate === 'string') deliver(immediate);
        return;
      }
      case 'detach': {
        this.attaching.delete(msg.sessionId);
        this.attached.delete(msg.sessionId); this.faults.forget(msg.sessionId);
        this.output.detach(msg.sessionId);
        this.seq.delete(msg.sessionId);
        this.manager.writers?.detach(this, msg.sessionId);
        return;
      }
      case 'input': {
        if (!this.helloOk) return;
        if (this.attached.has(msg.sessionId)) this.output.typed(msg.sessionId);
        const refused = this.faults.run('input', msg.sessionId, () => this.manager.deliverInput(this, device, msg));
        if (refused) this.refuse(refused);
        return;
      }
      case 'resize': {
        if (!this.helloOk) return;
        this.faults.run('resize', msg.sessionId, () => this.manager.deliverResize(msg.sessionId, msg.cols, msg.rows));
        return;
      }
      case 'ping': {
        this.output.flush(); // the page takes the answer for a sign that it has everything
        this.send({ kind: 'pong' });
        return;
      }
      default:
        // A pong is only a sign of life. Unknown kind ⇒ ignore.
        return;
    }
  }

  private onStateChange(state: string): void {
    if (state === 'disconnected') {
      if (this.iceDisconnectTimer) return;
      this.iceDisconnectTimer = setTimeout(() => this.manager.teardown(this.pairId), ICE_DISCONNECT_GRACE_MS);
      this.iceDisconnectTimer.unref?.();
    } else if (state === 'connected') {
      if (this.iceDisconnectTimer) {
        clearTimeout(this.iceDisconnectTimer);
        this.iceDisconnectTimer = undefined;
      }
    } else if (state === 'failed' || state === 'closed') {
      this.manager.teardown(this.pairId);
    }
  }

  private send(msg: DirectMessage, answered?: () => void): void {
    if (this.closed || !this.dc || !this.dc.isOpen()) return;
    try {
      this.secure?.send(msg, undefined, answered);
      this.output.sent();
    } catch {
      // Drop the frame rather than kill the connection; a genuinely dead
      // channel is detected by onClosed/onError or missed pings.
    }
  }
}

/**
 * Manages client-initiated WebRTC peers behind an injectable node-datachannel
 * factory. Answers offers, relays ICE, and fans terminal output/screen to all
 * attached peers over the `ftown` DataChannel.
 */
export class DirectPeerManager {
  readonly security?: BridgeSecurityService;
  readonly bridgeId: string;
  readonly onCommand?: DirectCommands;
  readonly stops?: () => number;
  private readonly sendSignalCb: (msg: SignalMessage) => void;
  readonly writers?: InputWriters;
  private readonly onInputCb: (sessionId: string, data: string) => void;
  private readonly onResizeCb: (sessionId: string, cols: number, rows: number) => void;
  private readonly onAttachCb: (sessionId: string, deliver: (screen: string) => void) => string | void;
  private readonly factory: PeerConnectionFactory;
  private readonly peers = new Map<string, DirectPeer>();

  private readonly localOnly: boolean;

  constructor(options: DirectPeerManagerOptions) {
    this.localOnly = options.localOnly ?? false;
    this.security = options.security;
    this.bridgeId = options.bridgeId;
    this.onCommand = options.onCommand;
    this.stops = options.stops;
    this.sendSignalCb = options.sendSignal;
    this.writers = options.writers;
    this.onInputCb = options.onInput;
    this.onResizeCb = options.onResize;
    this.onAttachCb = options.onAttach;
    this.factory = options.peerConnectionFactory ?? defaultPeerConnectionFactory;
  }

  /** Never throws — a malformed signal must not propagate into the publication listener. */
  handleSignal(msg: SignalMessage): void {
    if (msg.bridgeId !== this.bridgeId) return;
    if (typeof msg.pairId !== 'string' || msg.pairId === '') return;
    try {
      switch (msg.type) {
        case 'webrtc_offer': {
          if (typeof msg.payload !== 'string' || msg.payload === '') return;
          if (typeof msg.clientId !== 'string' || msg.clientId === '') return;
          // Replace any prior pairing for this pairId AND any stale peer of the
          // same client (reconnect) so a session never gets duplicate frames.
          this.teardown(msg.pairId);
          for (const peer of [...this.peers.values()]) {
            if (peer.clientId === msg.clientId) this.teardown(peer.pairId);
          }
          const pc = this.factory(`ftown-${msg.pairId}`, { iceServers: this.localOnly ? [] : [...STUN_SERVERS] });
          const peer = new DirectPeer(this, pc, msg.pairId, msg.clientId);
          this.peers.set(msg.pairId, peer);
          try {
            peer.applyOffer(msg.payload);
          } catch {
            // Malformed SDP: abort just this pairing attempt and tell the client.
            this.teardown(msg.pairId);
            this.emitSignal({ type: 'webrtc_close', pairId: msg.pairId, clientId: msg.clientId, payload: '' });
          }
          return;
        }
        case 'webrtc_ice': {
          if (typeof msg.payload !== 'string') return;
          this.peers.get(msg.pairId)?.applyIce(msg.payload);
          return;
        }
        case 'webrtc_close': {
          this.teardown(msg.pairId);
          return;
        }
        default:
          // webrtc_answer (our own echo) and anything else ⇒ ignore.
          return;
      }
    } catch (err) {
      console.error('[DirectTransport] Failed to handle signal:', err);
    }
  }

  /**
   * Takes over a connection made to the bridge's fixed address. `dc` is its pre-negotiated channel. Returns false, leaving the
   * caller to close the connection, when the pair id is already in use or too many such peers are still unauthenticated.
   */
  adoptAddressed(pc: DirectPeerConnection, dc: DirectDataChannel, pairId: string): boolean {
    if (this.peers.has(pairId)) return false;
    let waiting = 0;
    for (const peer of this.peers.values()) if (peer.unauthenticatedAddressed) waiting++;
    if (waiting >= MAX_UNAUTHENTICATED_ADDRESSED) return false;
    // Its own pair id as client id: an addressed peer has not named a client, and must never displace a signaled one.
    const peer = new DirectPeer(this, pc, pairId, pairId, true);
    this.peers.set(pairId, peer);
    peer.adopt(dc);
    return true;
  }

  sendOutput(sessionId: string, data: string): void {
    for (const peer of this.peers.values()) peer.sendOutput(sessionId, data);
  }

  sendScreen(sessionId: string, data: string): void {
    for (const peer of this.peers.values()) peer.sendScreen(sessionId, data);
  }

  hasAttachedPeers(sessionId: string): boolean {
    for (const peer of this.peers.values()) {
      if (peer.hasAttached(sessionId)) return true;
    }
    return false;
  }

  closeAll(): void {
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
  }
  async drain(): Promise<void> { await Promise.all([...this.peers.values()].map(peer => peer.drain())); }

  teardown(pairId: string): void {
    const peer = this.peers.get(pairId);
    if (!peer) return;
    this.peers.delete(pairId);
    peer.close();
  }

  emitSignal(partial: Omit<SignalMessage, 'bridgeId'>): void {
    this.sendSignalCb({ ...partial, bridgeId: this.bridgeId });
  }

  getScreen(sessionId: string, deliver: (screen: string) => void): string | void {
    return this.onAttachCb(sessionId, deliver);
  }

  deliverInput(peer: object, device: string, input: Extract<DirectMessage, { kind: 'input' }>): Written | undefined {
    if (this.writers) return this.writers.input(peer, device, input);
    this.onInputCb(input.sessionId, input.data);
    return undefined;
  }

  deliverResize(sessionId: string, cols: number, rows: number): void {
    this.onResizeCb(sessionId, cols, rows);
  }
}
