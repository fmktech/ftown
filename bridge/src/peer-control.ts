import { RequestRouteError, startPeerRequest } from './protocol/comms.js';
import { PEER_BROWSER_PACKET, PEER_FORWARD_PATH, PEER_RENDEZVOUS_PATH } from './protocol/peer-routing.js';
import { TICKET_NOTIFICATION_WIRE } from './ticket-notification-protocol.js';
import { PROJECT_DIRECTORY, PROJECT_MOVE } from './project-directory-protocol.js';
import { SKILLS_SYNC_PATH } from './skill-sync-protocol.js';
import { INSTRUCTIONS_LOCAL, INSTRUCTIONS_SYNC, INSTRUCTIONS_WIRE } from './instructions-protocol.js';
import { TRANSFER_LOCAL, TRANSFER_WIRE, TRANSFER_REQUEST_TTL_MS } from './folder-transfer-protocol.js';
import { PORT_FORWARD_LOCAL, PORT_FORWARD_WIRE, type PortForwardOpen } from './port-forward-protocol.js';
import { randomUUID } from 'node:crypto';
import { gzipHandshakeToken } from './security/application-compression.js';
import { z } from 'zod';
import type { ApplicationJson, SecureEnvelope } from './security/protocol.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import { BridgeSecurityError } from './security/bridge/errors.js';
import { applicationJson } from './security/bridge/security.js';
import { DIAL_OUTCOME_MS, MAX_LINK_SDP_CHARS, PeerLinkError, PeerLinkRefusedError, type ExchangeWait, type PeerLinkDialOptions, type PeerLinkNetwork, type PeerLinkSignal, type PeerDialResult } from './peer-link.js';
import type { ForwardRequest } from './peer-forward.js';
import type { Introduction, WorkspaceRendezvous } from './workspace/rendezvous.js';

/**
 * Cross-bridge control.
 *
 * Every bridge of an account is listed, with its endpoint key, in the passkey-signed account ledger, and every bridge already
 * subscribes to the account's commands:rpc relay channel. A peer bridge is therefore reached exactly like a browser reaches a bridge:
 * a hello/welcome handshake (to learn the peer's receiver epoch), then one HPKE-sealed `http` application whose answer is sealed back
 * to this bridge. The peer authorizes this bridge as a read + control principal (see BridgePolicyStore.projectLedger); admin
 * (security) operations are never available across bridges.
 *
 * The relay carries the handshake and WebRTC negotiation. Application requests wait for a direct link.
 */

export const PEER_HTTP_METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as const;
export type PeerHttpMethod = typeof PEER_HTTP_METHODS[number];

/**
 * Who wants a link. `user`: somebody waits, so every backoff is skipped. `on-demand`: a request or delivery. `queued`: work kept for a
 * peer that was away; it may forward, but starts nothing hosted. `timer`: nothing is waiting, so it dials directly like a request but
 * never forwards. `background`: refreshes a snapshot, and neither forwards nor starts anything hosted. Periodic callers also ask
 * `periodicTurn` before they use a link.
 */
export type PeerDiscovery = 'user' | 'on-demand' | 'queued' | 'timer' | 'background';

/** What PeerControl needs from the bridge security service (BridgeSecurityService implements it). */
export interface PeerSecurity {
  readonly bridgeId: string;
  peerBridges(): LedgerBridge[];
  sealToPeer(peer: LedgerBridge, purpose: 'hello' | 'application', body: unknown, channel: string, messageId: string,
    receiverEpoch: string | null, ttlMs?: number): Promise<SecureEnvelope>;
  openFromPeer(peer: LedgerBridge, packet: SecureEnvelope, purpose: 'welcome' | 'application', channel: string): Promise<unknown>;
}

/** What PeerControl needs from the relay client (CentrifugoClient implements it). */
export interface PeerTransport {
  peerChannel(): string | null;
  peerExchange(packet: SecureEnvelope, peerEndpointId: string, timeoutMs: number): Promise<SecureEnvelope>;
}

/** What PeerControl needs from the direct links (PeerLinks implements it). */
export interface PeerDirect {
  lastDial?(peerBridgeId: string): PeerDialResult | undefined;
  noteNoSignal?(peerBridgeId: string): void;
  networkFingerprint?(): string;
  network?(peerBridgeId: string): PeerLinkNetwork | null;
  /** The bridge a forwarded link runs through. */
  via?(peerBridgeId: string): string | null;
  protection?(peerBridgeId: string): 'pinned-pq-tls' | 'hybrid-tls' | 'classical' | null;
  /** Protection of the best link of its own; a forwarded link never counts. */
  physicalProtection?(peerBridgeId: string): 'pinned-pq-tls' | 'hybrid-tls' | 'classical' | null;
  sendBinary?(peerBridgeId: string, frame: Buffer, signal: AbortSignal, channel?: string): Promise<void>;
  /** Bytes that everybody has handed to that link so far. */
  handedOver?(peerBridgeId: string, channel: string): number | null;
  /** With `physical`, only a link of its own. */
  channel(peerBridgeId: string, physical?: boolean): string | null;
  /** With `silentMs`, a link on which nothing at all arrived for that long after an unanswered request is closed. */
  exchange(peerBridgeId: string, packet: SecureEnvelope, timeoutMs: number, closeOnTimeout?: boolean, silentMs?: number, wait?: ExchangeWait): Promise<SecureEnvelope>;
  ensureLan?(peer: LedgerBridge): Promise<boolean>;
  ensure(peer: LedgerBridge, signal: PeerLinkSignal, options?: PeerLinkDialOptions): Promise<boolean>;
}

