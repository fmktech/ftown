import { workspaceGatewayOrigin } from '../../../../bridge/src/workspace/browser-invitation';
import { ofOneTerminal, PeerInputs } from './peer-inputs';
import { PeerHeartbeat } from './peer-heartbeat';
import { applicationJson, type SecureEndpointRuntime } from "../secure-endpoint-runtime";
import type { ApplicationJson, ApplicationRoute } from "@security/protocol";
import { FrameAssembler, isFrame } from "../../../../bridge/src/direct-transport/framing";

export type DirectCommandRoute = Extract<ApplicationRoute, { kind: "command" }>;
import {
  DIRECT_PROTOCOL_VERSION,
  LOOPBACK_TIMEOUT_MS,
  type DirectMessage,
  type TerminalDataHandlers,
  COMMANDS_ANNOUNCE_MS,
  DirectUnsentError,
  type DirectCommandHandle,
} from './contract';

/** WebSocket readyState value for an open socket (browser constant WebSocket.OPEN). */
const WS_OPEN = 1;

/**
 * Minimal structural view of a browser WebSocket — only what {@link LoopbackPeer}
 * uses. Kept loose (event args typed `unknown`) so the real global WebSocket is
 * assignable and test fakes stay trivial.
 */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface LoopbackPeerOptions {
  bridgeId: string;
  clientId: string;
  port: number;
  /** Private HTTPS workspace origin whose /ws route carries the same encrypted frames. */
  gatewayOrigin?: string;
  /** Legacy source compatibility only; never sent or used for authorization. */
  nonce?: string;
  securityRuntime?: SecureEndpointRuntime;
  /** Injectable for tests; defaults to the browser-native WebSocket. */
  wsFactory?: WebSocketFactory;
  sessionSocket?: (pairId: string) => WebSocketLike;
}

/**
 * Public surface of {@link LoopbackPeer} — the same shape as WebRtcPeerApi minus
 * signaling (loopback needs no ICE/SDP exchange). Kept structural for test fakes.
 */
export interface LoopbackPeerApi {
  connect(): Promise<void>;
  probe(): Promise<boolean>;
  attach(sessionId: string, handlers: TerminalDataHandlers): void;
  detach(sessionId: string): void;
  sendInput(sessionId: string, data: string, typed?: boolean): void;
  inputSettled?(): Promise<boolean>;
  outputSettled?(): Promise<boolean>;
  answers?(): Promise<boolean>;
  sendResize(sessionId: string, cols: number, rows: number): void;
  close(): void;
  onClose(cb: () => void): void;
  /** Whether the bridge announced that this channel answers dashboard commands. */
  canCommand?(): boolean;
  whenCommandsKnown?(): Promise<boolean>;
  command?(route: DirectCommandRoute, data: unknown, beforeSend?: () => void): DirectCommandHandle<ApplicationJson>;
}

export type LoopbackPeerFactory = (opts: LoopbackPeerOptions) => LoopbackPeerApi;

const defaultWebSocketFactory: WebSocketFactory = (url) =>
  // Cast through unknown: the DOM WebSocket's event-handler signatures are not
  // structurally assignable under strictFunctionTypes, but its runtime shape
  // matches WebSocketLike exactly.
  new WebSocket(url) as unknown as WebSocketLike;

/** Longer than a screen takes on a slow line. After that the person decides about text that waits. */
const SETTLED_MS = 15_000;

/**
 * Same-machine loopback WebSocket rung. Connects to the bridge's local API
 * WS upgrade at ws://127.0.0.1:{port}/ws?nonce=… and speaks the identical
 * DirectMessage JSON protocol as the WebRTC DataChannel (hello/hello_ack gate,
 * ping/pong keepalive). connect() rejects after LOOPBACK_TIMEOUT_MS.
 */
export class LoopbackPeer implements LoopbackPeerApi {
  private readonly clientId: string;
  private readonly socketOrigin: string;
  private readonly bridgeId: string;
  private readonly pairId = crypto.randomUUID();
  private readonly securityRuntime?: SecureEndpointRuntime;
  private incoming: Promise<void> = Promise.resolve();
  private readonly assembler = new FrameAssembler();
  /** Set when the bridge announces that this channel answers dashboard commands. */
  private commandsOffered = false;
  private settleCommands!: (offered: boolean) => void;
  private readonly commandsKnown = new Promise<boolean>(resolve => { this.settleCommands = resolve; });
  private commandsTimer: ReturnType<typeof setTimeout> | null = null;
  private outgoing: Promise<void> = Promise.resolve();
  private readonly sessionSocket?: LoopbackPeerOptions['sessionSocket'];
  private readonly wsFactory: WebSocketFactory;

  private ws: WebSocketLike | null = null;

