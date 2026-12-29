import { TerminalFaults } from './terminal-faults.js';
import { APART_MS, JoinedOutput, MESSAGE_CHARS } from './joined-output.js';
import type { InputWriters, Written } from './input-writers.js';
import { MessageRoom } from './message-room.js';
import { PacedOutput } from './paced-output.js';
import { timingSafeEqual } from 'node:crypto';
import { MAX_ENVELOPE_BYTES } from '../security/crypto.js';
import type { BridgeSecurityService } from '../security/bridge/security.js';
import { EncryptedPeerChannel, type DirectCommands } from '../security/bridge/direct.js';
import type { InboundTransportContext } from '../security/protocol.js';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import {
  DIRECT_PROTOCOL_VERSION,
  PING_INTERVAL_MS,
  type DirectMessage,
} from './contract.js';

/** WebSocket upgrade path on the loopback local API server. */
const WS_PATH = '/ws';
const MAX_MISSED_PINGS = 2;
/**
 * Max chars per frame `data` field — mirrors peer-manager's discipline so the
 * loopback rung chunks screens/output identically: one `screen` frame (stream
 * reset) followed by `output` continuations, receivers apply them in order.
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

function constantTimeEq(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Same loopback host guard the HTTP handler applies (defense in depth). */
function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/.test(hostHeader);
}

function isLocalhostOrigin(origin: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(origin);
}

export interface LoopbackPeerServerOptions {
  security?: BridgeSecurityService;
  /** This bridge's identity (as advertised on bridges:presence). */
  bridgeId: string;
  /** Per-process nonce; upgrade requires `?nonce=` to match this exactly. */
  nonce: string;
  /** Additional origin-bound browser credentials issued by local approval. */
  authorize?: (token: string, origin: string) => boolean;
  /** Exact non-localhost origins allowed to upgrade (typically the api-url origin). */
  allowedOrigins: string[];
  /** `input` frames feed here (same sink as terminal-input / DataChannel). */
  onInput: (sessionId: string, data: string) => void;
  /** Input that pages have numbered. One for all kinds of connections. Without it, input is taken as it comes. */
  writers?: InputWriters;
  /** `resize` frames feed here (same sink as terminal-input / DataChannel). */
  onResize: (sessionId: string, cols: number, rows: number) => void;
  /**
   * Supplies the full serialized screen for a session on attach: either returned
   * directly, or handed to `deliver` later (return nothing). The peer joins the
   * session's output stream at the moment the screen is delivered, so it never
   * receives output that precedes its own snapshot.
   */
  onAttach: (sessionId: string, deliver: (screen: string) => void) => string | void;
  /**
   * Hands over output that brings a page to the screen of now after a part was skipped, at a cut in the stream as `onAttach` does.
   * Without it nothing is ever skipped.
   */
  onCatchUp?: (sessionId: string, deliver: (screen: string) => void) => void;
  /** Serves dashboard commands arriving on a peer's channel. */
  onCommand?: DirectCommands;
  /** Test seams. */
  now?: () => number;
  later?: (ms: number, run: () => void) => () => void;
  /** The stops of this computer so far, see own-stop.ts. */
  stops?: () => number;
}

/** What a LoopbackPeer needs from its socket: a `ws` WebSocket, or a stream of an authenticated browser-device session. */
interface PeerSocket {
  readonly open: boolean;
  send(data: string): void;
  close(): void;
}

const PAIR_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A workspace browser must complete the encrypted hello within this time or is dropped. */
const WORKSPACE_HELLO_MS = 8_000;
/** Shorter than an older page waits for the answer to its ping: 5 s after a pause. */
const PONG_WAITS_MS = 4_000;
/** So many questions of a page wait at most. The oldest is dropped: a page that gets no answer lets the person decide. */
const QUESTIONS = 50;
/** An older page is asked by messages of their own, so it gets the output in fewer ones. */
const OLDER_APART_MS = 50;
/** A terminal that prints more than the page can take shows its screen of now no more often than this. */
const SCREEN_EVERY_MS = 500;

