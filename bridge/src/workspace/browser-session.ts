/**
 * Bridge side of the authenticated browser session (see pq/session-protocol.ts). TLS 1.3 with one fixed profile runs
 * over an untrusted byte carrier; the device proves itself by signing a TLS exporter value, then unlocks with a
 * WebAuthn assertion bound to the same session. No application message is processed before both succeed.
 */
import { constants, createHash, randomBytes, X509Certificate } from 'node:crypto';
import { Duplex } from 'node:stream';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';
import { isPeerPqCertificate } from '../peer-pq-identity.js';
import { verifyPasskeyAssertion } from '../security/ledger/webauthn.js';
import { verifyPq } from './authority.js';
import { LEGACY_BROWSER_UNLOCK_MS, WORKSPACE_BROWSER_UNLOCK_MS } from './browser-unlock-lifetime.js';
import { issueUnlockReceipt, nonceDeadline, unlockNonce, validUnlockReceipt } from './browser-unlock-receipt.js';
import type { ByteCarrier } from './pq/carrier.js';
import type { WorkspaceBundle, WorkspaceMember, WorkspaceSnapshot } from './pq/ledger-core.js';
import {
  ACCOUNT_UNLOCK_LABEL, answerParts, DEVICE_AUTH_LABEL, encodeText, isAnswerPartsRequest, EXPORTER_LENGTH, FrameDecoder, MAX_OFFERS_IN_FLIGHT, MAX_PAIR_IN_FLIGHT,
  MAX_RPC_IN_FLIGHT, MAX_SOCKETS, MAX_UNLOCK_REFUSALS, MAX_WS_DATA_CHARS, SESSION_VERSION, TLS_PROFILE,
  accountUnlockChallenge, deviceAuthChallenge, encodeMessage, exporterContext, pairReceiptApproved, parseClientPair,
  parseClientSession, parseHello, parseServerSession, rosterChunks, type ClientApp, type ClientPair, type ClientSession, type HelloPair, type HelloSession, type RpcPath,
} from './pq/session-protocol.js';
import { LargeAnswers } from './large-answers.js';
import { MAX_HELD_BYTES, ownStops, PROOF_MS, StopGate } from '../own-stop.js';
import { isPlaceAnswer, SessionPlaces, SignOfLife, type PlaceHolder, type PlaceSeeker } from './session-places.js';

export interface BrowserSessionAuthority {
  readonly workspaceId: string;
  readonly bridgeMemberId: string;
  readonly identity: { cert: string; key: string };
  snapshot(): WorkspaceSnapshot;
  exportBundle(): WorkspaceBundle;
  isWriter(): boolean;
  onMembershipChanged(listener: () => void): () => void;
  pairing?: {
    inviteActive(inviteId: string): boolean;
    request(op: 'begin' | 'proof' | 'receipt', body: unknown, inviteId: string): Promise<unknown>;
  };
}
export interface SessionContext { memberId: string; accountId: string; carrier: 'relay' | 'direct'; sessionId: string }
export interface BrowserSessionApplication {
  rpc(session: SessionContext, path: RpcPath, packet: unknown, signal: AbortSignal): Promise<{ status: number; body?: unknown }>;
  openSocket(session: SessionContext, id: string, peer: { send(data: string): void; close(): void }): { receive(data: string): void; close(): void } | null;
  acceptOffer?(session: SessionContext, id: string, sdp: string, hostOnly?: boolean): Promise<{ sdp: string } | null>;
}
export interface Limits {
  handshakeMs: number;
  /**
   * Over the relay, once the page has sent something: on a slow line this computer's certificate alone can take longer than `handshakeMs`,
   * and nothing arrives meanwhile. The page gives up 20 s after it began.
   */
  slowHandshakeMs: number;
  slowOpeningMs: number;
  helloMs: number;
  idleMs: number;
  /** Of each way: a page holds a direct session and one over the relay as its reserve. Counted together they would fill the places of two pages. */
  sessionsPerMemberEachWay: number;
  pairingSessionsPerInvite: number;
  sessionsTotal: number;
  /**
   * Connections over this computer's fixed port that have not proved their device yet: places of their own, so that they never take one
   * of the others, and one time limit for everything up to the proof.
   */
  localUnproven: number;
  localUnprovenPerAddress: number;
  localProofMs: number;
  /** Proven sessions over the fixed port. They count among the direct ones of `sessionsPerMemberEachWay` and in `sessionsTotal` as well. */
  localTotal: number;
  outboundQueueBytes: number;
  inboundBufferBytes: number;
  rpcInFlight: number;
  sockets: number;
  /** After a stop of this computer: what a page may have waiting, and for how long, until it has answered. */
  heldBytes: number;
  proofMs: number;
}
const DEFAULT_LIMITS: Limits = {
  handshakeMs: 10_000, slowHandshakeMs: 18_000, slowOpeningMs: 20_000, helloMs: 5_000, idleMs: 90_000, sessionsPerMemberEachWay: 4, pairingSessionsPerInvite: 2, sessionsTotal: 64,
  localUnproven: 8, localUnprovenPerAddress: 3, localProofMs: 5_000, localTotal: 16,
  outboundQueueBytes: 8 * 1024 * 1024, inboundBufferBytes: 1024 * 1024, rpcInFlight: MAX_RPC_IN_FLIGHT, sockets: MAX_SOCKETS,
  heldBytes: MAX_HELD_BYTES, proofMs: PROOF_MS,
};
const DEVICES_KEPT_MS = 1_000;
interface Expected { memberId?: string; mode?: 'session' | 'pair'; inviteId?: string; /** The address of a connection over the fixed port. */ local?: string }
const ROSTER_LOW_WATER = 1024 * 1024;
const REFUSAL_LINGER_MS = 1_000;
/** A new session waits for a place this long since it began: the page gives up after 20 s. */
const PLACE_WAIT_MS = 18_000;
const MAX_TIMER_MS = 0x7fffffff;

const hooks = { sha256: (bytes: Uint8Array) => new Uint8Array(createHash('sha256').update(bytes).digest()) };

