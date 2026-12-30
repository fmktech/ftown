/**
 * Browser side of the authenticated bridge session: TLS 1.3 (WASM OpenSSL) over an untrusted carrier, then the
 * device proof, account unlock and application messages of session-protocol.ts. No platform imports, no DOM.
 */
import { equalBytes, toBase64Url } from './bytes.js';
import type { ByteCarrier } from './carrier.js';
import type { LedgerHooks } from './ledger-core.js';
import {
  ACCOUNT_UNLOCK_LABEL, ANSWER_PARTS_REQUEST, DEVICE_AUTH_LABEL, EXPORTER_LENGTH, FrameDecoder, MAX_MESSAGE_BYTES, MAX_PAIR_IN_FLIGHT, MAX_RPC_IN_FLIGHT, MAX_SDP_BYTES,
  MAX_SOCKETS, MAX_WS_DATA_CHARS, RosterAssembler, SESSION_VERSION, TLS_PROFILE, accountUnlockChallenge, deviceAuthChallenge,
  encodeMessage, exporterContext, isRpcPath, pairReceiptApproved, parseClientSession, parseServerOpening, parseServerPair,
  parseServerSession, receiptUsesLegacyLifetime, supportsCompatibleWorkspaceUnlock, supportsExtendedWorkspaceUnlock, supportsWorkspaceUnlock, isWorkspaceUnlockReceipt, type WorkspaceUnlockReceipt, type PairOp, type PasskeyAssertion, type RpcPath, type View,
} from './session-protocol.js';

/** What the session needs from one TLS client connection of the WASM module. */
export interface TlsClientEngine {
  readonly state: string;
  readonly error: string;
  start(): void;
  receive(ciphertext: Uint8Array): void;
  takeOutgoing(): Uint8Array[];
  negotiated(): { version: string; cipher: string; group: string };
  exporter(label: string, context: Uint8Array | null, length: number): Uint8Array;
  write(plaintext: Uint8Array): void;
  read(): Uint8Array[];
  close(): void;
}
export type TlsPins =
  | { spki: Uint8Array; spkiSha256?: undefined; certSha256?: Uint8Array }
  | { spki?: undefined; spkiSha256: Uint8Array; certSha256?: Uint8Array };
export interface TlsEngine { tlsClient(pins: TlsPins): TlsClientEngine }
const samePin = (one?: Uint8Array, other?: Uint8Array) => one === other || (!!one && !!other && equalBytes(one, other));
/** TLS whose first message is made before there is a carrier, so that it can go out together with the question for one. For one use. */
export interface BegunTls { readonly first: Uint8Array; readonly pins: TlsPins; engine: TlsClientEngine; end(): void }
export function beginTls(tls: TlsEngine, pins: TlsPins): BegunTls {
  const engine = tls.tlsClient(pins);
  try {
    engine.start();
    const parts = engine.takeOutgoing(), first = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) { first.set(part, at); at += part.length; }
    return { first, pins, engine, end: () => engine.close() };
  } catch (error) { engine.close(); throw error; }
}