function webSocketPeer(ws: WebSocket): PeerSocket {
  return {
    get open() { return ws.readyState === WebSocket.OPEN; },
    send(data) { if (ws.readyState === WebSocket.OPEN) ws.send(data); },
    close() {
      try { ws.close(); } catch { /* already gone */ }
      try { ws.terminate(); } catch { /* already gone */ }
    },
  };
}

function decode(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf-8');
  return Buffer.from(data as Buffer).toString('utf-8');
}

/**
 * One browser WebSocket (one tab). Owns hello gating, per-session monotonic seq,
 * attach set, and app-level ping/pong keepalive — mirrors DirectPeer semantics
 * over a `ws` socket instead of a node-datachannel DataChannel.
 */
class LoopbackPeer {
  private readonly server: LoopbackPeerServer;
  private readonly socket: PeerSocket;
  readonly pairId: string;
  private helloOk = false;
  private closed = false;
  private readonly attached = new Set<string>();
  /** Attach requests still waiting for their screen, by session. */
  private readonly attaching = new Map<string, object>();
  private readonly seq = new Map<string, number>();
  private pingTimer?: ReturnType<typeof setInterval>;
  private missedPings = 0;
  private readonly secure?: EncryptedPeerChannel;
  /** Small pieces that wait a moment for more. It passes them on to `output`. */
  private readonly joined: JoinedOutput;
  /** Output that waits because enough is on the way. */
  private readonly output: PacedOutput;
  private readonly room: MessageRoom;
  private stopWaitingForRoom?: () => void;
  /** The page is too far behind: no output until it has read what is on its way. */
  private skipping = false;
  /** Sessions with skipped output, until their catch-up is on its way. */
  private readonly missed = new Map<string, object>();
  /** Characters printed for this page, and those it has been sent or that a newer screen has replaced, by session. */
  private readonly printed = new Map<string, number>();
  private readonly gone = new Map<string, number>();
  /** Questions of the page whether it has everything: how much must be gone before the answer. */
  private unanswered: { ends: Map<string, number>; answer: DirectMessage; stop?: () => void }[] = [];
  /** The page asks this with `settle`. An older one has only its ping for it. */
  private asksToSettle = false;
  /** Last screens of programs that ended before this page had everything; undefined until the screen is there. */
  private readonly ended = new Map<string, string | undefined>();

  get authenticated(): boolean { return this.helloOk; }

  constructor(server: LoopbackPeerServer, socket: PeerSocket, pairId: string, authenticatedEndpointId?: string) {
    this.server = server;
    this.socket = socket;
    this.pairId = pairId;
    // Counted here: what waits behind this for a slow page has been joined, and must not make room for more.
    this.joined = new JoinedOutput((sessionId, data) => { this.joined.sent(); this.pass(sessionId, data); }, { now: server.now, later: server.later,
      apart: () => this.asksToSettle || !server.onCatchUp ? APART_MS : OLDER_APART_MS });
    this.room = new MessageRoom(server.now);
    this.output = new PacedOutput({ now: server.now, later: server.later, ping: () => this.ping(), skip: sessionIds => this.skip(sessionIds), asking: () => server.askingPeers(),
      write: (sessionId, data) => { this.sendChunks(sessionId, data); this.gone.set(sessionId, (this.gone.get(sessionId) ?? 0) + data.length); this.answer(); } });
    if (server.security) {
      const route: InboundTransportContext = { transport: 'loopback-ws', channel: `direct:loopback-ws:${server.bridgeId}:${pairId}`,
        bridgeId: server.bridgeId, pairId };
      if (authenticatedEndpointId !== undefined) route.authenticatedEndpointId = authenticatedEndpointId;
      this.secure = new EncryptedPeerChannel(server.security, route,
        json => socket.send(json), (frame, device) => this.handleFrame(JSON.stringify(frame), device),
        () => { this.helloOk = true; }, () => server.remove(this), server.onCommand, server.stops, !!server.writers, !!server.onCatchUp);
    }
    this.startKeepalive();
  }