/** What PeerControl needs to open a forwarded link (PeerForwarder implements it). */
export interface PeerForwarding {
  dial(peerEndpointId: string, via: readonly string[], signal: AbortSignal): Promise<boolean>;
}

/** One way to reach a peer: the channel its envelopes are sealed for, and how they travel. */
interface PeerPath {
  direct: boolean;
  channel: string;
  send(packet: SecureEnvelope, timeoutMs: number): Promise<SecureEnvelope>;
  /** The wait for an answer is the path's own, so a slow handshake takes nothing from the request behind it. */
  patient?: boolean;
}

export interface PeerSummary {
  bridgeId: string;
  label: string;
  endpointId: string;
  approvedAt: string;
  /** Only when probed: whether the peer answered a handshake in time. */
  online?: boolean;
  lastDial?: PeerDialResult;
  /** Whether a direct link to the peer is open right now (requests then bypass the relay). */
  direct?: boolean;
  /** How the current bridge-to-bridge data link reaches the peer. */
  network?: PeerLinkNetwork | null;
  /** For a forwarded link: the bridge id it runs through. */
  via?: string | null;
  protection?: 'pinned-pq-tls' | 'hybrid-tls' | 'classical' | null;
}

export class PeerTargetError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'PeerTargetError'; }
}

const welcomeSchema = (challenge: string) => z.object({ type: z.literal('welcome'), challenge: z.literal(challenge),
  receiverEpoch: z.string().min(1).max(128) }).strict();
const responseSchema = (requestId: string) => z.object({ type: z.literal('application'),
  route: z.object({ kind: z.literal('response'), requestId: z.literal(requestId) }).strict(), data: z.unknown().optional(), mcp: z.null() }).strict();

const DEFAULT_TIMEOUT_MS = 60_000;
const HELLO_TIMEOUT_MS = 15_000;
/** Answer slack past the inner request deadline the peer enforces. */
const ANSWER_SLACK_MS = 5_000;
const LINK_SIGNAL_TIMEOUT_MS = 15_000;
/** Forwarding starts this long after the direct attempt began, unless direct fails or is held back sooner. */
const FORWARD_DELAY_MS = 4_000;
/** One setup request on a forward leg; the forwarder enforces its own 5 s budget. */
const FORWARD_REQUEST_TIMEOUT_MS = 6_000;
/** An open port request can be answered this late: the other bridge accepts it until it expires, then takes up to 5 s to connect. */
const PORT_ANSWER_MS = TRANSFER_REQUEST_TTL_MS + 10_000;
/** A link that stays silent this long after an open port request is dead. */
const PORT_SILENT_MS = 15_000;
/** A folder copy waits this long for one answer. Its requests stand behind data that is on its way, and a slow link may take minutes for it. */
const TRANSFER_PATIENCE_MS = 5 * 60_000;
/** A link that stays silent this long while a folder copy waits for an answer is dead. */
const TRANSFER_SILENT_MS = 60_000;
/** A folder copy stops after so many refusals as expired that came while the request was still valid here: signing again does not help. */
const MAX_QUICK_REFUSALS = 2;
/** Failed forwarding is not repeated for requests this long, doubling up to the maximum. */
const FORWARD_BACKOFF_MS = 60_000;
const FORWARD_BACKOFF_MAX_MS = 600_000;
/**
 * A periodic task that failed over a forwarded link waits this long, doubling up to the maximum. The maximum is longer than a link may
 * idle, so a task that keeps failing does not hold open a tunnel nobody else uses.
 */
const TURN_RETRY_MS = 60_000;
const TURN_RETRY_MAX_MS = 15 * 60_000;
const linkAnswerSchema = z.object({ sdp: z.string().min(1).max(MAX_LINK_SDP_CHARS) }).strict();

/** The result of `work`, unless the signal aborts first: then its reason, at once. */
async function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([work, aborted]); }
  finally { if (cancel) signal.removeEventListener('abort', cancel); }
}

/** A link attempt in progress. `forwards`: it may still try a tunnel through another bridge. */
interface LinkAttempt { result: Promise<boolean>; background: boolean; forwards: boolean }

export class PeerControl {
  /** Receiver epoch per peer bridgeId, learned by handshake; a peer restart changes it (answered `epoch_changed`, then re-learned). */
  private readonly epochs = new Map<string, string>();
  /** Concurrent handshakes share a challenge only for the same peer, channel and wait. */
  private readonly handshakes = new Map<string, Promise<string>>();
  /** Link attempts in progress, by peer bridgeId. */
  private readonly linking = new Map<string, LinkAttempt>();
  /** When forwarding last failed to open a link, by peer bridgeId. */
  private readonly forwardFailures = new Map<string, number>();
  /** Until when requests do not repeat a failed forwarding, by peer bridgeId. */
  private readonly forwardBackoff = new Map<string, { until: number; delay: number; fingerprint: string | undefined }>();
  /** The forwarded link each periodic task last used, and until when it may not use that link again, by task and peer. */
  private readonly periodicTurns = new Map<string, { link: string; until: number; delay: number }>();
  private forwarding?: PeerForwarding;
  private rendezvous?: Pick<WorkspaceRendezvous, 'available' | 'exchange'> & Partial<Pick<WorkspaceRendezvous, 'publicIceAllowed'>>;