export type UnlockState = { unlocked: true; until: number; receipt?: WorkspaceUnlockReceipt; legacyReceipt?: WorkspaceUnlockReceipt } | { unlocked: false };
export interface SessionSocket {
  readonly id: string;
  send(data: string): Promise<void>;
  onMessage(listener: (data: string) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}
export interface BrowserSession {
  readonly view: View & { leaseUntil: number };
  readonly unlockState: UnlockState;
  /** When something last came from this very computer, opened and proven by the encryption; also a part of a long answer. */
  readonly heardAt: number;
  unlock(assert: (challenge: Uint8Array) => Promise<{ credentialId: string; assertion: PasskeyAssertion }>): Promise<UnlockState>;
  /** Reuse an existing passkey confirmation. False means a fresh passkey confirmation is required. */
  resumeUnlock(receipt: WorkspaceUnlockReceipt, legacyReceipt?: WorkspaceUnlockReceipt): Promise<boolean>;
  fetchRoster(): Promise<unknown>;
  rpc(path: RpcPath, packet: unknown, signal?: AbortSignal): Promise<{ status: number; body?: unknown }>;
  /**
   * Resolves once the bridge opened the socket; rejects when it refused.
   * `asked` gets the socket at once, only to send: what follows the question arrives in its order, and a computer that refuses the socket
   * drops it. That spares a trip. Everything else is for the socket that is answered.
   */
  openSocket(id: string, asked?: (socket: Pick<SessionSocket, 'send'>) => void): Promise<SessionSocket>;
  offerDirect(sdp: string, hostOnly?: boolean): Promise<string>;
  /** Resolves with the computer's answer: this same connection carries data in both directions now. Rejects when it closes. */
  ping(): Promise<void>;
  onLocked(listener: () => void): void;
  onClose(listener: (error?: Error) => void): void;
  close(): void;
}
export interface PairingSession {
  request(op: PairOp, body: unknown): Promise<{ result: unknown; roster?: unknown }>;
  close(): void;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const KEEPALIVE_MS = 30_000;
const MAX_CARRIER_CHUNK = 1024 * 1024;
const MAX_PENDING_OUT = 8 * 1024 * 1024;
const MAX_UNREAD_SOCKET_MESSAGES = 256;
const SOCKET_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ID = 0x7fffffff;
const ML_DSA_87_SIGNATURE_BYTES = 4627;

class SessionClosed extends Error {}
class UnlockRefused extends Error {}

/** TLS over the carrier, with message framing. Calls `onOpen` once the profile is verified; every failure is final. */
class TlsChannel {
  #engine: TlsClientEngine;
  #carrier: ByteCarrier;
  #decoder = new FrameDecoder();
  #tail: Promise<void> = Promise.resolve();
  #pendingOut = 0;
  #established = false;
  #closed = false;
  #closeListeners: ((error?: Error) => void)[] = [];
  heardAt = Date.now();
  onOpen: () => void = () => {};
  onHeard: () => void = () => {};
  onMessage: (message: Record<string, unknown>) => void = () => {};

  constructor(tls: TlsEngine, pins: TlsPins, carrier: ByteCarrier, private readonly begun?: BegunTls) {
    this.#engine = begun?.engine ?? tls.tlsClient(pins);
    this.#carrier = carrier;
  }