  get isClosed(): boolean { return this.closed; }
  get isAsked(): boolean { return this.output.askedLately; }
  get isSkipping(): boolean { return this.skipping; }

  receive(data: string): void {
    if (this.closed) return;
    if (!this.secure) { this.server.remove(this); return; }
    void this.secure.receive(data);
  }

  hasAttached(sessionId: string): boolean {
    return this.attached.has(sessionId);
  }

  sendScreen(sessionId: string, data: string): void {
    if (!this.attached.has(sessionId)) return;
    this.forget(sessionId); // this screen has everything
    const chunks = chunkData(data);
    this.seq.set(sessionId, chunks.length - 1);
    this.sendCounted({ kind: 'screen', sessionId, data: chunks[0], seq: 0 });
    for (let i = 1; i < chunks.length; i++) {
      this.sendCounted({ kind: 'output', sessionId, data: chunks[i], seq: i, ...this.server.writers?.writtenOn(this, sessionId) });
    }
    if (this.skipping) this.ping(); // the page has caught up only when it has read this too
    this.answer();
  }

  sendOutput(sessionId: string, data: string): void {
    if (!this.attached.has(sessionId)) return;
    const told = this.server.writers?.startedAnew(this, sessionId);
    if (told) this.refuse(told);
    this.joined.push(sessionId, data);
  }

  private pass(sessionId: string, data: string): void {
    if (!this.server.onCatchUp) { this.sendChunks(sessionId, data); return; }
    this.printed.set(sessionId, (this.printed.get(sessionId) ?? 0) + data.length);
    if (this.missed.has(sessionId)) return;
    if (this.skipping) { this.missed.set(sessionId, {}); return; }
    // Small pieces always go, there are never too many of them.
    if (data.length >= MESSAGE_CHARS - 1 && (this.room.used || this.output.floods)) { this.output.forget(sessionId); this.missed.set(sessionId, {}); this.waitForRoom(); return; }
    this.output.push(sessionId, data);
  }

  /** Terminals that printed more than the page can take get their screen of now when there is room for it. */
  private waitForRoom(): void {
    this.stopWaitingForRoom ??= this.later(Math.max(SCREEN_EVERY_MS, this.room.screenIn), () => {
      this.stopWaitingForRoom = undefined;
      if (this.skipping || !this.missed.size) return; // the answer of the page brings the screen
      this.catchUp();
    });
  }

  /**
   * The answer tells the page that it has all that was printed before the question. So it waits until that is on its way, or a newer
   * screen. A pong does not wait forever: without it an older page would take the connection for dead. What somebody types on such a page
   * during that wait can then still meet a screen that is not the newest.
   */
  private answerBehindOutput(answer: DirectMessage): void {
    const question: (typeof this.unanswered)[number] = { answer, ends: new Map([...this.printed].filter(([sessionId, end]) => (this.gone.get(sessionId) ?? 0) < end)) };
    this.unanswered.push(question); this.answer();
    if (this.unanswered.length > QUESTIONS) this.unanswered.shift()!.stop?.();
    if (answer.kind === 'pong' && this.unanswered.includes(question)) question.stop = this.later(PONG_WAITS_MS, () => { question.ends.clear(); this.answer(); });
  }
  /** An earlier question never waits for more than a later one, so pongs, which have no number, keep their order. */
  private answer(): void {
    this.unanswered = this.unanswered.filter(({ ends, answer, stop }) => {
      const ready = [...ends].every(([sessionId, end]) => (this.gone.get(sessionId) ?? 0) >= end);
      if (!ready) return true;
      stop?.(); this.send(answer);
      return false;
    });
  }
  private later(ms: number, run: () => void): () => void {
    if (this.server.later) return this.server.later(ms, run);
    const timer = setTimeout(run, ms); timer.unref?.();
    return () => clearTimeout(timer);
  }