interface UnlockScope {
  accountId: string; credentialId: string; generation: number; issuer: string; issuerKey: string; credentialKey: string;
  deviceKey: string; rpId: string; origin: string;
}
interface UnlockWindow extends UnlockScope { deadline: number; until: number; timer: ReturnType<typeof setTimeout> | undefined }

function activeDevice(snapshot: WorkspaceSnapshot, memberId: string): { member: WorkspaceMember; accountId: string } | null {
  if (snapshot.revoked.includes(memberId)) return null;
  const member = snapshot.members.find(candidate => candidate.id === memberId);
  if (!member || member.role !== 'pq-browser' || !member.account) return null;
  if (!snapshot.accounts.some(account => account.id === member.account)) return null;
  return { member, accountId: member.account };
}
function activeCredential(snapshot: WorkspaceSnapshot, accountId: string, credentialId: string): string | null {
  const account = snapshot.accounts.find(candidate => candidate.id === accountId);
  if (!account || account.revokedCredentials.includes(credentialId)) return null;
  return account.credentials.find(credential => credential.credentialId === credentialId)?.publicKey ?? null;
}

function unlockScope(snapshot: WorkspaceSnapshot, memberId: string, accountId: string, credentialId: string, issuer: string): UnlockScope | null {
  const device = activeDevice(snapshot, memberId);
  const credentialKey = activeCredential(snapshot, accountId, credentialId);
  const bridge = snapshot.members.find(m => m.role === 'bridge' && m.id === issuer);
  if (device?.accountId !== accountId || !credentialKey || !bridge || snapshot.revoked.includes(issuer) || !snapshot.browserDevices) return null;
  return { generation: snapshot.generation, issuer, issuerKey: bridge.publicKey, accountId, credentialId, credentialKey,
    deviceKey: device.member.publicKey, rpId: snapshot.browserDevices.rpId, origin: snapshot.browserDevices.origin };
}

function scopeCurrent(snapshot: WorkspaceSnapshot, memberId: string, scope: UnlockScope): boolean {
  const active = unlockScope(snapshot, memberId, scope.accountId, scope.credentialId, scope.issuer);
  return !!active && active.generation === scope.generation && active.issuerKey === scope.issuerKey && active.deviceKey === scope.deviceKey &&
    active.credentialKey === scope.credentialKey && active.rpId === scope.rpId && active.origin === scope.origin;
}

export class BrowserSessionServer {
  readonly #authority: BrowserSessionAuthority;
  readonly #application: BrowserSessionApplication;
  readonly #now: () => number;
  readonly #monotonic: () => number;
  readonly #limits: Limits;
  /** Two, so that neither way takes a place of the other, asks its sessions or lets one of them go. */
  readonly #places: { relay: SessionPlaces; direct: SessionPlaces };
  readonly #unlockLifetimeMs: number;
  readonly #stops: () => number;
  readonly #context: SecureContext;
  readonly #sessions = new Set<ServerSession>();
  readonly #windows = new Map<string, UnlockWindow>();
  readonly #unsubscribe: () => void;
  #devices: { at: number; ids: readonly string[] } | undefined;
  #closed = false;

  constructor(authority: BrowserSessionAuthority, application: BrowserSessionApplication, options: {
    now?(): number; monotonic?(): number; limits?: Partial<Limits>; unlockLifetimeMs?: number; stops?(): number;
    schedule?(run: () => void, ms: number): () => void;
  } = {}) {
    this.#authority = authority;
    this.#application = application;
    this.#stops = options.stops ?? ownStops;
    this.#monotonic = options.monotonic ?? (() => performance.now());
    const wallTime = options.now ?? Date.now;
    let lastWall = wallTime(), lastMono = this.#monotonic();
    // Keep elapsed time when the wall clock moves backwards, including across receipt presentations.
    this.#now = () => {
      const mono = this.#monotonic();
      lastWall = Math.max(wallTime(), lastWall + (mono - lastMono));
      lastMono = mono;
      return Math.floor(lastWall);
    };
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
    const placesOf = (way: SessionContext['carrier']) => new SessionPlaces({
      limit: this.#limits.sessionsPerMemberEachWay, now: this.#monotonic, stops: () => this.#stops(),
      of: memberId => [...this.#sessions].filter(session => !session.closed && session.way === way && session.memberId === memberId),
      schedule: options.schedule ?? ((run, ms) => { const timer = setTimeout(run, ms); timer.unref?.(); return () => clearTimeout(timer); }),
    });
    this.#places = { relay: placesOf('relay'), direct: placesOf('direct') };
    this.#unlockLifetimeMs = options.unlockLifetimeMs ?? WORKSPACE_BROWSER_UNLOCK_MS;
    if (!(this.#unlockLifetimeMs > 0)) throw new Error('Invalid unlock lifetime');
    if (!isPeerPqCertificate(new X509Certificate(authority.identity.cert))) throw new Error('Browser sessions require an ML-DSA-87 bridge identity');
    this.#context = createSecureContext({
      minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ciphers: TLS_PROFILE.cipher, ecdhCurve: TLS_PROFILE.group, sigalgs: 'mldsa87',
      secureOptions: constants.SSL_OP_NO_TICKET, cert: authority.identity.cert, key: authority.identity.key,
    });
    this.#unsubscribe = authority.onMembershipChanged(() => this.#membershipChanged());
  }