  constructor(private readonly security: PeerSecurity, private readonly transport: PeerTransport, private readonly direct?: PeerDirect) {}

  setWorkspaceRendezvous(rendezvous: Pick<WorkspaceRendezvous, 'available' | 'exchange'> & Partial<Pick<WorkspaceRendezvous, 'publicIceAllowed'>>): void { this.rendezvous = rendezvous; }

  /** Lets user, on-demand and queued dials fall back to a tunnel through another bridge. */
  setForwarding(forwarding: PeerForwarding): void { this.forwarding = forwarding; }

  /** Any link to a peer, whichever side opened it, ends what was held against forwarding to that peer. */
  linkOpened(peerBridgeId: string): void {
    this.forwardFailures.delete(peerBridgeId);
    this.forwardBackoff.delete(peerBridgeId);
  }

  /**
   * Null while a periodic `task` may not use the open link; otherwise what to call once the task has succeeded. Repeated use would keep a
   * tunnel that nobody needs from idling out, so a forwarded link serves each task until it succeeds once, and a failed task waits before
   * it tries again. `queued` work is needed: after a success, more of it may follow at once.
   */
  periodicTurn(target: string, task: string, queued = false): (() => void) | null {
    const { bridgeId } = this.resolve(target);
    const link = this.direct?.channel(bridgeId) ?? null;
    if (link === null || this.direct!.channel(bridgeId, true) !== null) return () => {};
    const key = JSON.stringify([task, bridgeId]);
    const last = this.periodicTurns.get(key);
    const same = last?.link === link ? last : undefined;
    if (same && Date.now() < same.until) return null;
    const delay = same ? Math.min(same.delay * 2, TURN_RETRY_MAX_MS) : TURN_RETRY_MS;
    this.periodicTurns.set(key, { link, until: Date.now() + delay, delay });
    return () => {
      if (queued) this.periodicTurns.delete(key);
      else this.periodicTurns.set(key, { link, until: Infinity, delay });
    };
  }