  private connectPromise: Promise<void> | null = null;
  private resolveConnect: (() => void) | null = null;
  private rejectConnect: ((err: Error) => void) | null = null;
  private settled = false;

  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly heartbeat = new PeerHeartbeat(() => this.send({ kind: 'ping' }), () => this.close());
  private readonly inputs = new PeerInputs(onReply => this.heartbeat.ping(onReply), message => this.send(message), () => this.heartbeat.alive());

  /** The computer knows `settle`. */
  private settles = false;
  private readonly questions = new Map<number, () => void>();
  private asked = 0;

  private closed = false;
  private readonly ended = new AbortController();

  private readonly handlers = new Map<string, TerminalDataHandlers>();
  private readonly closeCbs = new Set<() => void>();

  constructor(opts: LoopbackPeerOptions) {
    this.clientId = opts.clientId;
    this.socketOrigin = opts.gatewayOrigin ? workspaceGatewayOrigin(opts.gatewayOrigin).replace(/^https:/, 'wss:') : `ws://127.0.0.1:${opts.port}`;
    this.bridgeId = opts.bridgeId;
    this.securityRuntime = opts.securityRuntime;
    this.sessionSocket = opts.sessionSocket;
    this.wsFactory = opts.wsFactory ?? defaultWebSocketFactory;
  }