  get closed() { return this.#closed; }

  start() {
    this.#carrier.onData(bytes => this.#receive(bytes));
    this.#carrier.onClose(error => this.close(error ?? new SessionClosed('Carrier closed')));
    if (this.begun) return;
    try {
      if (this.#engine.state !== 'new') throw new Error('TLS engine already used');
      this.#engine.start();
      this.#flush();
    } catch (error) { this.close(asError(error, 'TLS start failed')); }
  }

  onClose(listener: (error?: Error) => void) { this.#closeListeners.push(listener); }

  exporter(label: string, context: Uint8Array): Uint8Array {
    if (!this.#established || this.#closed) throw new SessionClosed('Session closed');
    const value = this.#engine.exporter(label, context, EXPORTER_LENGTH);
    if (!(value instanceof Uint8Array) || value.length !== EXPORTER_LENGTH) throw new Error('Invalid TLS exporter');
    return value;
  }

  /** Resolves when the carrier accepted the bytes of this message. */
  send(message: object): Promise<void> {
    if (this.#closed || !this.#established) return Promise.reject(new SessionClosed('Session closed'));
    try {
      this.#engine.write(encodeMessage(message));
      return this.#flush();
    } catch (error) {
      const failure = asError(error, 'Send failed');
      this.close(failure);
      return Promise.reject(failure);
    }
  }

  close(error?: Error) {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#engine.close();
      for (const chunk of this.#engine.takeOutgoing()) void this.#carrier.write(chunk).catch(() => undefined);
    } catch { /* The engine may already have failed. */ }
    try { this.#carrier.close(); } catch { /* Already closed. */ }
    for (const listener of this.#closeListeners.splice(0)) {
      try { listener(error); } catch { /* A listener cannot keep the session open. */ }
    }
  }

  #flush(): Promise<void> {
    for (const chunk of this.#engine.takeOutgoing()) {
      this.#pendingOut += chunk.length;
      if (this.#pendingOut > MAX_PENDING_OUT) {
        this.close(new Error('Outbound queue exceeded'));
        return Promise.reject(new SessionClosed('Session closed'));
      }
      this.#tail = this.#tail.then(async () => {
        if (this.#closed) return;
        await this.#carrier.write(chunk);
        this.#pendingOut -= chunk.length;
      });
    }
    const done = this.#tail;
    this.#tail = done.catch(error => this.close(asError(error, 'Carrier write failed')));
    return done;
  }

  #receive(bytes: Uint8Array) {
    if (this.#closed) return;
    try {
      if (!(bytes instanceof Uint8Array) || bytes.length > MAX_CARRIER_CHUNK) throw new Error('Invalid carrier data');
      this.#engine.receive(bytes);
      void this.#flush().catch(() => undefined);
      const state = this.#engine.state;
      if (state === 'failed') throw new Error('TLS failed: ' + this.#engine.error);
      // A peer's final message may share a read with its close_notify; deliver it before closing.
      if (state !== 'established' && !(state === 'closed' && this.#established)) {
        if (state === 'closed') throw new SessionClosed('TLS closed');
        return;
      }
      if (!this.#established) {
        const negotiated = this.#engine.negotiated();
        if (negotiated.version !== TLS_PROFILE.version || negotiated.cipher !== TLS_PROFILE.cipher || negotiated.group !== TLS_PROFILE.group) {
          throw new Error('Unexpected TLS profile');
        }
        this.#established = true;
        this.onOpen();
      }
      for (const plaintext of this.#engine.read()) {
        this.heardAt = Date.now();
        this.onHeard();
        for (const message of this.#decoder.push(plaintext)) {
          if (this.#closed) return;
          this.onMessage(message);
        }
      }
      if (state === 'closed') throw new SessionClosed('TLS closed');
    } catch (error) { this.close(asError(error, 'Session failed')); }
  }
}

function asError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback);
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function validBytes(value: unknown, length?: number): value is Uint8Array {
  return value instanceof Uint8Array && (length === undefined || value.length === length);
}

export function connectBrowserSession(options: {
  tls: TlsEngine; carrier: ByteCarrier; hooks: Pick<LedgerHooks, 'sha256'>; workspaceId: string;
  bridge: { memberId: string; spki: Uint8Array; certSha256?: Uint8Array };
  device: { memberId: string; accountId: string; sign(message: Uint8Array): Promise<Uint8Array> };
  view: View; timeoutMs?: number; keepaliveMs?: number;
  /** Begun with the same pins as `bridge`, else it is refused; its first message is on the carrier already. */
  begun?: BegunTls;
}): Promise<BrowserSession> {
  const { tls, carrier, hooks, workspaceId, bridge, device, view } = options;
  const opened = deferred<BrowserSession>();
  const begunFor = options.begun?.pins;
  if (!validBytes(bridge.spki) || bridge.spki.length === 0 || (bridge.certSha256 !== undefined && !validBytes(bridge.certSha256, 32))
    || (begunFor && !(samePin(begunFor.spki, bridge.spki) && samePin(begunFor.certSha256, bridge.certSha256)))) {
    options.begun?.end();
    carrier.close();
    return Promise.reject(new Error('Invalid bridge pins'));
  }
  const channel = new TlsChannel(tls, bridge.certSha256 ? { spki: bridge.spki, certSha256: bridge.certSha256 } : { spki: bridge.spki }, carrier, options.begun);
  const context = exporterContext(workspaceId, bridge.memberId);

  type Phase = 'tls' | 'hello' | 'open';
  let phase: Phase = 'tls';
  let bridgeView: View & { leaseUntil: number } = { ...view, leaseUntil: 0 };
  let unlockState: UnlockState = { unlocked: false };
  let nonce: string | null = null;
  let unlockPending: ReturnType<typeof deferred<UnlockState>> | null = null;
  let unlockReply: { requestedReceiptFor?: string; compatible?: boolean } | null = null;
  let roster: { assembler: RosterAssembler; done: ReturnType<typeof deferred<unknown>> } | null = null;
  const rpcs = new Map<number, { done: ReturnType<typeof deferred<{ status: number; body?: unknown }>>; abandoned: boolean }>();
  let nextRpc = 1;
  type SocketEntry = {
    state: 'opening' | 'open'; opened: ReturnType<typeof deferred<SessionSocket>>;
    unread: string[]; messageListeners: ((data: string) => void)[]; closeListeners: (() => void)[];
  };
  const sockets = new Map<string, SocketEntry>();
  const offers = new Map<string, ReturnType<typeof deferred<string>>>();
  const pings = new Map<string, ReturnType<typeof deferred<void>>>();
  let nextOffer = 1, nextPing = 1;
  let awaitingHeartbeat = false;
  // The answer to a heartbeat can wait behind a long answer on a slow line, so every part of that one counts too.
  channel.onHeard = () => { awaitingHeartbeat = false; };
  const lockedListeners: (() => void)[] = [];
  const closeListeners: ((error?: Error) => void)[] = [];
  let keepalive: ReturnType<typeof setInterval> | undefined;

  const timer = setTimeout(() => channel.close(new Error('Session setup timed out')), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const violation = () => channel.close(new Error('Protocol violation'));
  /** The one answer that comes in parts just now. */
  let partial: { id: number; next: number; text: string } | null = null;
  /** After every unlocking: a lock can have cut the question before. An older computer refuses the call; then every answer comes whole, as over the relay. */
  const askForParts = () => {
    if (carrier.kind === 'direct' && unlockState.unlocked) void session.rpc('envelope', ANSWER_PARTS_REQUEST).catch(() => undefined);
  };

  function endSocket(id: string, entry: SocketEntry) {
    sockets.delete(id);
    if (entry.state === 'opening') entry.opened.reject(new Error('Socket refused'));
    for (const listener of entry.closeListeners.splice(0)) { try { listener(); } catch { /* ignore */ } }
  }

  channel.onClose(error => {
    clearTimeout(timer);
    clearInterval(keepalive);
    const failure = error ?? new SessionClosed('Session closed');
    opened.reject(failure);
    unlockPending?.reject(failure);
    roster?.done.reject(failure);
    for (const { done } of rpcs.values()) done.reject(failure);
    rpcs.clear();
    for (const [id, entry] of [...sockets]) endSocket(id, entry);
    for (const offer of offers.values()) offer.reject(failure);
    offers.clear();
    for (const ping of pings.values()) ping.reject(failure);
    pings.clear();
    if (phase === 'open') for (const listener of closeListeners.splice(0)) { try { listener(error); } catch { /* ignore */ } }
  });

  channel.onOpen = () => {
    phase = 'hello';
    void (async () => {
      let binding: Uint8Array | null = null;
      try {
        binding = channel.exporter(DEVICE_AUTH_LABEL, context);
        const challenge = deviceAuthChallenge(hooks, { workspaceId, bridge: bridge.memberId, member: device.memberId, binding });
        binding.fill(0);
        const proof = await device.sign(challenge);
        if (!validBytes(proof, ML_DSA_87_SIGNATURE_BYTES)) throw new Error('Invalid device signature');
        await channel.send({ t: 'hello', v: SESSION_VERSION, mode: 'session', workspace: workspaceId, member: device.memberId,
          proof: toBase64Url(proof), view: { generation: view.generation, revision: view.revision, head: view.head } });
      } catch (error) {
        binding?.fill(0);
        channel.close(asError(error, 'Device proof failed'));
      }
    })();
  };

  channel.onMessage = raw => {
    if (phase === 'tls') return violation();
    if (phase === 'hello') {
      const opening = parseServerOpening(raw, 'session');
      if (opening.t === 'refused') return channel.close(new Error('Session refused: ' + opening.reason));
      if (opening.mode !== 'session') return violation();
      clearTimeout(timer);
      phase = 'open';
      bridgeView = opening.view;
      if ('until' in opening.unlock) unlockState = { unlocked: true, until: opening.unlock.until };
      else nonce = opening.unlock.nonce;
      keepalive = setInterval(() => {
        // Publishing to the relay can succeed after the receiving bridge restarts.
        if (awaitingHeartbeat) return channel.close(new Error('Bridge heartbeat timed out'));
        awaitingHeartbeat = true;
        void channel.send({ t: 'ping', id: 'k' + nextPing++ }).catch(() => undefined);
      }, options.keepaliveMs ?? KEEPALIVE_MS);
      opened.resolve(session);
      askForParts();
      return;
    }
    let message = parseServerSession(raw);
    if (message.t === 'rpc-part') {
      if (!rpcs.has(message.id) || (partial ? partial.id !== message.id || partial.next !== message.seq : message.seq !== 0)) return violation();
      partial ??= { id: message.id, next: 0, text: '' };
      partial.next++;
      partial.text += message.data;
      if (partial.text.length > MAX_MESSAGE_BYTES) return violation();
      if (!message.last) return;
      const whole = parseServerSession(JSON.parse(partial.text));
      if (whole.t !== 'rpc' || whole.id !== partial.id) return violation();
      partial = null;
      message = whole;
    }
    switch (message.t) {
      case 'roster': {
        if (!roster) return violation();
        const result = roster.assembler.push(message);
        if (result) { const done = roster.done; roster = null; done.resolve(result.value); }
        return;
      }
      case 'unlocked': {
        if (!unlockPending || !unlockReply) return violation();
        const matches = (body: WorkspaceUnlockReceipt['body']) => body.credentialId === unlockReply?.requestedReceiptFor &&
          body.workspace === workspaceId && body.issuer === bridge.memberId && body.member === device.memberId &&
          body.account === device.accountId && body.generation === bridgeView.generation && body.nonce === nonce;
        const { receipt, legacyReceipt } = message;
        if (receipt && (!matches(receipt.body) || receipt.body.expiresAt !== message.until)) return violation();
        if (legacyReceipt && (!unlockReply.compatible || !matches(legacyReceipt.body) ||
            !receiptUsesLegacyLifetime(legacyReceipt) || legacyReceipt.body.expiresAt > message.until)) return violation();
        unlockReply = null;
        nonce = null;
        unlockState = { unlocked: true, until: message.until, ...(receipt && { receipt }), ...(legacyReceipt && { legacyReceipt }) };
        unlockPending.resolve(unlockState);
        unlockPending = null;
        askForParts();
        return;
      }
      case 'unlock-refused':
        if (!unlockPending || !unlockReply) return violation();
        unlockReply = null;
        nonce = message.nonce;
        unlockPending.reject(new UnlockRefused('Unlock refused'));
        unlockPending = null;
        return;
      case 'locked': {
        nonce = message.nonce;
        const wasUnlocked = unlockState.unlocked;
        unlockState = { unlocked: false };
        if (wasUnlocked) for (const listener of lockedListeners) { try { listener(); } catch { /* ignore */ } }
        return;
      }
      case 'rpc': {
        const call = rpcs.get(message.id);
        if (!call) return violation();
        rpcs.delete(message.id);
        if (!call.abandoned) call.done.resolve(message.body === undefined ? { status: message.status } : { status: message.status, body: message.body });
        return;
      }
      case 'ws-opened': {
        const entry = sockets.get(message.id);
        if (!entry || entry.state !== 'opening') return violation();
        entry.state = 'open';
        entry.opened.resolve(socketHandle(message.id, entry));
        return;
      }
      case 'ws-closed': case 'ws-close': {
        const entry = sockets.get(message.id);
        if (entry) endSocket(message.id, entry);
        return;
      }
      case 'ws': {
        const entry = sockets.get(message.id);
        if (!entry || entry.state !== 'open') return;
        if (entry.messageListeners.length === 0) {
          if (entry.unread.length >= MAX_UNREAD_SOCKET_MESSAGES) { void channel.send({ t: 'ws-close', id: message.id }).catch(() => undefined); endSocket(message.id, entry); }
          else entry.unread.push(message.data);
          return;
        }
        for (const listener of entry.messageListeners) { try { listener(message.data); } catch { /* ignore */ } }
        return;
      }
      case 'rtc-answer': case 'rtc-refused': {
        const offer = offers.get(message.id);
        if (!offer) return violation();
        offers.delete(message.id);
        if (message.t === 'rtc-answer') offer.resolve(message.sdp); else offer.reject(new Error('Direct connection refused'));
        return;
      }
      case 'ping': void channel.send({ t: 'pong', id: message.id }).catch(() => undefined); return;
      case 'pong': pings.get(message.id)?.resolve(); pings.delete(message.id); return;
      case 'error': {
        const locked = new Error('Session locked');
        if (typeof message.id === 'number') {
          const call = rpcs.get(message.id);
          if (!call) return violation();
          if (partial?.id === message.id) partial = null;
          rpcs.delete(message.id);
          call.done.reject(locked);
        } else if (typeof message.id === 'string') {
          const entry = sockets.get(message.id);
          if (entry?.state === 'opening') endSocket(message.id, entry);
          const offer = offers.get(message.id);
          if (offer) { offers.delete(message.id); offer.reject(locked); }
        }
        return;
      }
    }
  };

  function socketHandle(id: string, entry: SocketEntry): SessionSocket {
    return {
      id,
      send(data) {
        if (sockets.get(id) !== entry) return Promise.reject(new Error('Socket closed'));
        if (typeof data !== 'string' || data.length > MAX_WS_DATA_CHARS) return Promise.reject(new Error('Invalid socket data'));
        return channel.send({ t: 'ws', id, data });
      },
      onMessage(listener) {
        entry.messageListeners.push(listener);
        for (const data of entry.unread.splice(0)) { try { listener(data); } catch { /* ignore */ } }
      },
      onClose(listener) {
        if (sockets.get(id) === entry) entry.closeListeners.push(listener);
        else queueMicrotask(listener);
      },
      close() {
        if (sockets.get(id) !== entry) return;
        void channel.send({ t: 'ws-close', id }).catch(() => undefined);
        endSocket(id, entry);
      },
    };
  }

  const session: BrowserSession = {
    get view() { return bridgeView; },
    get unlockState() { return unlockState; },
    get heardAt() { return channel.heardAt; },
    async unlock(assert) {
      if (channel.closed) throw new SessionClosed('Session closed');
      if (unlockState.unlocked) return unlockState;
      if (unlockPending || !nonce) throw new Error('Unlock already in progress');
      const pending = deferred<UnlockState>();
      unlockPending = pending;
      try {
        const workspaceReceipt = supportsWorkspaceUnlock(nonce, bridgeView.generation);
        // Request 30 days only when the bridge can also issue a receipt older bridges accept.
        const compatible = supportsCompatibleWorkspaceUnlock(nonce, bridgeView.generation);
        const binding = channel.exporter(ACCOUNT_UNLOCK_LABEL, context);
        const challenge = accountUnlockChallenge(hooks, {
          workspaceId, bridge: bridge.memberId, member: device.memberId, account: device.accountId, binding, nonce,
        });
        binding.fill(0);
        const { credentialId, assertion } = await assert(challenge);
        const message = { t: 'unlock', credentialId, ...(workspaceReceipt && { workspaceReceipt: true }),
          ...(compatible && { extendedUnlock: true, compatibleUnlock: true }), assertion: {
          authenticatorData: assertion?.authenticatorData, clientDataJSON: assertion?.clientDataJSON, signature: assertion?.signature,
        } };
        parseClientSession(message);
        if (unlockPending !== pending) throw new SessionClosed('Session closed');
        unlockReply = workspaceReceipt ? { requestedReceiptFor: credentialId, compatible } : {};
        await channel.send(message);
      } catch (error) {
        if (unlockPending === pending) unlockPending = null;
        pending.reject(asError(error, 'Unlock failed'));
      }
      return pending.promise;
    },
    async resumeUnlock(receipt, legacyReceipt) {
      if (channel.closed) throw new SessionClosed('Session closed');
      if (unlockState.unlocked) return true;
      if (unlockPending) throw new Error('Unlock already in progress');
      if (!nonce || !supportsWorkspaceUnlock(nonce, bridgeView.generation) || !isWorkspaceUnlockReceipt(receipt)) return false;
      if (!supportsExtendedWorkspaceUnlock(nonce, bridgeView.generation) && !receiptUsesLegacyLifetime(receipt)) {
        if (!legacyReceipt) return false;
        receipt = legacyReceipt;
      }
      if (!isWorkspaceUnlockReceipt(receipt) || receipt.body.workspace !== workspaceId || receipt.body.member !== device.memberId ||
          receipt.body.account !== device.accountId || receipt.body.generation !== bridgeView.generation) return false;
      const pending = deferred<UnlockState>();
      unlockPending = pending;
      unlockReply = {};
      void channel.send({ t: 'resume-unlock', receipt }).catch(error => {
        if (unlockPending === pending) unlockPending = null;
        pending.reject(error);
      });
      try { return (await pending.promise).unlocked; }
      catch (error) { if (error instanceof UnlockRefused) return false; throw error; }
    },
    fetchRoster() {
      if (channel.closed) return Promise.reject(new SessionClosed('Session closed'));
      if (roster) return Promise.reject(new Error('Roster request already in progress'));
      const done = deferred<unknown>();
      roster = { assembler: new RosterAssembler(), done };
      channel.send({ t: 'roster' }).catch(() => undefined);
      return done.promise;
    },
    rpc(path, packet, signal) {
      if (channel.closed) return Promise.reject(new SessionClosed('Session closed'));
      if (!isRpcPath(path)) return Promise.reject(new Error('Invalid path'));
      if (signal?.aborted) return Promise.reject(new Error('Aborted'));
      if (rpcs.size >= MAX_RPC_IN_FLIGHT) return Promise.reject(new Error('Too many calls in flight'));
      let id = nextRpc;
      while (rpcs.has(id)) id = id >= MAX_ID ? 1 : id + 1;
      nextRpc = id >= MAX_ID ? 1 : id + 1;
      const done = deferred<{ status: number; body?: unknown }>();
      const call = { done, abandoned: false };
      rpcs.set(id, call);
      // An aborted call keeps its id reserved until the bridge answers, so the id is never reused while in flight.
      signal?.addEventListener('abort', () => { call.abandoned = true; done.reject(new Error('Aborted')); }, { once: true });
      channel.send({ t: 'rpc', id, path, packet }).catch(() => undefined);
      return done.promise;
    },
    openSocket(id, asked) {
      if (channel.closed) return Promise.reject(new SessionClosed('Session closed'));
      if (typeof id !== 'string' || !SOCKET_ID.test(id) || sockets.has(id)) return Promise.reject(new Error('Invalid socket id'));
      if (sockets.size >= MAX_SOCKETS) return Promise.reject(new Error('Too many sockets'));
      const entry: SocketEntry = { state: 'opening', opened: deferred<SessionSocket>(), unread: [], messageListeners: [], closeListeners: [] };
      sockets.set(id, entry);
      channel.send({ t: 'ws-open', id }).catch(() => undefined);
      asked?.(socketHandle(id, entry));
      return entry.opened.promise;
    },
    offerDirect(sdp, hostOnly) {
      if (channel.closed) return Promise.reject(new SessionClosed('Session closed'));
      if (carrier.kind !== 'relay') return Promise.reject(new Error('Direct offers need a relay-carried session'));
      if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > MAX_SDP_BYTES || offers.size > 0) return Promise.reject(new Error('Invalid offer'));
      const id = 'o' + nextOffer++;
      const done = deferred<string>();
      offers.set(id, done);
      channel.send({ t: 'rtc-offer', id, sdp, ...(hostOnly ? { hostOnly: true } : {}) }).catch(() => undefined);
      return done.promise;
    },
    ping() {
      if (channel.closed) return Promise.reject(new SessionClosed('Session closed'));
      const id = 'p' + nextPing++, answered = deferred<void>();
      pings.set(id, answered);
      channel.send({ t: 'ping', id }).catch(() => undefined);
      return answered.promise;
    },
    onLocked(listener) { lockedListeners.push(listener); },
    onClose(listener) {
      if (channel.closed) queueMicrotask(() => listener());
      else closeListeners.push(listener);
    },
    close() { channel.close(); },
  };

  channel.start();
  return opened.promise;
}

export function connectPairingSession(options: {
  tls: TlsEngine; carrier: ByteCarrier; workspaceId: string; writer: { memberId: string; spkiSha256: Uint8Array };
  inviteId: string; timeoutMs?: number;
}): Promise<PairingSession> {
  const { tls, carrier, workspaceId, inviteId } = options;
  if (!validBytes(options.writer.spkiSha256, 32)) {
    carrier.close();
    return Promise.reject(new Error('Invalid writer pin'));
  }
  const channel = new TlsChannel(tls, { spkiSha256: options.writer.spkiSha256 }, carrier);
  const opened = deferred<PairingSession>();
  let phase: 'tls' | 'hello' | 'open' = 'tls';
  const requests = new Map<number, { op: PairOp; done: ReturnType<typeof deferred<{ result: unknown; roster?: unknown }>> }>();
  let roster: { result: unknown; assembler: RosterAssembler; done: ReturnType<typeof deferred<{ result: unknown; roster?: unknown }>> } | null = null;
  let nextId = 1;
  const timer = setTimeout(() => channel.close(new Error('Session setup timed out')), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const violation = () => channel.close(new Error('Protocol violation'));

  channel.onClose(error => {
    clearTimeout(timer);
    const failure = error ?? new SessionClosed('Session closed');
    opened.reject(failure);
    for (const { done } of requests.values()) done.reject(failure);
    requests.clear();
    roster?.done.reject(failure);
    roster = null;
  });
  channel.onOpen = () => {
    phase = 'hello';
    channel.send({ t: 'hello', v: SESSION_VERSION, mode: 'pair', workspace: workspaceId, invite: inviteId }).catch(() => undefined);
  };
  channel.onMessage = raw => {
    if (phase === 'tls') return violation();
    if (phase === 'hello') {
      const opening = parseServerOpening(raw, 'pair');
      if (opening.t === 'refused') return channel.close(new Error('Session refused: ' + opening.reason));
      clearTimeout(timer);
      phase = 'open';
      opened.resolve(session);
      return;
    }
    const message = parseServerPair(raw);
    if (message.t === 'roster') {
      if (!roster) return violation();
      const assembled = roster.assembler.push(message);
      if (assembled) { const { done, result } = roster; roster = null; done.resolve({ result, roster: assembled.value }); }
      return;
    }
    // The bridge answers pairing requests one at a time and sends the roster right after an approved receipt.
    if (roster) return violation();
    const request = requests.get(message.id);
    if (!request) return violation();
    requests.delete(message.id);
    if (!message.ok) return request.done.reject(new Error('Pairing request refused'));
    if (pairReceiptApproved(request.op, message.result)) roster = { result: message.result, assembler: new RosterAssembler(), done: request.done };
    else request.done.resolve({ result: message.result });
  };

  const session: PairingSession = {
    request(op, body) {
      if (channel.closed) return Promise.reject(new SessionClosed('Session closed'));
      if (op !== 'begin' && op !== 'proof' && op !== 'receipt') return Promise.reject(new Error('Invalid pairing operation'));
      if (requests.size >= MAX_PAIR_IN_FLIGHT) return Promise.reject(new Error('Too many pairing requests'));
      const id = nextId++;
      if (id > MAX_ID) return Promise.reject(new Error('Pairing session exhausted'));
      const done = deferred<{ result: unknown; roster?: unknown }>();
      requests.set(id, { op, done });
      channel.send({ t: 'pair', id, op, body }).catch(() => undefined);
      return done.promise;
    },
    close() { channel.close(); },
  };
  channel.start();
  return opened.promise;
}