  /** The other bridges of this account (ledger order). With `probe`, each is sent a handshake (in parallel) to report reachability. */
  async list(probe = false, probeTimeoutMs = 4_000): Promise<PeerSummary[]> {
    const peers = this.security.peerBridges();
    const reachability = probe ? await Promise.all(peers.map(async peer => {
      const deadline = performance.now() + probeTimeoutMs;
      let direct = this.directPath(peer, false);
      if (!direct && this.direct?.ensureLan && probeTimeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([this.direct.ensureLan(peer), new Promise<void>(resolve => { timer = setTimeout(resolve, probeTimeoutMs); })]);
        } catch { /* An address can disappear while the private handshake is in progress. */ }
        finally { clearTimeout(timer); }
        direct = this.directPath(peer, false);
      }
      let remaining = Math.ceil(deadline - performance.now());
      if (direct && remaining > 0) {
        try { await this.hello(peer, direct, remaining); return true; }
        catch (error) { if (!(error instanceof PeerLinkError)) return false; }
        remaining = Math.ceil(deadline - performance.now());
      }
      if (remaining <= 0 || this.rendezvous) return false;
      try { await this.hello(peer, this.relay(peer), remaining); return true; } catch { return false; }
    })) : null;
    return peers.map((peer, index) => ({
      bridgeId: peer.bridgeId, label: peer.label, endpointId: peer.endpoint.id,
      approvedAt: new Date(peer.approvedAt).toISOString(),
      ...(this.direct ? { direct: this.direct.channel(peer.bridgeId) !== null } : {}),
      ...(this.direct?.network ? { network: this.direct.network(peer.bridgeId) } : {}),
      ...(this.direct?.network?.(peer.bridgeId) === 'forwarded' ? { via: this.direct.via?.(peer.bridgeId) ?? null } : {}),
      ...(this.direct?.protection ? { protection: this.direct.protection(peer.bridgeId) } : {}),
      ...(reachability ? { online: reachability[index], ...(this.direct?.lastDial?.(peer.bridgeId) ? { lastDial: this.direct.lastDial(peer.bridgeId) } : {}) } : {}),
    }));
  }

  /**
   * Resolves a user-supplied target: an exact bridgeId, a unique bridgeId prefix (4+ characters) or a unique label (case-insensitive).
   * This bridge itself is never a target.
   */
  resolve(target: string): LedgerBridge {
    const wanted = target.trim();
    if (!wanted) throw new PeerTargetError(400, 'Missing bridge');
    if (wanted === this.security.bridgeId) throw new PeerTargetError(400, 'That is this bridge; omit --bridge to control it');
    const peers = this.security.peerBridges();
    const exact = peers.find(peer => peer.bridgeId === wanted);
    if (exact) return exact;
    const lower = wanted.toLowerCase();
    const byLabel = peers.filter(peer => peer.label.toLowerCase() === lower);
    if (byLabel.length === 1) return byLabel[0];
    if (byLabel.length > 1) throw new PeerTargetError(409, `Bridge label "${wanted}" is ambiguous; use a bridge id`);
    const byPrefix = wanted.length >= 4 ? peers.filter(peer => peer.bridgeId.startsWith(wanted)) : [];
    if (byPrefix.length === 1) return byPrefix[0];
    if (byPrefix.length > 1) throw new PeerTargetError(409, `Bridge id prefix "${wanted}" is ambiguous`);
    if (peers.length === 0) throw new PeerTargetError(404, 'No other bridges in this account (cross-bridge control needs an account bridge)');
    throw new PeerTargetError(404, `Unknown bridge "${wanted}"; run ftown bridges to list them`);
  }

  /** Forwards one local-API request to a peer bridge and returns the peer's own HTTP status and JSON body. */
  async http(target: string, method: string, path: string, body?: unknown, timeoutMs = DEFAULT_TIMEOUT_MS, discovery: PeerDiscovery = 'on-demand'): Promise<{ status: number; body: ApplicationJson }> {
    if (!(PEER_HTTP_METHODS as readonly string[]).includes(method)) throw new PeerTargetError(400, 'Unsupported method');
    if (typeof path !== 'string' || !path.startsWith('/api/') || path.length > 16_384) throw new PeerTargetError(400, 'Invalid path');
    if (path.split('?')[0] === TICKET_NOTIFICATION_WIRE) throw new PeerTargetError(400, 'Ticket notification requires a direct link');
    if (path.split('?')[0] === PROJECT_MOVE) throw new PeerTargetError(400, 'Project storage moves require a direct link');
    if (path.split('?')[0] === PROJECT_DIRECTORY) throw new PeerTargetError(400, 'Project discovery requires a direct link');
    if ([INSTRUCTIONS_LOCAL, INSTRUCTIONS_SYNC, INSTRUCTIONS_WIRE].includes(path.split('?')[0])) throw new PeerTargetError(400, 'Instructions require a direct link');
    if (path.split('?')[0] === SKILLS_SYNC_PATH) throw new PeerTargetError(400, 'Syncing skills requires a direct link');
    if (path.split('?')[0] === TRANSFER_LOCAL || path.split('?')[0] === TRANSFER_WIRE) {
      throw new PeerTargetError(400, 'Folder transfers use the dedicated direct transfer API');
    }
    if (path.split('?')[0] === PORT_FORWARD_LOCAL) throw new PeerTargetError(400, 'Port forwards are managed on this computer only');
    // No chaining: a peer's own peers are reached directly from here.
    if (path === '/api/peers' || path.startsWith('/api/peers/') || path.startsWith('/api/peers?')) throw new PeerTargetError(400, 'Cross-bridge requests cannot be chained');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new PeerTargetError(400, 'Invalid timeout');
    const peer = this.resolve(target);
    const deadline = performance.now() + timeoutMs;
    const remainingMs = () => Math.ceil(deadline - performance.now());
    const directAttempt = async (budget: number) => {
      let route = this.directPath(peer);
      // A forwarded link serves now; LAN and backoff-governed direct attempts continue.
      if (route && !this.directPath(peer, undefined, true)) void this.connectDirect(peer.bridgeId, discovery).catch(() => false);
      if (!route) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([this.connectDirect(peer.bridgeId, discovery), new Promise<void>(resolve => {
            timer = setTimeout(resolve, budget);
          })]);
        } finally { clearTimeout(timer); }
        route = this.directPath(peer);
      }
      const remaining = remainingMs();
      if (!route || remaining <= 0) throw new PeerTargetError(503, `${this.connectionError(peer.bridgeId).replace(/\.$/, '')}; request not sent.`);
      const answer = this.request(peer, route, method as PeerHttpMethod, path, body, remaining).catch((error: unknown) => {
        if (!(error instanceof PeerLinkError)) throw error;
        if (error.reason === 'unsent') throw new RequestRouteError('unsent', 'Direct request was not sent');
        throw new RequestRouteError('unconfirmed', method === 'GET' ? 'Direct read lost before the peer answered'
          : 'Direct link lost before confirmation; the change may have been applied');
      });
      return { answer };
    };
    try {
      // The next attempt reacquires the owner's current link, including a freshly negotiated connection.
      const request = await startPeerRequest({ readOnly: method === 'GET', remainingMs, routes: [directAttempt, directAttempt] });
      return await request.answer;
    } catch (error) {
      if (!(error instanceof RequestRouteError)) throw error;
      const status = error.delivery === 'unconfirmed' && method !== 'GET' ? 504 : 503;
      throw new PeerTargetError(status, error.message);
    }
  }

  async connectDirect(target: string, discovery: PeerDiscovery = 'on-demand'): Promise<boolean> {
    const peer = this.resolve(target);
    // Periodic workspace snapshots may reuse any established route or dial privately. Only user or delivery demand starts hosted signaling.
    // Background discovery may use an open forwarded link but never opens one.
    if (discovery === 'background' && this.rendezvous) {
      if (!this.directPath(peer, undefined, true)) await this.direct?.ensureLan?.(peer);
      return this.directPath(peer) !== null;
    }
    if (!this.directPath(peer, undefined, true)) this.link(peer, discovery);
    if (this.directPath(peer)) return true;
    return this.linked(peer.bridgeId);
  }

  /** The channel requests on the best open link are sealed for; a caller may pin later requests and frames to it. */
  linkChannel(target: string): string | null {
    return this.direct?.channel(this.resolve(target).bridgeId) ?? null;
  }

  /** Why the last direct dial failed, while that is recent enough to act on. */
  private recentOutcome(peer: LedgerBridge): PeerDialResult['outcome'] | undefined {
    const dial = this.direct?.lastDial?.(peer.bridgeId);
    // A clock that was set back a little leaves the attempt slightly in the future.
    return dial && Math.abs(Date.now() - dial.at) < DIAL_OUTCOME_MS ? dial.outcome : undefined;
  }

  connectionError(target: string): string {
    const peer = this.resolve(target);
    const name = peer.label || peer.bridgeId;
    const outcome = this.recentOutcome(peer);
    const failedAt = this.forwardFailures.get(peer.bridgeId);
    const forwarding = failedAt !== undefined && Date.now() - failedAt < DIAL_OUTCOME_MS ? ' No other bridge could forward either.' : '';
    if (outcome === 'no-signal') return `${name} did not answer.${forwarding}`;
    if (outcome === 'no-path') return `${name} answered, but no direct path opened. Use a shared LAN or VPN.${forwarding}`;
    if (outcome === 'broken') return `${name} answered, but the connection broke while it was being set up. Try again.${forwarding}`;
    if (outcome === 'refused') return `${name} refused the secure connection.`;
    return `No data connection to ${name}.${forwarding}`;
  }

  /** Bytes that everybody, not only a folder copy, has handed so far to the link requests on `channel` are sealed for. */
  handedOver(target: string, channel: string): number | null {
    return this.direct?.handedOver?.(this.resolve(target).bridgeId, channel) ?? null;
  }

  /** With `channel`, only on the link requests on it are sealed for. */
  async sendBinary(target: string, frame: Buffer, signal: AbortSignal, channel?: string): Promise<void> {
    if (!this.direct?.sendBinary) throw new PeerTargetError(503, 'Direct binary transfer unavailable');
    await (channel === undefined ? this.direct.sendBinary(target, frame, signal) : this.direct.sendBinary(target, frame, signal, channel));
  }

  /**
   * With `channel`, the request travels only on the link it is sealed for, so a better link opening meanwhile cannot move it. A folder copy
   * passes `signal`: its request then waits patiently for the answer, until an abort.
   */
  async directHttp(target: string, path: typeof PEER_BROWSER_PACKET | typeof PROJECT_MOVE | typeof TICKET_NOTIFICATION_WIRE | typeof PROJECT_DIRECTORY | typeof TRANSFER_WIRE | typeof INSTRUCTIONS_SYNC | typeof INSTRUCTIONS_WIRE | typeof SKILLS_SYNC_PATH, body: unknown, channel?: string, signal?: AbortSignal): Promise<{ status: number; body: ApplicationJson }> {
    const peer = this.resolve(target);
    if (path === TRANSFER_WIRE) return this.transferRequest(peer, body, channel, signal);
    const route = channel === undefined ? this.directPath(peer) : this.pinnedPath(peer, channel);
    if (!route) throw new PeerTargetError(503, 'Direct bridge link unavailable');
    // A forwarded dashboard request may hold a preview read or await a command for up to 40 seconds.
    const timeoutMs = path === PEER_BROWSER_PACKET ? DEFAULT_TIMEOUT_MS : TRANSFER_REQUEST_TTL_MS - ANSWER_SLACK_MS;
    return this.request(peer, route, 'POST', path, body, timeoutMs);
  }

  /**
   * One request of a folder copy. Its signature lives as shortly as ever, but the data before it can take longer than that on a slow link.
   * The recipient then refuses it as expired before anything runs, and it is signed again. Without any other answer it is never repeated. No such
   * request closes the link by running out of time; a dead link is found by its silence.
   */
  private async transferRequest(peer: LedgerBridge, body: unknown, channel?: string, signal?: AbortSignal): Promise<{ status: number; body: ApplicationJson }> {
    const direct = this.direct;
    const sealedFor = channel ?? direct?.channel(peer.bridgeId);
    if (!direct || !sealedFor) throw new PeerTargetError(503, 'Direct bridge link unavailable');
    const timeoutMs = TRANSFER_REQUEST_TTL_MS - ANSWER_SLACK_MS;
    if (!signal) {
      return this.request(peer, { direct: true, channel: sealedFor, send: (packet, waitMs) => direct.exchange(peer.bridgeId, packet, waitMs, false) },
        'POST', TRANSFER_WIRE, body, timeoutMs);
    }
    signal.throwIfAborted();
    const giveUpAt = performance.now() + TRANSFER_PATIENCE_MS;
    let sentAt = 0;
    const route: PeerPath = { direct: true, channel: sealedFor, patient: true, send: packet => {
      sentAt = performance.now();
      // Other requests may wait for the same handshake, so an abort does not stop it.
      return direct.exchange(peer.bridgeId, packet, Math.max(1, Math.ceil(giveUpAt - sentAt)), false, TRANSFER_SILENT_MS,
        { repeat: true, ...(packet.purpose === 'application' ? { signal } : {}) });
    } };
    for (let quick = 0; ;) {
      const answer = await orAborted(this.request(peer, route, 'POST', TRANSFER_WIRE, body, timeoutMs), signal);
      const refusal = answer.body && typeof answer.body === 'object' && !Array.isArray(answer.body) ? answer.body : null;
      if (answer.status !== 403 || refusal?.code !== 'expired') return answer;
      const now = performance.now();
      if (now - sentAt < TRANSFER_REQUEST_TTL_MS) quick += 1;
      if (quick >= MAX_QUICK_REFUSALS || now >= giveUpAt) return answer;
    }
  }

  async directRendezvous(endpointId: string, message: Introduction, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    const peer = this.security.peerBridges().find(candidate => candidate.endpoint.id === endpointId);
    // Introductions travel only on a pinned link of its own, never through a forwarded one.
    const route = peer && this.directPath(peer, false, true);
    if (!peer || !route || this.direct?.physicalProtection?.(peer.bridgeId) !== 'pinned-pq-tls') return null;
    const timeout = Math.min(5_000, message.offer.expiresAt - Date.now());
    if (timeout <= 0) return null;
    const answer = await orAborted(this.request(peer, route, 'POST', PEER_RENDEZVOUS_PATH, message, timeout), signal);
    return answer.status === 200 ? answer.body : null;
  }

  /**
   * Sends one forward setup request on exactly the link of its own whose requests are sealed for `channel`. A timeout leaves the link
   * open: the forwarder has its own budget.
   */
  async forwardRequest(peerBridgeId: string, channel: string, body: ForwardRequest, signal: AbortSignal): Promise<{ status: number }> {
    signal.throwIfAborted();
    const peer = this.security.peerBridges().find(candidate => candidate.bridgeId === peerBridgeId);
    const direct = this.direct;
    if (!peer || !direct || direct.channel(peer.bridgeId, true) === null) throw new PeerLinkError('unsent');
    const route: PeerPath = { direct: true, channel, send: (packet, timeoutMs) => direct.exchange(peer.bridgeId, packet, timeoutMs, false) };
    const answer = await orAborted(this.request(peer, route, 'POST', PEER_FORWARD_PATH, body, FORWARD_REQUEST_TIMEOUT_MS), signal);
    return { status: answer.status };
  }

  /**
   * One port-open request on exactly the link whose requests are sealed for `channel`, physical or forwarded. A timeout leaves the link
   * open. An abort counts only until the request is sent; afterwards the answer is needed, because the peer may have opened a connection.
   */
  async portRequest(peerBridgeId: string, channel: string, body: PortForwardOpen, signal: AbortSignal): Promise<{ status: number; body: ApplicationJson }> {
    signal.throwIfAborted();
    const peer = this.security.peerBridges().find(candidate => candidate.bridgeId === peerBridgeId);
    const direct = this.direct;
    if (!peer || !direct) throw new PeerLinkError('unsent');
    const unsent = new AbortController();
    const giveUp = () => unsent.abort(signal.reason);
    // The handshake gets the same wait: its own timeout would end the check for silence just before it is due.
    const route: PeerPath = { direct: true, channel, send: async packet => {
      // The handshake may serve other requests too, so an abort does not stop it.
      if (packet.purpose === 'application') {
        signal.throwIfAborted();
        signal.removeEventListener('abort', giveUp);
      }
      return direct.exchange(peer.bridgeId, packet, PORT_ANSWER_MS, false, PORT_SILENT_MS);
    } };
    signal.addEventListener('abort', giveUp, { once: true });
    try { return await orAborted(this.request(peer, route, 'POST', PORT_FORWARD_WIRE, body, TRANSFER_REQUEST_TTL_MS - ANSWER_SLACK_MS), unsent.signal); }
    finally { signal.removeEventListener('abort', giveUp); }
  }

  private async request(peer: LedgerBridge, route: PeerPath, method: PeerHttpMethod, path: string, body: unknown,
    timeoutMs: number): Promise<{ status: number; body: ApplicationJson }> {
    const deadline = performance.now() + timeoutMs;
    for (let attempt = 0; ; attempt++) {
      let epoch = this.epochs.get(peer.bridgeId);
      if (!epoch) {
        try { epoch = await this.hello(peer, route, Math.min(HELLO_TIMEOUT_MS, timeoutMs)); }
        catch (error) {
          // A lost handshake precedes dispatch of the user's request.
          if (error instanceof PeerLinkError) throw new PeerLinkError('unsent');
          throw error;
        }
      }
      const remaining = route.patient ? timeoutMs : Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new PeerTargetError(504, 'Request expired before it could be sent');
      const result = await this.exchange(peer, route, epoch, method, path, body, remaining);
      const answer = result.body;
      const code = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer.code : undefined;
      // The peer restarted since our handshake: it refused before dispatching anything, so one retry with a fresh epoch is safe.
      if (result.status === 403 && code === 'epoch_changed' && attempt === 0) { this.epochs.delete(peer.bridgeId); continue; }
      return result;
    }
  }

  /** The relay path (the account's commands:rpc channel). */
  private relay(peer: LedgerBridge): PeerPath {
    const relayChannel = (): string => {
      const channel = this.transport.peerChannel();
      if (!channel) throw new PeerTargetError(503, 'Cross-bridge control needs the relay connection (not available in --local/--solo mode)');
      return channel;
    };
    return {
      direct: false,
      get channel(): string { return relayChannel(); },
      send: async (packet, timeoutMs) => {
        try { return await this.transport.peerExchange(packet, peer.endpoint.id, timeoutMs); }
        catch (error) {
          if (error instanceof BridgeSecurityError && error.code === 'bridge_offline') {
            throw new PeerTargetError(504, `Bridge ${peer.label || peer.bridgeId} did not answer (offline, or running an ftown without cross-bridge control)`);
          }
          throw error;
        }
      },
    };
  }

  /** The direct link to the peer, when one is open. With `physical`, only a link of its own. */
  private directPath(peer: LedgerBridge, closeOnTimeout?: boolean, physical = false): PeerPath | null {
    const direct = this.direct;
    const channel = physical ? direct?.channel(peer.bridgeId, true) : direct?.channel(peer.bridgeId);
    if (!direct || !channel) return null;
    return { direct: true, channel, send: (packet, timeoutMs) => closeOnTimeout === undefined
      ? direct.exchange(peer.bridgeId, packet, timeoutMs) : direct.exchange(peer.bridgeId, packet, timeoutMs, closeOnTimeout) };
  }

  /** The link requests sealed for `channel` travel on; the exchange refuses if it has closed. */
  private pinnedPath(peer: LedgerBridge, channel: string): PeerPath | null {
    const direct = this.direct;
    if (!direct) return null;
    return { direct: true, channel, send: (packet, timeoutMs) => direct.exchange(peer.bridgeId, packet, timeoutMs) };
  }

  /**
   * Coalesce local and remote signaling attempts. The local path needs no relay subscription. LAN goes first, then direct, which queued
   * work skips where it would be hosted. User, on-demand and queued dials also try a tunnel through another bridge, FORWARD_DELAY_MS
   * after direct began or at once when direct fails, is held back or is skipped. The first open link wins. A recent direct refusal means
   * the peer's identity is in doubt: then nothing is forwarded. A request that can forward replaces an attempt that cannot, or can no
   * longer; the dials underneath still coalesce.
   */
  private link(peer: LedgerBridge, discovery: PeerDiscovery): void {
    const direct = this.direct;
    if (!direct) return;
    const open = direct.channel(peer.bridgeId) !== null;
    // Nobody waits while a forwarded link serves, so a user request then follows the backoff too.
    const mode = discovery === 'user' && open ? 'on-demand' : discovery;
    // Neither starts hosted signaling, so a request dials for itself beside them.
    const background = mode === 'background' || mode === 'queued';
    const forwards = !!this.forwarding && !open && (mode === 'user' || ((mode === 'on-demand' || mode === 'queued') && !this.forwardHeld(peer.bridgeId)));
    const running = this.linking.get(peer.bridgeId);
    if (running && !(running.background && !background) && !(forwards && !running.forwards)) return;
    const attempt: LinkAttempt = { result: Promise.resolve(false), background, forwards };
    attempt.result = (async () => {
      if (await direct.ensureLan?.(peer)) return true;
      const physical = mode === 'queued' && this.rendezvous ? Promise.resolve(false) : this.dialDirect(peer, mode);
      return forwards ? this.raceForwarding(peer, physical, attempt, mode === 'user') : physical;
    })().catch(() => false).then(ok => {
      if (ok) this.linkOpened(peer.bridgeId);
      if (this.linking.get(peer.bridgeId) === attempt) this.linking.delete(peer.bridgeId);
      return ok;
    });
    this.linking.set(peer.bridgeId, attempt);
  }

  private async raceForwarding(peer: LedgerBridge, physical: Promise<boolean>, attempt: LinkAttempt, user: boolean): Promise<boolean> {
    const abort = new AbortController();
    const refused = () => this.recentOutcome(peer) === 'refused';
    const direct = physical.then(ok => {
      // A link of its own makes a tunnel still being set up pointless; a refusal makes it unsafe.
      if (ok || refused()) abort.abort();
      return ok;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const delayed = new Promise<void>(resolve => {
      timer = setTimeout(resolve, FORWARD_DELAY_MS);
      timer.unref?.();
    });
    const forwarded = (async () => {
      await Promise.race([direct, delayed]);
      // An earlier refusal still counts while this dial runs; only the dial's own outcome replaces it.
      if (refused()) await direct;
      if (abort.signal.aborted) return false;
      // The peer may have opened a link meanwhile.
      const ok = this.direct!.channel(peer.bridgeId) !== null || await this.forward(peer, abort.signal, user);
      if (!ok) attempt.forwards = false;
      return ok;
    })();
    try {
      return await new Promise<boolean>((resolve, reject) => {
        let pending = 2;
        const done = (ok: boolean) => { if (ok) resolve(true); else if (--pending === 0) resolve(false); };
        direct.then(done, reject);
        forwarded.then(done, reject);
      });
    } finally { clearTimeout(timer); }
  }

  /** Asks the bridges this one has a pinned link of its own with, in roster order, to carry a tunnel. */
  private async forward(peer: LedgerBridge, signal: AbortSignal, user: boolean): Promise<boolean> {
    const via = this.security.peerBridges()
      .filter(other => other.bridgeId !== peer.bridgeId && this.direct?.physicalProtection?.(other.bridgeId) === 'pinned-pq-tls')
      .map(other => other.endpoint.id);
    const fingerprint = this.direct?.networkFingerprint?.();
    let ok = false;
    try { ok = via.length > 0 && !signal.aborted && await this.forwarding!.dial(peer.endpoint.id, via, signal); } catch { ok = false; }
    if (ok || this.direct?.channel(peer.bridgeId)) return true;
    if (signal.aborted) return false;
    this.forwardFailures.set(peer.bridgeId, Date.now());
    // Like a direct dial, a user request leaves the backoff as it was. With no bridge to ask, nothing was sent either.
    if (!user && via.length > 0) {
      const previous = this.forwardBackoff.get(peer.bridgeId);
      const delay = previous ? Math.min(previous.delay * 2, FORWARD_BACKOFF_MAX_MS) : FORWARD_BACKOFF_MS;
      this.forwardBackoff.set(peer.bridgeId, { until: Date.now() + delay, delay, fingerprint });
      console.log(`[Peers] No other bridge could forward to ${peer.label || peer.bridgeId}`);
    }
    return false;
  }

  /** Whether a request to this peer made now would not try another bridge, because that failed recently. */
  forwardingHeld(target: string): boolean {
    return this.forwardHeld(this.resolve(target).bridgeId);
  }

  /** Whether a recent failure holds back forwarding for requests. Another network starts over. */
  private forwardHeld(peerBridgeId: string): boolean {
    const held = this.forwardBackoff.get(peerBridgeId);
    if (!held) return false;
    if (held.fingerprint !== this.direct?.networkFingerprint?.()) { this.forwardBackoff.delete(peerBridgeId); return false; }
    const left = held.until - Date.now();
    return left > 0 && left <= held.delay;
  }

  /** LAN-free direct signaling: introductions, the hosted broker, or the relay. */
  private dialDirect(peer: LedgerBridge, mode: PeerDiscovery): Promise<boolean> {
    const direct = this.direct!;
    const discovery = mode === 'timer' ? 'on-demand' : mode === 'queued' ? 'background' : mode;
    return (async () => {
      const rendezvous = this.rendezvous;
      if (rendezvous) {
        const id = peer.endpoint.id;
        const remote: PeerLinkSignal | undefined = rendezvous.available(id, 'broker')
          ? offer => rendezvous.exchange(id, offer, 'broker') : undefined;
        if (rendezvous.available(id, 'introduction')) return direct.ensure(peer,
          offer => rendezvous.exchange(id, offer, 'introduction'), { publicIce: rendezvous.publicIceAllowed ?? false, remoteFallback: remote, discovery });
        if (!remote) { direct.noteNoSignal?.(peer.bridgeId); return false; }
        return direct.ensure(peer, remote, { publicIce: rendezvous.publicIceAllowed ?? false, discovery });
      }
      if (!this.transport.peerChannel()) { direct.noteNoSignal?.(peer.bridgeId); return false; }
      return direct.ensure(peer, async offer => {
        const answer = await this.request(peer, this.relay(peer), 'POST', '/api/peers/link', offer, LINK_SIGNAL_TIMEOUT_MS);
        if (answer.status === 401 || answer.status === 403) throw new PeerLinkRefusedError();
        if (answer.status !== 200) throw new Error('Link signaling failed');
        return linkAnswerSchema.parse(answer.body);
      }, { discovery });
    })().catch(() => false);
  }

  /** Resolves once no link attempt to the target is in progress, with whether a direct link is open. */
  async linked(target: string): Promise<boolean> {
    const peer = this.resolve(target);
    await this.linking.get(peer.bridgeId)?.result;
    return (this.direct?.channel(peer.bridgeId) ?? null) !== null;
  }

  private hello(peer: LedgerBridge, route: PeerPath, timeoutMs: number): Promise<string> {
    const channel = route.channel;
    const key = JSON.stringify([peer.bridgeId, peer.endpoint.id, channel, timeoutMs, route.patient === true]);
    const pending = this.handshakes.get(key);
    if (pending) return pending;
    const handshake = (async () => {
      const challenge = gzipHandshakeToken(randomUUID());
      const messageId = randomUUID();
      const packet = await this.security.sealToPeer(peer, 'hello', { type: 'hello', challenge }, channel, messageId, null);
      const answer = await route.send(packet, timeoutMs);
      const welcome = welcomeSchema(challenge).parse(await this.security.openFromPeer(peer, answer, 'welcome', channel));
      this.epochs.set(peer.bridgeId, welcome.receiverEpoch);
      return welcome.receiverEpoch;
    })().finally(() => { this.handshakes.delete(key); });
    this.handshakes.set(key, handshake);
    return handshake;
  }

  private async exchange(peer: LedgerBridge, route: PeerPath, epoch: string, method: PeerHttpMethod, path: string, body: unknown,
    timeoutMs: number): Promise<{ status: number; body: ApplicationJson }> {
    const channel = route.channel;
    const requestId = randomUUID();
    const data: { [key: string]: ApplicationJson } = { timeoutMs };
    if (body !== undefined) data.body = applicationJson(body);
    const application = { type: 'application', route: { kind: 'http', requestId, method, path }, data, mcp: null };
    const packet = await this.security.sealToPeer(peer, 'application', application, channel, requestId, epoch,
      path === TRANSFER_WIRE || path === PORT_FORWARD_WIRE ? TRANSFER_REQUEST_TTL_MS : undefined);
    const answer = await route.send(packet, timeoutMs + ANSWER_SLACK_MS);
    const response = responseSchema(requestId).parse(await this.security.openFromPeer(peer, answer, 'application', channel));
    const result = response.data;
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new PeerTargetError(502, 'Invalid answer from peer bridge');
    const record = result as Record<string, unknown>;
    // A command-shaped refusal (e.g. the peer is still starting) instead of an HTTP answer.
    if (typeof record.status !== 'number') {
      const inner = record.response as Record<string, unknown> | undefined;
      const message = inner && typeof inner.error === 'string' ? inner.error : 'Invalid answer from peer bridge';
      return { status: 503, body: { error: message, code: 'peer_unavailable' } };
    }
    return { status: record.status, body: applicationJson(record.body ?? null) };
  }
}