  accept(carrier: ByteCarrier, expect: { memberId?: string; mode?: 'session' | 'pair'; inviteId?: string } = {}): void {
    if (this.#closed || !this.#roomInTotal()) return this.#turnAway(carrier);
    this.#start(carrier, expect);
  }

  /**
   * Ends the oldest opening that has had its usual time, so that another connection gets its place. `of`: only one from the same device or
   * invitation. Without anybody who needs the place it may go on.
   */
  giveWay(of?: { memberId?: string; inviteId?: string }): boolean {
    let oldest: ServerSession | undefined;
    for (const session of this.#sessions) if (session.overtime && (!of || session.isFrom(of)) && (!oldest || session.startedAt < oldest.startedAt)) oldest = session;
    oldest?.close();
    return !!oldest;
  }

  #roomInTotal(): boolean {
    return this.#count(session => !session.localUnproven) < this.#limits.sessionsTotal || this.giveWay();
  }

  /** A connection over the fixed port, from the device that knocked. It can only become a session of that device. */
  acceptLocal(carrier: ByteCarrier, from: { memberId: string; address: string }): void {
    const unproven = [...this.#sessions].filter(session => session.localUnproven);
    if (this.#closed || !from.memberId || unproven.length >= this.#limits.localUnproven
      || unproven.filter(session => session.local === from.address).length >= this.#limits.localUnprovenPerAddress) return this.#turnAway(carrier);
    this.#start(carrier, { mode: 'session', memberId: from.memberId, local: from.address });
  }

  /** The devices that may have a session here now. Kept for a moment, since every knock at the fixed port asks for them. */
  devices(): readonly string[] {
    const at = this.#monotonic();
    if (this.#devices && at - this.#devices.at < DEVICES_KEPT_MS) return this.#devices.ids;
    const snapshot = this.#closed ? null : this.servingSnapshot();
    const ids = snapshot?.browserDevices && snapshot.leaseUntil > this.now()
      ? snapshot.members.filter(member => activeDevice(snapshot, member.id)).map(member => member.id) : [];
    this.#devices = { at, ids };
    return ids;
  }

  #start(carrier: ByteCarrier, expect: Expected) {
    const session = new ServerSession(this, carrier, expect);
    this.#sessions.add(session);
    session.start();
  }

  #turnAway(carrier: ByteCarrier) { try { carrier.close(); } catch { /* Already closed. */ } }

  #count(which: (session: ServerSession) => boolean): number {
    let count = 0;
    for (const session of this.#sessions) if (which(session)) count++;
    return count;
  }

  /** Whether one over the fixed port that has just proved its device may leave the places for unproven ones. */
  roomForLocal(): boolean {
    return this.#count(session => session.local !== undefined && !session.localUnproven) < this.#limits.localTotal && this.#roomInTotal();
  }

  unlockedUntil(memberId: string): number | null {
    return this.#liveWindow(memberId)?.until ?? null;
  }

  sessions(memberId?: string): number {
    let count = 0;
    for (const session of this.#sessions) if (!session.closed && (memberId === undefined || session.memberId === memberId)) count++;
    return count;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#places.relay.close();
    this.#places.direct.close();
    this.#unsubscribe();
    for (const session of [...this.#sessions]) session.close(true);
    for (const window of this.#windows.values()) clearTimeout(window.timer);
    this.#windows.clear();
  }

  // ---- Internal API used by ServerSession ----

  get authority() { return this.#authority; }
  get application() { return this.#application; }
  get limits() { return this.#limits; }
  get context() { return this.#context; }
  get stops() { return this.#stops; }
  now() { return this.#now(); }
  monotonic() { return this.#monotonic(); }

  places(way: SessionContext['carrier']): SessionPlaces { return this.#places[way]; }

  removed(session: ServerSession) {
    this.#sessions.delete(session);
    if (session.memberId) this.places(session.way).changed(session.memberId);
  }

  /** A direct connection of this device that no page answers on any more makes room; without one they are asked. */
  freeDirect(memberId: string): boolean { return !this.#closed && this.places('direct').freeDirect(memberId); }

  countInvite(inviteId: string, except: ServerSession): number {
    let count = 0;
    for (const session of this.#sessions) if (session !== except && !session.closed && session.inviteId === inviteId) count++;
    return count;
  }

  /** Current snapshot, or null when the roster cannot be read or this bridge cannot serve it. */
  servingSnapshot(): WorkspaceSnapshot | null {
    try {
      const snapshot = this.#authority.snapshot();
      if (snapshot.workspaceId !== this.#authority.workspaceId) return null;
      if (snapshot.revoked.includes(this.#authority.bridgeMemberId)) return null;
      if (!snapshot.members.some(member => member.id === this.#authority.bridgeMemberId && member.role === 'bridge')) return null;
      return snapshot;
    } catch { return null; }
  }

  /** Re-check one member against the roster: close its sessions or end its unlock window as needed. Returns true if still active. */
  enforce(memberId: string): boolean {
    const snapshot = this.servingSnapshot();
    const device = snapshot && snapshot.leaseUntil > this.#now() ? activeDevice(snapshot, memberId) : null;
    if (!snapshot || !device) {
      this.#endWindow(memberId, false);
      for (const session of [...this.#sessions]) if (session.memberId === memberId || session.seeks === memberId) session.close();
      return false;
    }
    for (const session of this.#sessions) {
      if ((session.memberId === memberId || session.seeks === memberId) && !session.deviceCurrent(snapshot.generation, device)) session.close();
    }
    const window = this.#windows.get(memberId);
    if (window && !scopeCurrent(snapshot, memberId, window)) {
      this.#endWindow(memberId, true);
    } else {
      this.#liveWindow(memberId);
    }
    return true;
  }

  /** The member's unlock window if it is still open; an elapsed window is ended (and its sessions locked) here. */
  #liveWindow(memberId: string): UnlockWindow | null {
    const window = this.#windows.get(memberId);
    if (!window) return null;
    if (this.#monotonic() >= window.deadline || this.#now() >= window.until) {
      this.#endWindow(memberId, true);
      return null;
    }
    return window;
  }

  windowOpen(memberId: string): UnlockWindow | null { return this.#liveWindow(memberId); }

  openWindow(memberId: string, scope: UnlockScope, expiresAt: number): number {
    const now = this.#now();
    const until = Math.min(now + this.#unlockLifetimeMs, expiresAt);
    const previous = this.#windows.get(memberId);
    clearTimeout(previous?.timer);
    const window: UnlockWindow = { deadline: this.#monotonic() + (until - now), until, ...scope, timer: undefined };
    this.#windows.set(memberId, window);
    this.#schedule(memberId, window);
    return until;
  }

  #schedule(memberId: string, window: UnlockWindow) {
    const remaining = Math.max(1, Math.min(MAX_TIMER_MS, Math.ceil(window.deadline - this.#monotonic())));
    window.timer = setTimeout(() => {
      if (this.#windows.get(memberId) !== window) return;
      if (this.#liveWindow(memberId)) this.#schedule(memberId, window);
    }, remaining);
    window.timer.unref?.();
  }

  #endWindow(memberId: string, notify: boolean) {
    const window = this.#windows.get(memberId);
    if (!window) return;
    clearTimeout(window.timer);
    this.#windows.delete(memberId);
    for (const session of this.#sessions) if (session.memberId === memberId) session.windowEnded(notify);
  }

  #membershipChanged() {
    this.#devices = undefined;
    if (this.#closed) return;
    const snapshot = this.servingSnapshot();
    const writer = (() => { try { return this.#authority.isWriter(); } catch { return false; } })();
    const members = new Set<string>();
    for (const session of [...this.#sessions]) {
      if (session.mode === 'pair' && (!snapshot || !writer)) session.close();
      const member = session.memberId ?? session.seeks;
      if (member) members.add(member);
    }
    for (const memberId of this.#windows.keys()) members.add(memberId);
    for (const memberId of members) this.enforce(memberId);
  }
}

type Phase = 'handshake' | 'hello' | 'waiting' | 'open' | 'closing' | 'closed';

class ServerSession implements PlaceHolder {
  readonly #server: BrowserSessionServer;
  readonly #carrier: ByteCarrier;
  readonly #expect: Expected;
  readonly #wire: Duplex;
  readonly #decoder = new FrameDecoder();
  readonly #sessionId = randomBytes(16).toString('base64url');
  #socket: TLSSocket | undefined;
  #phase: Phase = 'handshake';
  #timer: ReturnType<typeof setTimeout> | undefined;
  #pendingCarrier = 0;
  #queue: Promise<void> = Promise.resolve();
  #unlockBinding: Buffer | null = null;
  #deviceBinding: Buffer | null = null;
  #nonce: string | null = null;
  #refusals = 0;
  #rosterBusy = false;
  readonly #rpcs = new Map<number, AbortController>();
  /** The page of a direct session has said that it can put parts of an answer together. An answer stays on the session that asked for it. */
  #parts = false;
  /** Questions about what the page has read. */
  readonly #partsRead = new Map<string, () => void>();
  readonly #answers = new LargeAnswers({
    write: text => { this.#send(text); },
    ask: answered => {
      const id = 'part-' + randomBytes(9).toString('base64url');
      this.#partsRead.set(id, answered);
      this.#send({ t: 'ping', id });
      return () => { this.#partsRead.delete(id); };
    },
  });
  readonly #sockets = new Map<string, { receive(data: string): void; close(): void }>();
  readonly #offers = new Set<string>();
  #pairInFlight = 0;
  readonly #gate: StopGate<Record<string, unknown>>;
  #question = '';
  #unread = 0;
  #finished = false;
  #proven = false;
  #begun = false;
  /** TLS stood within the usual time. */
  #inTime = false;
  mode: 'session' | 'pair' | undefined;
  memberId: string | undefined;
  /** The proven device while its session waits for a place. */
  seeks: string | undefined;
  #leave: (() => void) | undefined;
  readonly startedAt: number;
  readonly life: SignOfLife;
  inviteId: string | undefined;
  #accountId = '';
  #deviceKey = '';
  #generation = 0;

  deviceCurrent(generation: number, device: { member: WorkspaceMember; accountId: string }) {
    return generation === this.#generation && this.#deviceKey === device.member.publicKey && this.#accountId === device.accountId;
  }

  constructor(server: BrowserSessionServer, carrier: ByteCarrier, expect: Expected) {
    this.#server = server;
    this.#carrier = carrier;
    this.#expect = expect;
    this.startedAt = server.monotonic();
    this.life = new SignOfLife(() => server.monotonic());
    this.#gate = new StopGate({
      ask: () => { this.#question = 'stop-' + randomBytes(9).toString('base64url'); this.#send({ t: 'ping', id: this.#question }); },
      giveUp: () => this.close(), stops: server.stops, maxBytes: server.limits.heldBytes, proofMs: server.limits.proofMs,
    });
    // Node TLS needs a byte stream; each write completes only when the carrier accepted it (back-pressure).
    this.#wire = new Duplex({
      read() {},
      write: (chunk: Buffer, _encoding, done) => {
        if (this.#phase === 'closed') return done(new Error('Session closed'));
        this.#pendingCarrier += chunk.length;
        carrier.write(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length)).then(
          () => { this.#pendingCarrier -= chunk.length; done(); this.#lingerCheck(); },
          () => { done(new Error('Carrier write failed')); this.close(true); },
        );
      },
    });
  }

  get closed() { return this.#phase === 'closed' || this.#phase === 'closing'; }
  /** What its place is counted by. One over the fixed port is a direct one here. */
  get way() { return this.#carrier.kind; }
  get local() { return this.#expect.local; }
  /** Over the fixed port, and the device has not proved itself. */
  get localUnproven() { return this.#expect.local !== undefined && !this.#proven; }
  /** One that was offered over another session. Those have few places; one over the fixed port takes none of them. */
  get direct() { return this.#carrier.kind === 'direct' && this.local === undefined; }
  /** Still being opened after the time that every opening has. */
  get overtime() {
    return (this.#phase === 'handshake' || (this.#phase === 'hello' && !this.#inTime)) && this.local === undefined && this.#age() >= this.#server.limits.handshakeMs;
  }
  isFrom(of: { memberId?: string; inviteId?: string }) { return this.way === 'relay' && this.#expect.memberId === of.memberId && this.#expect.inviteId === of.inviteId; }
  get queued() { return this.#queued(); }
  ask(id: string) { this.#send({ t: 'ping', id }); }
  letGo() {
    console.log(`[Bridge] Browser session: one of ${this.memberId?.slice(0, 8)} (${this.#carrier.kind}, silent for ${Math.round((this.#server.monotonic() - this.life.lastHeard) / 1000)} s) made room for a new one`);
    this.close();
  }

  start() {
    const limits = this.#server.limits;
    this.#carrier.onClose(() => this.close(true));
    this.#carrier.onData(bytes => {
      if (this.closed) return;
      if (!(bytes instanceof Uint8Array) || this.#wire.readableLength + bytes.length > limits.inboundBufferBytes) return this.close();
      if (this.#phase === 'handshake' && this.way === 'relay' && !this.#begun) {
        this.#begun = true;
        this.#arm(limits.slowHandshakeMs - this.#age());
      }
      this.#wire.push(Buffer.from(bytes));
    });
    this.#wire.on('error', () => this.close());
    this.#arm(this.local === undefined ? limits.handshakeMs : limits.localProofMs);
    try {
      const socket = new TLSSocket(this.#wire, { isServer: true, secureContext: this.#server.context, requestCert: false, rejectUnauthorized: false });
      this.#socket = socket;
      socket.on('error', () => this.close());
      socket.once('close', () => this.close());
      socket.once('end', () => this.close());
      socket.once('secure', () => this.#secure());
      socket.once('finish', () => { this.#finished = true; this.#lingerCheck(); });
      socket.on('data', (data: Buffer) => this.#receive(data));
    } catch { this.close(); }
  }

  #age() { return this.#server.monotonic() - this.startedAt; }

  #arm(ms: number) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.close(), ms);
    this.#timer.unref?.();
  }

  #secure() {
    const socket = this.#socket;
    if (!socket || this.#phase !== 'handshake') return this.close();
    try {
      if (socket.getProtocol() !== TLS_PROFILE.version || socket.getCipher()?.standardName !== TLS_PROFILE.cipher || socket.isSessionReused()) {
        return this.close();
      }
      const context = Buffer.from(exporterContext(this.#server.authority.workspaceId, this.#server.authority.bridgeMemberId));
      this.#deviceBinding = socket.exportKeyingMaterial(EXPORTER_LENGTH, DEVICE_AUTH_LABEL, context);
      this.#unlockBinding = socket.exportKeyingMaterial(EXPORTER_LENGTH, ACCOUNT_UNLOCK_LABEL, context);
    } catch { return this.close(); }
    this.#phase = 'hello';
    const { handshakeMs, helloMs, slowOpeningMs } = this.#server.limits;
    this.#inTime = this.#age() < handshakeMs;
    if (this.local === undefined) this.#arm(Math.min(helloMs, slowOpeningMs - this.#age()));
  }

  #receive(data: Buffer) {
    if (this.closed) return;
    if (this.#phase !== 'hello' && this.#phase !== 'open') return this.close();
    let messages: Record<string, unknown>[];
    try { messages = this.#decoder.push(data); } catch { return this.close(); }
    this.#unread += data.length;
    this.#heard(messages);
    for (const message of messages) {
      if (this.closed) return;
      if (this.#phase === 'open') this.#arm(this.#server.limits.idleMs);
      const bytes = this.#unread;
      this.#unread = 0;
      // Before the welcome the page takes a ping for an error; a pairing page answers none.
      if (this.#phase !== 'open' || this.mode !== 'session') this.#enqueue(message);
      else if (message.t === 'pong' && isPlaceAnswer(message.id)) continue;
      else if (message.t === 'pong' && message.id === this.#question) for (const held of this.#gate.answered()) this.#enqueue(held);
      else if (this.#gate.passes(message, bytes)) this.#enqueue(message);
    }
  }

  /** Any part of a message counts: a large one takes long on a slow line. */
  #heard(messages: Record<string, unknown>[]) {
    if (this.#phase !== 'open' || !this.memberId) return;
    const asked = this.life.question;
    this.life.heard(messages.find(message => message.t === 'pong' && message.id === asked?.id)?.id);
    if (asked) this.#server.places(this.way).changed(this.memberId);
  }

  /** Messages are handled strictly in order; only unlock verification and pairing awaits inside the queue. */
  #enqueue(message: Record<string, unknown>) {
    this.#queue = this.#queue.then(() => this.closed ? undefined : this.#handle(message)).catch(() => this.close());
  }

  #send(message: object | string): boolean {
    const socket = this.#socket;
    if (this.closed || !socket) return false;
    try {
      const bytes = typeof message === 'string' ? encodeText(message) : encodeMessage(message);
      this.life.sent(bytes.length);
      socket.write(bytes);
    } catch { this.close(); return false; }
    if (this.#queued() > this.#server.limits.outboundQueueBytes) { this.close(); return false; }
    return true;
  }

  #queued() {
    return (this.#socket?.writableLength ?? 0) + this.#wire.writableLength + this.#pendingCarrier;
  }

  /**
   * Send a final message and close_notify, then close once the carrier accepted every byte, or after
   * REFUSAL_LINGER_MS at most. Nothing from the peer is processed meanwhile.
   */
  #refuse(message: object) {
    if (this.closed || !this.#socket) return this.close();
    this.#phase = 'closing';
    this.#teardown();
    this.#timer = setTimeout(() => this.close(true), REFUSAL_LINGER_MS);
    this.#timer.unref?.();
    try { this.#socket.end(encodeMessage(message)); } catch { return this.close(true); }
  }

  /** A direct carrier has accepted what is still on its way, and closing it would drop that: there the page closes when it has read the reason. */
  #lingerCheck() {
    if (this.#carrier.kind !== 'direct' && this.#phase === 'closing' && this.#finished && this.#pendingCarrier === 0 && this.#wire.writableLength === 0) this.close(true);
  }

  async #handle(raw: Record<string, unknown>) {
    if (this.#phase === 'hello') {
      let hello;
      try { hello = parseHello(raw); } catch { return this.close(); }
      if (this.#expect.mode && this.#expect.mode !== hello.mode) return this.#refuse({ t: 'refused', reason: 'unknown' });
      if (hello.mode === 'session') return this.#helloSession(hello);
      return this.#helloPair(hello);
    }
    // Sent together with the hello, before anybody could know whether there is a place.
    if (this.#phase === 'waiting') return this.close();
    if (this.#phase !== 'open') return;
    if (this.mode === 'pair') {
      let message: ClientPair;
      try { message = parseClientPair(raw); } catch { return this.close(); }
      return this.#pair(message);
    }
    let message;
    try { message = parseClientSession(raw); } catch { return this.close(); }
    const memberId = this.memberId!;
    if (!this.#server.enforce(memberId) || this.closed) return;
    if (message.t === 'roster') return this.#sendRoster();
    if (message.t === 'unlock' || message.t === 'resume-unlock') return this.#unlock(message);
    if (!this.#server.windowOpen(memberId)) {
      if (this.closed) return;
      return void this.#send({ t: 'error', id: message.id, code: 'locked' });
    }
    return this.#application(message);
  }

  #helloSession(hello: HelloSession) {
    const server = this.#server, authority = server.authority;
    const refuse = (reason: 'unknown' | 'expired') => this.#refuse({ t: 'refused', reason });
    const snapshot = server.servingSnapshot();
    if (!snapshot || hello.workspace !== authority.workspaceId) return refuse('unknown');
    if (this.#expect.memberId !== undefined && this.#expect.memberId !== hello.member) return refuse('unknown');
    const device = activeDevice(snapshot, hello.member);
    if (!device || !snapshot.browserDevices || !this.#deviceBinding) return refuse('unknown');
    const challenge = deviceAuthChallenge(hooks, { workspaceId: authority.workspaceId, bridge: authority.bridgeMemberId, member: hello.member, binding: this.#deviceBinding });
    this.#deviceBinding.fill(0);
    this.#deviceBinding = null;
    if (!verifyPq(device.member.publicKey, Buffer.from(challenge), hello.proof)) return refuse('unknown');
    // Only an authenticated device learns that the lease has lapsed.
    if (!(snapshot.leaseUntil > server.now())) return refuse('expired');
    if (this.localUnproven && !server.roomForLocal()) return refuse('unknown');
    this.#proven = true;
    this.#accountId = device.accountId;
    this.#deviceKey = device.member.publicKey;
    this.#generation = snapshot.generation;
    // The page sends nothing before its welcome, so in this phase anything received ends the session.
    this.#phase = 'waiting';
    this.seeks = hello.member;
    clearTimeout(this.#timer);
    const seeker: PlaceSeeker = {
      until: this.startedAt + PLACE_WAIT_MS,
      usable: () => this.#phase === 'waiting' && this.#current(hello.member) !== null,
      take: () => this.#welcome(hello.member),
      refuse: () => { if (this.#phase === 'waiting') refuse('unknown'); },
    };
    this.#leave = server.places(this.way).seek(hello.member, seeker);
    if (this.#phase !== 'waiting') this.#leave = undefined;
  }

  /** The roster as it is now, if the device that has proved itself is still the same in it. */
  #current(memberId: string): WorkspaceSnapshot | null {
    const snapshot = this.#server.servingSnapshot();
    const device = snapshot && snapshot.browserDevices && snapshot.leaseUntil > this.#server.now() ? activeDevice(snapshot, memberId) : null;
    return snapshot && device && this.deviceCurrent(snapshot.generation, device) ? snapshot : null;
  }

  #welcome(memberId: string) {
    const server = this.#server, snapshot = this.#current(memberId);
    if (!snapshot) return this.close();
    this.mode = 'session';
    this.memberId = memberId;
    this.seeks = undefined;
    this.#leave = undefined;
    this.#phase = 'open';
    this.life.heard();
    this.#arm(server.limits.idleMs);
    const window = server.windowOpen(memberId);
    if (window && scopeCurrent(snapshot, memberId, window)) {
      this.#send({ t: 'welcome', v: SESSION_VERSION, mode: 'session', view: this.#view(snapshot), unlock: { until: window.until } });
    } else {
      this.#nonce = this.#newNonce();
      this.#send({ t: 'welcome', v: SESSION_VERSION, mode: 'session', view: this.#view(snapshot), unlock: { nonce: this.#nonce } });
    }
  }

  #view(snapshot: WorkspaceSnapshot) {
    return { generation: snapshot.generation, revision: snapshot.revision, head: snapshot.head, leaseUntil: snapshot.leaseUntil };
  }

  #helloPair(hello: HelloPair) {
    const server = this.#server, authority = server.authority;
    this.#deviceBinding?.fill(0);
    this.#deviceBinding = null;
    this.#unlockBinding?.fill(0);
    this.#unlockBinding = null;
    const refuse = () => this.#refuse({ t: 'refused', reason: 'unknown' });
    try {
      if (hello.workspace !== authority.workspaceId || !server.servingSnapshot() || !authority.isWriter() || !authority.pairing) return refuse();
      if (this.#expect.inviteId !== undefined && this.#expect.inviteId !== hello.invite) return refuse();
      if (!authority.pairing.inviteActive(hello.invite)) return refuse();
    } catch { return refuse(); }
    if (server.countInvite(hello.invite, this) >= server.limits.pairingSessionsPerInvite) return refuse();
    this.mode = 'pair';
    this.inviteId = hello.invite;
    this.#phase = 'open';
    this.#arm(server.limits.idleMs);
    this.#send({ t: 'welcome', v: SESSION_VERSION, mode: 'pair' });
  }

  async #pair(message: ClientPair) {
    const authority = this.#server.authority;
    if (++this.#pairInFlight > MAX_PAIR_IN_FLIGHT) return this.close();
    try {
      let writer = false;
      try { writer = authority.isWriter(); } catch { /* Treated as not the writer. */ }
      if (!writer || !authority.pairing) return this.close();
      let result: unknown;
      try { result = await authority.pairing.request(message.op, message.body, this.inviteId!); } catch {
        // The device learns only that the request failed.
        return void this.#send({ t: 'pair', id: message.id, ok: false });
      }
      if (this.closed) return;
      if (!pairReceiptApproved(message.op, result)) {
        try { encodeMessage({ t: 'pair', id: message.id, ok: true, result }); } catch { return void this.#send({ t: 'pair', id: message.id, ok: false }); }
        return void this.#send({ t: 'pair', id: message.id, ok: true, result });
      }
      const { state, ...summary } = result as Record<string, unknown>;
      let bundle: unknown = state;
      let chunks;
      try {
        if (typeof bundle !== 'object' || bundle === null) bundle = authority.exportBundle();
        chunks = rosterChunks(JSON.stringify(bundle));
        encodeMessage({ t: 'pair', id: message.id, ok: true, result: summary });
      } catch { return void this.#send({ t: 'pair', id: message.id, ok: false }); }
      if (!this.#send({ t: 'pair', id: message.id, ok: true, result: summary })) return;
      await this.#sendChunks(chunks);
    } finally { this.#pairInFlight--; }
  }

  async #sendRoster() {
    if (this.#rosterBusy) return this.close();
    let chunks;
    try { chunks = rosterChunks(JSON.stringify(this.#server.authority.exportBundle())); } catch { return this.close(); }
    this.#rosterBusy = true;
    // Do not hold the message queue while a large roster drains.
    void this.#sendChunks(chunks).finally(() => { this.#rosterBusy = false; });
  }

  async #sendChunks(chunks: ReturnType<typeof rosterChunks>) {
    for (const chunk of chunks) {
      while (!this.closed && this.#queued() > ROSTER_LOW_WATER) await new Promise(resolve => setTimeout(resolve, 5));
      if (!this.#send(chunk)) return;
    }
  }

  #newNonce() {
    return unlockNonce(this.#server.now(), this.#generation);
  }

  async #unlock(message: Extract<ClientSession, { t: 'unlock' | 'resume-unlock' }>) {
    const server = this.#server, authority = server.authority, memberId = this.memberId!;
    const current = this.#nonce;
    if (!current || !this.#unlockBinding) return this.close();
    this.#nonce = null;
    const snapshot = server.servingSnapshot();
    const resumed = message.t === 'resume-unlock' ? message.receipt : null;
    const issuer = resumed?.body.issuer ?? authority.bridgeMemberId;
    const credentialId = message.t === 'unlock' ? message.credentialId : message.receipt.body.credentialId;
    const assertion = message.t === 'unlock' ? message.assertion : message.receipt.body.assertion;
    const scope = snapshot && unlockScope(snapshot, memberId, this.#accountId, credentialId, issuer);
    const binding = resumed ? Buffer.from(resumed.body.binding, 'base64url') : this.#unlockBinding;
    const signedNonce = resumed?.body.nonce ?? current;
    if (!snapshot || !scope) return this.#unlockRefused();
    if (resumed && (resumed.body.workspace !== authority.workspaceId || resumed.body.member !== memberId ||
        resumed.body.account !== scope.accountId || resumed.body.generation !== scope.generation ||
        !validUnlockReceipt(resumed, scope.issuerKey, server.now()))) return this.#unlockRefused();

    const passkeyChallenge = accountUnlockChallenge(hooks, { workspaceId: authority.workspaceId, bridge: issuer,
      member: memberId, account: scope.accountId, binding, nonce: signedNonce });
    const ok = await verifyPasskeyAssertion({ publicKey: scope.credentialKey, rpId: scope.rpId, origins: [scope.origin],
      challenge: passkeyChallenge, signature: assertion });
    if (this.closed) return;
    if (!ok) return this.#unlockRefused();
    if (!server.enforce(memberId) || this.closed) return;
    const latest = server.servingSnapshot();
    if (!latest || !scopeCurrent(latest, memberId, scope)) return this.#unlockRefused();
    const now = server.now();
    const portable = message.t === 'unlock' && message.workspaceReceipt;
    // Older dashboards schedule a single timer and require the original shorter window.
    const extended = portable && message.extendedUnlock;
    const lifetime = extended ? WORKSPACE_BROWSER_UNLOCK_MS : LEGACY_BROWSER_UNLOCK_MS;
    const deadline = portable ? nonceDeadline(current, scope.generation, now, lifetime) ?? 0 : now + lifetime;
    const expiry = resumed?.body.expiresAt ?? (extended ? deadline : Math.min(latest.leaseUntil, deadline));
    if (expiry <= now) return this.#unlockRefused();
    const until = server.openWindow(memberId, scope, expiry);
    const receipt = portable ? issueUnlockReceipt(authority.identity.key, {
      workspace: authority.workspaceId, issuer, member: memberId, account: scope.accountId, credentialId, generation: scope.generation,
      nonce: signedNonce, binding: binding.toString('base64url'), expiresAt: until, assertion,
    }) : undefined;
    const legacyDeadline = message.t === 'unlock' && message.compatibleUnlock
      ? nonceDeadline(current, scope.generation, now, LEGACY_BROWSER_UNLOCK_MS)
      : null;
    const legacyExpiry = Math.min(until, latest.leaseUntil, legacyDeadline ?? 0);
    const legacyReceipt = receipt && legacyExpiry > now
      ? issueUnlockReceipt(authority.identity.key, { ...receipt.body, expiresAt: legacyExpiry })
      : undefined;
    this.#nonce = null;
    this.#send({ t: 'unlocked', until, ...(receipt && { receipt }), ...(legacyReceipt && { legacyReceipt }) });
  }

  #unlockRefused() {
    if (this.closed) return;
    if (++this.#refusals >= MAX_UNLOCK_REFUSALS) return this.#refuse({ t: 'unlock-refused', nonce: this.#newNonce() });
    this.#nonce = this.#newNonce();
    this.#send({ t: 'unlock-refused', nonce: this.#nonce });
  }

  #context(): SessionContext {
    return { memberId: this.memberId!, accountId: this.#accountId, carrier: this.#carrier.kind, sessionId: this.#sessionId };
  }

  #application(message: ClientApp) {
    const app = this.#server.application, limits = this.#server.limits;
    switch (message.t) {
      case 'rpc': {
        if (this.#rpcs.has(message.id) || this.#rpcs.size >= limits.rpcInFlight) return this.close();
        if (message.path === 'envelope' && isAnswerPartsRequest(message.packet)) {
          this.#parts = this.way === 'direct';
          return void this.#send({ t: 'rpc', id: message.id, status: 200, body: { parts: this.#parts ? 1 : 0 } });
        }
        const controller = new AbortController();
        this.#rpcs.set(message.id, controller);
        const id = message.id;
        void (async () => {
          let reply: object;
          try {
            const result = await app.rpc(this.#context(), message.path, message.packet, controller.signal);
            const status = result?.status;
            reply = Number.isInteger(status) && status >= 100 && status <= 599
              ? (result.body === undefined ? { t: 'rpc', id, status } : { t: 'rpc', id, status, body: result.body })
              : { t: 'rpc', id, status: 500 };
            encodeMessage(reply);
          } catch { reply = { t: 'rpc', id, status: 500 }; }
          // A call that was cancelled by a lock or close already got its answer.
          if (this.#rpcs.get(id) !== controller) return;
          if (!this.#parts) { this.#rpcs.delete(id); this.#send(reply); return; }
          const text = JSON.stringify(reply);
          // Its id is free when the last part goes out: until then a lock has to tell the page that the rest does not come.
          this.#answers.send(answerParts(id, text), () => { this.#rpcs.delete(id); });
        })();
        return;
      }
      case 'ws-open': {
        const id = message.id;
        if (this.#sockets.has(id)) return this.close();
        if (this.#sockets.size >= limits.sockets) return void this.#send({ t: 'ws-closed', id });
        let handle: { receive(data: string): void; close(): void } | null = null;
        const peer = {
          send: (data: string) => {
            if (this.#sockets.get(id) !== handle || handle === null) return;
            if (typeof data !== 'string' || data.length > MAX_WS_DATA_CHARS) {
              this.#sockets.delete(id);
              try { handle.close(); } catch { /* ignore */ }
              return void this.#send({ t: 'ws-close', id });
            }
            this.#send({ t: 'ws', id, data });
          },
          close: () => {
            if (handle === null || this.#sockets.get(id) !== handle) return;
            this.#sockets.delete(id);
            this.#send({ t: 'ws-close', id });
          },
        };
        try { handle = app.openSocket(this.#context(), id, peer); } catch { handle = null; }
        if (!handle || this.closed) return void this.#send({ t: 'ws-closed', id });
        this.#sockets.set(id, handle);
        return void this.#send({ t: 'ws-opened', id });
      }
      case 'ws': {
        const handle = this.#sockets.get(message.id);
        if (!handle) return;
        try { handle.receive(message.data); } catch { this.#closeSocket(message.id, true); }
        return;
      }
      case 'ws-close': return void this.#closeSocket(message.id, false);
      case 'rtc-offer': {
        const id = message.id;
        if (this.#offers.has(id)) return this.close();
        if (this.#carrier.kind !== 'relay' || !app.acceptOffer || this.#offers.size >= MAX_OFFERS_IN_FLIGHT) return void this.#send({ t: 'rtc-refused', id });
        this.#offers.add(id);
        void (async () => {
          let answer: { sdp: string } | null = null;
          try { answer = await app.acceptOffer!(this.#context(), id, message.sdp, message.hostOnly); } catch { answer = null; }
          if (!this.#offers.delete(id) || this.closed) return;
          const reply: Record<string, unknown> = { t: 'rtc-answer', id, sdp: answer?.sdp };
          try { parseServerSession(reply); this.#send(reply); } catch { this.#send({ t: 'rtc-refused', id }); }
        })();
        return;
      }
      case 'ping': return void this.#send({ t: 'pong', id: message.id });
      case 'pong': return this.#partsRead.get(message.id)?.();
    }
  }

  #closeSocket(id: string, notify: boolean) {
    const handle = this.#sockets.get(id);
    if (!handle) return;
    this.#sockets.delete(id);
    try { handle.close(); } catch { /* ignore */ }
    if (notify) this.#send({ t: 'ws-close', id });
  }

  /** The member's unlock window ended: stop application work and, when asked, send `locked` with a fresh nonce. */
  windowEnded(notify: boolean) {
    if (this.closed || this.#phase !== 'open') return;
    for (const id of [...this.#sockets.keys()]) this.#closeSocket(id, true);
    this.#answers.drop();
    for (const [id, controller] of [...this.#rpcs]) {
      this.#rpcs.delete(id);
      controller.abort();
      this.#send({ t: 'error', id, code: 'locked' });
    }
    for (const id of [...this.#offers]) { this.#offers.delete(id); this.#send({ t: 'rtc-refused', id }); }
    if (notify && this.#nonce === null) {
      this.#nonce = this.#newNonce();
      this.#send({ t: 'locked', nonce: this.#nonce });
    }
  }

  #teardown() {
    clearTimeout(this.#timer);
    const leave = this.#leave;
    this.#leave = this.seeks = undefined;
    leave?.();
    this.#gate.clear();
    this.#deviceBinding?.fill(0);
    this.#deviceBinding = null;
    this.#unlockBinding?.fill(0);
    this.#unlockBinding = null;
    this.#nonce = null;
    for (const controller of this.#rpcs.values()) controller.abort();
    this.#rpcs.clear();
    this.#answers.close();
    for (const handle of this.#sockets.values()) { try { handle.close(); } catch { /* ignore */ } }
    this.#sockets.clear();
    this.#offers.clear();
  }

  /** During a refusal linger only the linger itself (or the peer closing the carrier) may finish the close. */
  close(force = false) {
    if (this.#phase === 'closed' || (this.#phase === 'closing' && !force)) return;
    this.#phase = 'closed';
    this.#teardown();
    this.#socket?.destroy();
    this.#wire.destroy();
    try { this.#carrier.close(); } catch { /* Already closed. */ }
    this.#server.removed(this);
  }
}