  private skip(sessionIds: string[]): void {
    if (this.closed) return;
    this.skipping = true;
    for (const sessionId of sessionIds) this.missed.set(sessionId, {});
    this.ping(); // its answer means that everything before it has been read
  }

  /** Nothing is owed to the page for this session any more. */
  private forget(sessionId: string): void {
    this.missed.delete(sessionId); this.ended.delete(sessionId);
    if (this.printed.has(sessionId)) this.gone.set(sessionId, this.printed.get(sessionId)!);
    this.joined.forget(sessionId); this.output.forget(sessionId);
  }

  /** The computer lets go of a program's screen. True: this page may still need it. */
  sessionEnding(sessionId: string): boolean {
    if (!this.missed.has(sessionId) && !this.output.has(sessionId) && !this.joined.has(sessionId)) return false;
    if (this.missed.has(sessionId)) this.missed.set(sessionId, {}); // a catch-up that is being made would be empty
    this.ended.set(sessionId, undefined);
    return true;
  }

  sessionEnded(sessionId: string, screen: string): void {
    if (this.closed || !this.ended.has(sessionId)) return;
    this.ended.set(sessionId, screen);
    if (!this.skipping && this.missed.has(sessionId)) this.sendCatchUp(sessionId, screen);
  }

  private sendChunks(sessionId: string, data: string): void {
    for (const chunk of chunkData(data)) {
      const next = (this.seq.get(sessionId) ?? 0) + 1;
      this.seq.set(sessionId, next);
      this.sendCounted({ kind: 'output', sessionId, data: chunk, seq: next, ...this.server.writers?.writtenOn(this, sessionId) });
    }
  }

  private sendCounted(msg: Extract<DirectMessage, { kind: 'screen' | 'output' }>): void {
    this.room.sent();
    if (this.asksToSettle) { this.send(this.output.wrote(msg.data, true) ? { ...msg, ask: true } : msg); return; }
    this.send(msg);
    this.output.wrote(msg.data);
  }

  private refuse(refused: Written): void { this.send(refused); this.ping(() => this.server.writers?.refusalRead(this, refused)); }

  /** `read`: the page has answered, so it has read everything before this. */
  private ping(read?: () => void): void {
    this.output.asked(); this.room.sent();
    this.send({ kind: 'ping' }, read);
  }

  private catchUp(): void {
    this.skipping = false;
    for (const [sessionId, request] of [...this.missed]) {
      this.server.onCatchUp?.(sessionId, screen => {
        if (this.closed || this.missed.get(sessionId) !== request) return;
        const text = screen || this.ended.get(sessionId); // without an emulator the program has ended
        if (text !== undefined || !this.ended.has(sessionId)) this.sendCatchUp(sessionId, text ?? '');
      });
    }
  }

  private sendCatchUp(sessionId: string, screen: string): void {
    this.forget(sessionId);
    this.sendChunks(sessionId, screen);
    if (this.skipping) this.ping(); // the page has caught up only when it has read this too
    this.answer();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.server.writers?.end(this);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.missed.clear(); this.ended.clear(); this.printed.clear(); this.gone.clear(); for (const { stop } of this.unanswered) stop?.();
    this.unanswered = [];
    this.joined.stop(); this.stopWaitingForRoom?.();
    this.output.stop();
    this.attached.clear();
    this.seq.clear();
    this.secure?.close();
    this.socket.close();
  }