  connect(): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
    });
    this.connectTimer = setTimeout(
      () => this.fail(new Error('loopback timeout')),
      this.sessionSocket ? 15_000 : LOOPBACK_TIMEOUT_MS,
    );
    // A synchronous constructor throw (e.g. Safari mixed-content block on
    // ws://127.0.0.1) must become a rejection, never a synchronous throw, so
    // the ladder falls through to WebRTC silently.
    try {
      this.openSocket();
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    }
    return this.connectPromise;
  }

  private openSocket(): void {
    const url = `${this.socketOrigin}/ws?pairId=${encodeURIComponent(this.pairId)}`;
    const ws = this.sessionSocket ? this.sessionSocket(this.pairId) : this.wsFactory(url);
    this.ws = ws;
    ws.onopen = () => this.onOpen();
    ws.onmessage = (ev) => this.onFrame(ev.data);
    ws.onerror = () => this.fail(new Error('loopback socket error'));
    ws.onclose = () => this.close();
  }

  private onOpen(): void {
    if (!this.securityRuntime) { this.fail(new Error('Encrypted approval on the computer is required')); return; }
    void this.securityRuntime.handshake(this.bridgeId, this.secureChannel(), async packet => {
      if (!this.ws || this.ws.readyState !== WS_OPEN || this.closed) throw new Error('loopback closed');
      this.ws.send(JSON.stringify(packet));
    }, undefined, this.ended.signal).then(() => {
      if (this.closed) return;
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null; this.heartbeat.start(); this.resolve();
      // An older bridge never announces commands; stop waiting for it shortly after connecting.
      this.commandsTimer = setTimeout(() => this.settleCommands(false), COMMANDS_ANNOUNCE_MS);
    }).catch(() => this.fail(new Error('Encrypted loopback handshake failed')));
  }

  private secureChannel(): string { return `direct:loopback-ws:${this.bridgeId}:${this.pairId}`; }

  private onFrame(raw: unknown): void {
    if (!this.closed) this.inputs.received();
    this.incoming = this.incoming.then(async () => {
      if (this.closed || !this.securityRuntime || typeof raw !== 'string') return;
      // Large answers arrive as frames; anything else is one JSON envelope.
      const whole = isFrame(raw) ? this.assembler.push(raw) : raw;
      if (whole === null) return;
      const packet: unknown = JSON.parse(whole);
      for (const delivered of await this.securityRuntime.receive(packet, this.secureChannel())) {
        if (this.closed) return;
        const app = delivered.application;
        if (delivered.bridgeId !== this.bridgeId || app.route.kind !== 'terminal' || app.route.pairId !== this.pairId
          || !app.data || typeof app.data !== 'object' || Array.isArray(app.data) || typeof app.data.kind !== 'string'
          || app.route.frameType !== app.data.kind || app.route.sessionId !== ('sessionId' in app.data ? app.data.sessionId : '')) continue;
        this.handleMessage(app.data as unknown as DirectMessage);
      }
    }).catch(() => this.fail(new Error('Encrypted peer frame rejected')));
  }

  private handleMessage(msg: DirectMessage): void {
    ofOneTerminal(() => this.inputs.message(msg));
    if ((msg.kind === 'output' || msg.kind === 'screen') && msg.ask) this.send({ kind: 'pong' });
    switch (msg.kind) {
      case 'screen':
        ofOneTerminal(() => this.handlers.get(msg.sessionId)?.onScreen(msg.data));
        break;
      case 'output':
        ofOneTerminal(() => this.handlers.get(msg.sessionId)?.onOutput(msg.data));
        break;
      case 'ping':
        this.send({ kind: 'pong' });
        break;
      case 'pong':
        this.heartbeat.onPong();
        break;
      case 'capabilities':
        // From now on it answers a ping at once, also when output still waits there.
        if (msg.settles === true && !this.settles) { this.settles = true; this.send({ kind: 'settle', id: 0 }); }
        this.commandsOffered = msg.commands === true;
        this.settleCommands(this.commandsOffered);
        break;
      case 'settled':
        this.questions.get(msg.id)?.();
        break;
      default:
        break;
    }
  }

  probe(): Promise<boolean> { return this.heartbeat.probe(); }

  attach(sessionId: string, handlers: TerminalDataHandlers): void {
    this.handlers.set(sessionId, handlers);
    this.inputs.attach(sessionId, handlers);
  }

  detach(sessionId: string): void {
    this.handlers.delete(sessionId);
    this.inputs.detach(sessionId);
  }

  sendInput(sessionId: string, data: string, typed?: boolean): void {
    if (!this.closed) this.inputs.input(sessionId, data, typed);
  }

  /** The answer comes behind everything that was printed before, or behind a newer screen, and is read behind it. False: not within SETTLED_MS. */
  outputSettled(): Promise<boolean> {
    if (!this.settles) return this.answers(); // an older computer keeps this answer back as well, or has nothing that waits
    if (this.closed) return Promise.resolve(false);
    return new Promise(resolve => {
      const id = ++this.asked, done = (settled: boolean) => { clearTimeout(timer); this.closeCbs.delete(ended); this.questions.delete(id); resolve(settled); };
      const ended = () => done(false), timer = setTimeout(ended, SETTLED_MS);
      this.closeCbs.add(ended); this.questions.set(id, () => done(true));
      this.send({ kind: 'settle', id });
    });
  }

  answers(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    return new Promise(resolve => {
      const ended = () => resolve(false);
      this.closeCbs.add(ended);
      this.heartbeat.ping(() => { this.closeCbs.delete(ended); resolve(true); });
    });
  }

  inputSettled(): Promise<boolean> { return this.inputs.settled(); }

  sendResize(sessionId: string, cols: number, rows: number): void {
    this.send({ kind: 'resize', sessionId, cols, rows });
  }

  private send(msg: DirectMessage): void {
    this.outgoing = this.outgoing.then(async () => {
      if (this.closed || !this.securityRuntime) return;
      const packet = await this.securityRuntime.sealApplication(this.bridgeId, this.secureChannel(), { type: 'application',
        route: { kind: 'terminal', sessionId: 'sessionId' in msg ? msg.sessionId : '', frameType: msg.kind, pairId: this.pairId },
        data: applicationJson(msg), mcp: null });
      if (!this.closed && this.ws && this.ws.readyState === WS_OPEN) this.ws.send(JSON.stringify(packet));
    }).catch(() => this.fail(new Error('Encrypted peer send failed')));
  }

  canCommand(): boolean { return this.commandsOffered && !this.closed; }

  /** Resolves once it is known whether the bridge serves commands here: its announcement, a short wait after connecting, or close. */
  whenCommandsKnown(): Promise<boolean> { return this.commandsKnown; }

  /**
   * Sends one dashboard command on this channel, in call order with other commands and terminal frames. `sent` settles once the
   * command has left; `answer` settles with the bridge's reply, or rejects with DirectUnsentError when it never left.
   */
  command(route: DirectCommandRoute, data: unknown, beforeSend?: () => void): DirectCommandHandle<ApplicationJson> {
    this.inputs.lettersFirst();
    let markSent!: () => void;
    const sent = new Promise<void>(resolve => { markSent = resolve; });
    const answer = new Promise<ApplicationJson>((resolve, reject) => {
      this.outgoing = this.outgoing.then(async () => {
        if (this.closed || !this.securityRuntime) { reject(new DirectUnsentError()); markSent(); return; }
        let transmitted = false;
        this.securityRuntime.request(this.bridgeId, this.secureChannel(), route, data, async packet => {
          beforeSend?.();
          if (!this.ws || this.ws.readyState !== WS_OPEN || this.closed) throw new Error('Direct channel closed');
          this.ws.send(JSON.stringify(packet));
          transmitted = true; markSent();
        }).then(resolve, (error: unknown) => { reject(transmitted ? error : new DirectUnsentError()); markSent(); });
        await sent;
      });
    });
    return { sent, answer };
  }

  onClose(cb: () => void): void {
    if (this.closed) {
      cb();
      return;
    }
    this.closeCbs.add(cb);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ended.abort();
    if (this.commandsTimer) clearTimeout(this.commandsTimer);
    this.settleCommands(false);

    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.heartbeat.stop();
    this.inputs.end();

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    if (!this.settled) {
      this.reject(new Error('loopback closed'));
    }

    for (const cb of this.closeCbs) cb();
    this.closeCbs.clear();
    this.handlers.clear();
  }

  private fail(err: Error): void {
    if (!this.settled) this.reject(err);
    this.close();
  }

  private resolve(): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveConnect?.();
  }

  private reject(err: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.rejectConnect?.(err);
  }
}