  private startKeepalive(): void {
    if (this.pingTimer) return;
    this.missedPings = 0;
    this.pingTimer = setInterval(() => {
      if (this.missedPings >= MAX_MISSED_PINGS) {
        this.server.remove(this);
        return;
      }
      this.missedPings += 1;
      this.ping();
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
          this.server.remove(this);
          return;
        }
        this.helloOk = true;
        this.send({ kind: 'hello_ack', bridgeId: this.server.bridgeId, protocolVersion: DIRECT_PROTOCOL_VERSION });
        return;
      }
      case 'attach': {
        if (!this.helloOk) return;
        const sessionId = msg.sessionId;
        // Before the screen, which can take a while or never come.
        const written = this.server.writers?.attach(this, device, msg);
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
          this.ping(); // before the screen, so that it tells how far away the page is
          this.sendScreen(sessionId, screen);
        };
        const immediate = this.faults.run('attach', sessionId, () => this.server.getScreen(sessionId, deliver));
        if (typeof immediate === 'string') deliver(immediate);
        return;
      }
      case 'detach': {
        this.attaching.delete(msg.sessionId);
        this.attached.delete(msg.sessionId); this.faults.forget(msg.sessionId);
        this.forget(msg.sessionId); this.joined.detach(msg.sessionId); this.output.detach(msg.sessionId);
        // Nobody waits for this terminal any more. Opened again it begins anew.
        this.printed.delete(msg.sessionId); this.gone.delete(msg.sessionId);
        for (const { ends } of this.unanswered) ends.delete(msg.sessionId);
        this.answer();
        this.seq.delete(msg.sessionId);
        this.server.writers?.detach(this, msg.sessionId);
        return;
      }
      case 'input': {
        if (!this.helloOk) return;
        if (this.attached.has(msg.sessionId)) { this.joined.typed(msg.sessionId); this.output.typed(msg.sessionId); }
        const refused = this.faults.run('input', msg.sessionId, () => this.server.deliverInput(this, device, msg));
        if (refused) this.refuse(refused);
        return;
      }
      case 'resize': {
        if (!this.helloOk) return;
        this.faults.run('resize', msg.sessionId, () => this.server.deliverResize(msg.sessionId, msg.cols, msg.rows));
        return;
      }
      case 'ping': {
        // A page of today only wants to know that the computer is there. An older one has no other question than this.
        if (this.asksToSettle && !this.unanswered.some(({ answer }) => answer.kind === 'pong')) { this.send({ kind: 'pong' }); return; }
        this.joined.flush();
        this.answerBehindOutput({ kind: 'pong' });
        return;
      }
      case 'settle': {
        if (!this.helloOk || !Number.isSafeInteger(msg.id)) return;
        this.asksToSettle = true;
        this.joined.flush();
        this.answerBehindOutput({ kind: 'settled', id: msg.id });
        return;
      }
      case 'pong': {
        this.output.answered();
        if (this.skipping) { if (this.output.caughtUp) this.catchUp(); return; }
        this.output.goOn();
        if (this.output.empty && !this.missed.size) this.ended.clear();
        return;
      }
      default:
        // Unknown kind ⇒ ignore.
        return;
    }
  }

  private send(msg: DirectMessage, answered?: () => void): void {
    if (this.closed || !this.socket.open) return;
    try {
      this.secure?.send(msg, undefined, answered);
      // Output has been counted already, and questions follow it: they must not hold it up.
      if (msg.kind !== 'ping' && msg.kind !== 'output') this.joined.sent();
    } catch {
      // Drop the frame rather than kill the socket; a genuinely dead socket is
      // caught by close/error or missed pings. One socket's failure must never
      // touch another.
    }
  }
}

/**
 * Loopback WebSocket rung. Attaches an `upgrade` handler to the existing
 * 127.0.0.1 local API http.Server, gating upgrades on nonce + Origin + loopback
 * host (L1), then speaks the DirectMessage wire protocol (L3) over each socket.
 * Multiple concurrent sockets (tabs) are allowed; output/screen fan to all
 * attached sockets.
 */
export class LoopbackPeerServer {
  readonly security?: BridgeSecurityService;
  readonly bridgeId: string;
  readonly onCommand?: DirectCommands;
  readonly onCatchUp?: LoopbackPeerServerOptions['onCatchUp'];
  readonly now?: () => number;
  readonly later?: LoopbackPeerServerOptions['later'];
  readonly stops?: LoopbackPeerServerOptions['stops'];
  private readonly nonce: string;
  private readonly authorize?: (token: string, origin: string) => boolean;
  private readonly allowedOrigins: string[];
  readonly writers?: InputWriters;
  private readonly onInputCb: (sessionId: string, data: string) => void;
  private readonly onResizeCb: (sessionId: string, cols: number, rows: number) => void;
  private readonly onAttachCb: (sessionId: string, deliver: (screen: string) => void) => string | void;
  private readonly wss: WebSocketServer;
  private readonly peers = new Set<LoopbackPeer>();
  private httpServer?: HttpServer;
  private upgradeHandler?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

  constructor(options: LoopbackPeerServerOptions) {
    this.security = options.security;
    this.bridgeId = options.bridgeId;
    this.onCommand = options.onCommand;
    this.onCatchUp = options.onCatchUp;
    this.now = options.now;
    this.later = options.later;
    this.stops = options.stops;
    this.nonce = options.nonce;
    this.authorize = options.authorize;
    this.allowedOrigins = options.allowedOrigins;
    this.writers = options.writers;
    this.onInputCb = options.onInput;
    this.onResizeCb = options.onResize;
    this.onAttachCb = options.onAttach;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_ENVELOPE_BYTES });
  }

  /** Binds the loopback WS upgrade handler onto the running local API server. */
  attach(server: HttpServer): void {
    this.httpServer = server;
    this.upgradeHandler = (req, socket, head) => this.handleUpgrade(req, socket, head);
    server.on('upgrade', this.upgradeHandler);
  }

  sendOutput(sessionId: string, data: string): void {
    for (const peer of this.peers) peer.sendOutput(sessionId, data);
  }

  sendScreen(sessionId: string, data: string): void {
    for (const peer of this.peers) peer.sendScreen(sessionId, data);
  }

  hasAttachedPeers(sessionId: string): boolean {
    for (const peer of this.peers) {
      if (peer.hasAttached(sessionId)) return true;
    }
    return false;
  }

  /** Pages that share the questions about how far they have read. */
  askingPeers(): number { return [...this.peers].filter(peer => peer.isAsked).length; }

  /** Pages that get no output right now because they are too far behind. */
  skippingPeers(): number { return [...this.peers].filter(peer => peer.isSkipping).length; }

  /** The computer lets go of a program's screen. Pages that miss output get the text handed over here as their catch-up. */
  sessionEnding(sessionId: string): ((screen: string) => void) | undefined {
    const behind = [...this.peers].filter(peer => peer.sessionEnding(sessionId));
    return behind.length ? screen => { for (const peer of behind) peer.sessionEnded(sessionId, screen); } : undefined;
  }

  disconnectPeers(): void {
    for (const peer of this.peers) peer.close();
    this.peers.clear();
  }

  closeAll(): void {
    if (this.httpServer && this.upgradeHandler) {
      this.httpServer.removeListener('upgrade', this.upgradeHandler);
      this.upgradeHandler = undefined;
    }
    for (const peer of this.peers) peer.close();
    this.peers.clear();
    try { this.wss.close(); } catch { /* already closed */ }
  }

  /** Internal: drops a peer and closes its socket (called on close/error/death). */
  remove(peer: LoopbackPeer): void {
    this.peers.delete(peer);
    peer.close();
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

  /** Caller has validated the standard workspace gateway host and the configured browser origin.
   * The encrypted hello still admits the browser through the workspace policy before any terminal action. */
  acceptWorkspaceBrowser(req: IncomingMessage, socket: Duplex, head: Buffer, pairId: string): void {
    if (!this.security?.options.workspace || !this.originAllowed(req.headers.origin)) { socket.destroy(); return; }
    this.wss.handleUpgrade(req, socket, head, ws => {
      const peer = this.addWebSocketPeer(ws, pairId);
      const timeout = setTimeout(() => { if (!peer.authenticated) this.remove(peer); }, WORKSPACE_HELLO_MS);
      timeout.unref();
      ws.once('close', () => clearTimeout(timeout));
    });
  }

  /**
   * A terminal socket carried by an authenticated browser-device session: the in-process equivalent of
   * acceptWorkspaceBrowser. The encrypted hello and every frame still pass the workspace policy, which also requires the
   * packet sender to be `authenticatedEndpointId`. Returns null when refused.
   */
  acceptSessionSocket(pairId: string, authenticatedEndpointId: string, peer: { send(data: string): void; close(): void },
    options: { helloTimeoutMs?: number } = {}): { receive(data: string): void; close(): void } | null {
    if (!this.security?.options.workspace || typeof pairId !== 'string' || !PAIR_ID.test(pairId)
      || typeof authenticatedEndpointId !== 'string' || !authenticatedEndpointId) return null;
    for (const existing of this.peers) if (existing.pairId === pairId && !existing.isClosed) return null;
    let open = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const loopback = new LoopbackPeer(this, {
      get open() { return open; },
      send(data) { if (open) peer.send(data); },
      close() {
        if (!open) return;
        open = false;
        clearTimeout(timeout);
        try { peer.close(); } catch { /* already gone */ }
      },
    }, pairId, authenticatedEndpointId);
    this.peers.add(loopback);
    timeout = setTimeout(() => { if (!loopback.authenticated) this.remove(loopback); }, options.helloTimeoutMs ?? WORKSPACE_HELLO_MS);
    timeout.unref();
    return {
      receive: data => {
        if (!open) return;
        if (typeof data !== 'string' || Buffer.byteLength(data) > MAX_ENVELOPE_BYTES) { this.remove(loopback); return; }
        loopback.receive(data);
      },
      close: () => this.remove(loopback),
    };
  }

  private addWebSocketPeer(ws: WebSocket, pairId: string): LoopbackPeer {
    const peer = new LoopbackPeer(this, webSocketPeer(ws), pairId);
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      peer.receive(decode(data));
    });
    ws.on('close', () => this.remove(peer));
    ws.on('error', () => this.remove(peer));
    this.peers.add(peer);
    return peer;
  }
  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    } catch {
      this.reject(socket, 400, 'Bad Request');
      return;
    }
    // Not our path and no other upgrade listener exists on the local API
    // server: reject rather than leave the socket dangling (fd leak).
    if (url.pathname !== WS_PATH) {
      this.reject(socket, 404, 'Not Found');
      return;
    }

    if (!isLoopbackHost(req.headers.host)) {
      this.reject(socket, 421, 'Misdirected Request');
      return;
    }
    if (!this.originAllowed(req.headers.origin)) {
      this.reject(socket, 403, 'Forbidden');
      return;
    }
    const pairId = url.searchParams.get('pairId');
    if (!this.security || !pairId || !/^[A-Za-z0-9_-]{1,128}$/.test(pairId)) {
      this.reject(socket, 403, 'Forbidden');
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.addWebSocketPeer(ws, pairId);
    });
  }

  private originAllowed(origin: string | undefined): boolean {
    if (typeof origin !== 'string' || origin === '') return false;
    if (isLocalhostOrigin(origin)) return true;
    return this.allowedOrigins.includes(origin);
  }

  private nonceMatches(nonce: string | null): boolean {
    if (typeof nonce !== 'string' || nonce === '') return false;
    return constantTimeEq(nonce, this.nonce);
  }

  private reject(socket: Duplex, code: number, reason: string): void {
    try {
      socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      // Socket already gone; destroy below is still safe.
    }
    socket.destroy();
  }
}
