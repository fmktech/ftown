import { Centrifuge } from 'centrifuge';
import { BridgeSecurityService, applicationJson } from './security/bridge/security.js';
import { accountChannel, sessionChannel } from './security/ledger/channels.js';
import { parseHeadAnnouncement, type HeadAnnouncement } from './security/ledger/announce.js';
import { executeSecurePacket } from './security/bridge/execute.js';
import type { SecureExecutionObserver } from './security/bridge/execution-observer.js';
import { scopedUpdateObserver } from './update-effects.js';
import type { ApplicationJson, SecureEnvelope, VerifiedApplication } from './security/protocol.js';
import WebSocket from 'ws';
import { createOutboundPipeline } from './outbound-pipeline.js';
import { BridgeSecurityError } from './security/bridge/errors.js';
import { COMMAND_REJECTED_WARNING, describeError, isPermanentPublicationError } from './outbound-pipeline-types.js';
import type { OutboundPacket } from './outbound-pipeline-types.js';

import type { Subscription, PublicationContext } from 'centrifuge';
import { hostname } from 'node:os';

import type { Command, CommandResponse, Session, BridgePresenceInfo } from './types.js';
import type { BoardSnapshot } from './coordination/contract-c.js';
import { toDashboardWireSession } from './session-wire.js';
import {
  isSignalMessage,
  isWatchMessage,
  type DirectCommandMessage,
  type SignalMessage,
} from './direct-transport/contract.js';

type TerminalInputHandler = (sessionId: string, data: string) => void;
type TerminalResizeHandler = (sessionId: string, cols: number, rows: number) => void;
type TerminalInitHandler = (sessionId: string) => void;

type CommandHandler = (command: Command) => void;
type DirectCommandHandler = (msg: DirectCommandMessage) => void;

const MAX_PUBLISH_BYTES = 300_000;

export type LedgerMessage =
  | { type: 'ledger'; ledger: unknown }
  | { type: 'ledger_head'; head: string; revision: number }
  /** A member's signed head announcement (CONTRACT §13), shape-checked only: the receiver verifies it against its trusted checkpoint. */
  | { type: 'head_announcement'; announcement: HeadAnnouncement };

/** Strict shape check for `bridges:ledger` publications; anything else is ignored. A `ledger_head` with exactly {type, head, revision} is
 *  the unsigned notice; any other `ledger_head` must be a well-formed signed announcement (parseHeadAnnouncement). */
export function parseLedgerMessage(data: unknown): LedgerMessage | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const keys = Object.keys(record);
  if (record.type === 'ledger') {
    if (keys.length !== 2 || !keys.includes('ledger') || record.ledger === undefined || record.ledger === null) return null;
    return { type: 'ledger', ledger: record.ledger };
  }
  if (record.type === 'ledger_head') {
    if (keys.length !== 3) {
      const announcement = parseHeadAnnouncement(record);
      return announcement === null ? null : { type: 'head_announcement', announcement };
    }
    if (!keys.includes('head') || !keys.includes('revision')) return null;
    const { head, revision } = record;
    if (typeof head !== 'string' || head.length === 0) return null;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
    return { type: 'ledger_head', head, revision };
  }
  return null;
}

/**
 * Fail-closed publisher-identity check for inbound client publications on a
 * user-limited channel `ch#{owner}`.
 *
 * Threat: Centrifugo's `allow_user_limited_channels` gates SUBSCRIBE only, not
 * PUBLISH; with `allow_publish_for_client:true` any authenticated user can
 * PUBLISH to another user's `commands:rpc#{owner}` / `terminal-input:{sid}#{owner}`.
 * The bridge executes commands and applies keystrokes from those channels, so an
 * attacker's publish would be cross-tenant RCE / keystroke injection.
 *
 * Defense: Centrifugo attaches the PUBLISHER's authenticated identity to every
 * client publication as `ctx.info.user` (ClientInfo.user). The bridge and the
 * owner's UI both connect with token `sub == owner`, so their legitimate
 * publishes carry `info.user == owner`. We accept ONLY those and drop everything
 * else — a mismatched publisher, and (fail-closed) any publication whose info is
 * missing/empty (e.g. a server-API publish with no client context, or an empty
 * anonymous user). `owner` is always a non-empty account id, so the empty-string
 * anonymous user can never match.
 */
function isOwnerPublication(ctx: PublicationContext, owner: string): boolean {
  return owner.length > 0 && ctx.info?.user === owner;
}

function byteLen(str: string): number {
  return Buffer.byteLength(str, 'utf8');
}

function truncateData(data: Record<string, unknown>): Record<string, unknown> {
  const json = JSON.stringify(data);
  if (byteLen(json) <= MAX_PUBLISH_BYTES) return data;

  if (typeof data.data === 'string') {
    const overhead = byteLen(JSON.stringify({ ...data, data: '' }));
    const maxDataBytes = MAX_PUBLISH_BYTES - overhead - 100;
    let truncated = data.data;
    while (byteLen(truncated) > maxDataBytes) {
      truncated = truncated.slice(0, Math.floor(truncated.length * (maxDataBytes / byteLen(truncated))));
    }
    return { ...data, data: truncated + '\n[truncated]' };
  }

  if (typeof data.data === 'object' && data.data !== null) {
    const innerJson = JSON.stringify(data.data);
    if (byteLen(innerJson) > MAX_PUBLISH_BYTES) {
      return { ...data, data: { _truncated: true, _preview: innerJson.slice(0, 2000) } };
    }
  }

  return data;
}

export class CentrifugoClient {
  private readonly client: Centrifuge;
  private readonly subscriptions: Map<string, Subscription> = new Map();
  private readonly onReconnect?: () => void | Promise<void>;
  private readonly isSessionRetired?: (sessionId: string) => boolean;
  private hasConnected = false;
  private security: BridgeSecurityService | null = null;
  private readonly outbound = createOutboundPipeline({ logger: console });
  private inbound: Promise<void> = Promise.resolve();
  private readonly terminalInbound = new Map<string, Promise<void>>();
  private secureCommandSubscription: Subscription | null = null;
  private secureCommandReady = false;
  /** Channel of the current secure commands subscription (the account's commands:rpc), or null before subscribeSecureCommands. */
  private secureCommandChannel: string | null = null;
  /** Cross-bridge control: our outstanding requests to peer bridges, by request message id, with the peer endpoint expected to answer. */
  private readonly peerPending = new Map<string, { senderId: string; resolve: (packet: SecureEnvelope) => void; reject: (error: Error) => void }>();
  private readonly shutdown = new AbortController();
  /** One coalesced reconciliation per account, independent of mutation acknowledgements. */
  private readonly sessionReconciliations = new Map<string, {
    bridgeId: string; revision: number; attempts: number; running: boolean; blocked: boolean;
    timer?: ReturnType<typeof setTimeout>;
  }>();

  setSecurity(security: BridgeSecurityService): void { this.security = security; }
  private readonly disabled: boolean;
  private readonly localListeners = new Set<(channel: string, data: unknown) => void>();
  private readonly onLedgerMessage?: (message: LedgerMessage) => void;
  private readonly onLedgerSubscribed?: () => void;

  constructor(
    url: string,
    token: string,
    getToken: () => Promise<string>,
    opts?: { onReconnect?: () => void | Promise<void>; disabled?: boolean; isSessionRetired?: (sessionId: string) => boolean; onLedgerMessage?: (message: LedgerMessage) => void; onLedgerSubscribed?: () => void },
  ) {
    this.onReconnect = opts?.onReconnect;
    this.isSessionRetired = opts?.isSessionRetired;
    this.disabled = opts?.disabled ?? false;
    this.onLedgerMessage = opts?.onLedgerMessage;
    this.onLedgerSubscribed = opts?.onLedgerSubscribed;
    this.client = new Centrifuge(url, {
      token,
      getToken,
      websocket: WebSocket,
      // Server sends an app-level ping every ping_interval (10s in
      // centrifugo/config.json). centrifuge-js treats the connection as dead if
      // no server ping arrives within maxServerPingDelay of the previous one.
      // The library default (10s) leaves ZERO slack: a single inbound-backlog
      // stall (e.g. a websocket_compression + reconnect re-sync storm delaying
      // the ping frame past 10s) trips a false "no ping" disconnect and starts
      // the reconnect flapping. 20s = one full ping_interval of tolerance, so a
      // ping must be missed entirely (not merely delayed) before we reconnect.
      maxServerPingDelay: 20_000,
    });

    this.client.on('connecting', (ctx) => {
      this.invalidateSecureCommands();
      console.log(`[Centrifugo] Connecting: ${ctx.reason}`);
    });

    this.client.on('connected', (ctx) => {
      console.log(`[Centrifugo] Connected to ${ctx.transport}`);
      for (const [userId, pending] of this.sessionReconciliations) {
        pending.blocked = false;
        pending.attempts = 0;
        this.scheduleSessionReconciliation(userId);
      }
      // First 'connected' is the initial connect (startup resurrection already
      // publishes the sessions). Every later 'connected' is a reconnect after a
      // transport drop — re-sync so the UI, which does not re-fetch on its own,
      // recovers instead of showing a stale/empty list.
      if (this.hasConnected) void this.runOnReconnect();
      this.hasConnected = true;
    });

    this.client.on('disconnected', (ctx) => {
      this.invalidateSecureCommands();
      console.log(`[Centrifugo] Disconnected: code=${ctx.code} reason=${ctx.reason}`);
      if (!this.disabled && ctx.code === 3) {
        console.log(`[Centrifugo] Reconnecting after message size limit disconnect...`);
        setTimeout(() => this.connect(), 1000);
      }
    });

    this.client.on('error', (ctx) => {
      console.error(`[Centrifugo] Error:`, ctx.error);
    });
  }

  /** Observe bridge publications without depending on the cloud transport. */
  onLocalPublication(listener: (channel: string, data: unknown) => void): () => void {
    this.localListeners.add(listener);
    return () => { this.localListeners.delete(listener); };
  }

  private publish(channel: string, data: Record<string, unknown>, waitForDelivery = false): Promise<void> {
    for (const listener of this.localListeners) {
      try {
        listener(channel, data);
      } catch (err) {
        console.error('[Centrifugo] Local publication listener failed:', err);
      }
    }
    // Account subscribers read ordinary publications from the owner's direct event feed.
    if (this.security?.options?.ledger && !(channel.startsWith('commands:rpc#')
      && ['webrtc_offer', 'webrtc_answer', 'webrtc_ice', 'webrtc_close'].includes(String(data.type)))) return Promise.resolve();
    // Mutations have already committed to the local store. Cloud delivery must
    // not delay their acknowledgement or make a successful mutation look failed.
    // Disconnected updates are reconciled by the existing reconnect snapshot.
    if (!this.disabled && this.client.state === 'connected' && this.security) {
      const security = this.security;
      let resolveDelivery: (() => void) | undefined;
      let rejectDelivery: ((error: unknown) => void) | undefined;
      const delivery = waitForDelivery ? new Promise<void>((resolve, reject) => { resolveDelivery = resolve; rejectDelivery = reject; }) : undefined;
      const accepted = this.outbound.enqueue({
        label: `${channel.split(':')[0]}/${typeof data.type === 'string' ? data.type : 'unknown'}`,
        prepare: async () => {
          const packets = await security.sealPublication(channel, { type: 'application', route: { kind: 'publication' },
            data: applicationJson(data), mcp: null });
          const out: OutboundPacket[] = [];
          for (const packet of packets) {
            if (packet.type !== 'ftown_encrypted') continue;
            const recipientId = packet.recipientId;
            out.push({
              bytes: Buffer.byteLength(JSON.stringify(packet)),
              // Egress check: the packet was sealed from one policy snapshot and may have waited for in-flight room since. Its
              // recipient is re-read from the policy immediately before the packet is handed to the relay. If it is no longer an
              // approved reader (revoked, expired, lost read) or the policy cannot be read, this packet is not published and the
              // rejection is recorded by the pipeline; the other recipients' packets are unaffected. Policy reads resolve in call
              // order, so send order is kept.
              // Known residual window, unchanged here: while the relay client is reconnecting, centrifuge-js parks the publish (up
              // to its 5 s timeout) and sends it on reconnect without another check. Rejecting while disconnected would close it,
              // but would drop events that are delivered today, so it is deliberately left as it is.
              send: () => security.policy.principal(recipientId).then(principal => {
                if (!principal.permissions.includes('read')) throw new BridgeSecurityError('permission_denied');
                return this.client.publish(channel, packet);
              }).then(() => undefined),
            });
          }
          return out;
        },
        ...(waitForDelivery ? { onSettled: (error?: unknown) => error === undefined ? resolveDelivery?.() : rejectDelivery?.(error) } : {}),
      });
      // enqueue settles rejected jobs too, so its delivery promise is always observed.
      if (!accepted && !delivery) return Promise.resolve();
      if (delivery) return delivery;
      return Promise.resolve();
    }
    if (waitForDelivery && !this.disabled) return Promise.reject(new Error('Centrifugo is disconnected'));
    return Promise.resolve();
  }

  private async runOnReconnect(): Promise<void> {
    if (!this.onReconnect) return;
    try {
      await this.onReconnect();
    } catch (err) {
      console.error('[Centrifugo] onReconnect handler failed:', err);
    }
  }

  connect(): void {
    if (this.disabled || this.shutdown.signal.aborted) return;
    this.client.connect();
  }

  // The commands channel has no history. An answer missed across resubscription cannot be recovered.
  private invalidateSecureCommands(): void {
    this.secureCommandReady = false;
    for (const pending of this.peerPending.values()) pending.reject(new BridgeSecurityError('bridge_offline'));
  }

  disconnect(): void {
    this.shutdown.abort();
    this.secureCommandChannel = null;
    this.invalidateSecureCommands();
    for (const pending of this.sessionReconciliations.values()) clearTimeout(pending.timer);
    this.sessionReconciliations.clear();
    for (const [channel, sub] of this.subscriptions) {
      sub.unsubscribe();
      this.subscriptions.delete(channel);
    }
    this.secureCommandSubscription = null;
    this.client.disconnect();
  }

  // The bridge only PUBLISHES session updates (see publishSessionUpdate); it has
  // no publication handler for `sessions:updates#{userId}` — the UI is the sole
  // consumer. The `sessions` namespace has `allow_publish_for_client: true`
  // (centrifugo/config.json), so publishing needs no subscription. The old
  // subscribe here served only to satisfy a permission the config already
  // grants, at the cost of Centrifugo echoing every one of our own publications
  // back over the wire — dead inbound traffic that, during a reconnect re-sync
  // storm, delayed the app-level ping and tripped false "no ping" reconnects.
  // Removed. Kept as a no-op so the integrator's call site (index.ts) is
  // unaffected — this file does not own index.ts.
  subscribeToSessions(_userId: string): void {
    // intentionally empty — publish-only channel, no subscription needed.
  }

  async publishSessionUpdate(userId: string, session: Session): Promise<void> {
    // An exit handler or reconnect snapshot can still hold a record after deletion.
    if ((session.status as string) !== 'removed' && this.isSessionRetired?.(session.id)) return;
    const channel = accountChannel('sessions:updates', userId);
    // State has already committed. Observe delivery without delaying CRUD or
    // turning a relay failure into a failed mutation. A failed delta instead
    // requests one authoritative read for the account, with capped backoff.
    void this.publish(channel, {
        type: 'session_update',
        session: toDashboardWireSession(session),
        timestamp: new Date().toISOString(),
      }, true).catch(error => this.requireSessionReconciliation(userId, session.bridgeId, error));
  }

  async publishSessionSnapshotRequired(userId: string, bridgeId: string): Promise<void> {
    try { await this.sendSessionSnapshotRequired(userId, bridgeId); }
    catch (error) { this.requireSessionReconciliation(userId, bridgeId, error); }
  }

  private sendSessionSnapshotRequired(userId: string, bridgeId: string): Promise<void> {
    return this.publish(accountChannel('sessions:updates', userId), {
      type: 'session_snapshot_required', bridgeId, timestamp: new Date().toISOString(),
    }, true);
  }

  private requireSessionReconciliation(userId: string, bridgeId: string, error: unknown): void {
    if (this.disabled) return;
    const pending = this.sessionReconciliations.get(userId) ?? {
      bridgeId, revision: 0, attempts: 0, running: false, blocked: false,
    };
    pending.revision += 1;
    pending.blocked = isPermanentPublicationError(error);
    this.sessionReconciliations.set(userId, pending);
    this.scheduleSessionReconciliation(userId);
  }

  private scheduleSessionReconciliation(userId: string): void {
    const pending = this.sessionReconciliations.get(userId);
    if (!pending || pending.timer || pending.running || pending.blocked || this.client.state !== 'connected') return;
    pending.timer = setTimeout(() => {
      delete pending.timer;
      if (this.client.state !== 'connected') return;
      pending.running = true;
      const revision = pending.revision;
      void this.sendSessionSnapshotRequired(userId, pending.bridgeId).then(() => {
        if (this.sessionReconciliations.get(userId) === pending && pending.revision === revision) this.sessionReconciliations.delete(userId);
        pending.attempts = 0;
      }, (error: unknown) => {
        pending.attempts += 1;
        pending.blocked = isPermanentPublicationError(error);
      }).finally(() => {
        pending.running = false;
        this.scheduleSessionReconciliation(userId);
      });
    }, Math.min(30_000, 1000 * 2 ** Math.min(pending.attempts, 5)));
    pending.timer.unref?.();
  }

  /** 300 kB plaintext leaves room for HPKE/base64 and headers under the 450 kB envelope cap. */
  async publishSessionBoard(userId: string, bridgeId: string, rootId: string, snapshot: BoardSnapshot): Promise<void> {
    const payload = { type: 'session_board_snapshot', bridgeId, rootId, snapshot };
    const data = byteLen(JSON.stringify(payload)) <= MAX_PUBLISH_BYTES
      ? payload : { type: 'session_board_changed', bridgeId, rootId };
    await this.publish(accountChannel('session-board:updates', userId), data, true);
  }

  async publishTerminalData(userId: string, sessionId: string, data: string): Promise<void> {
    const channel = sessionChannel('terminal', sessionId, userId);
    // The bridge only PUBLISHES terminal output; the UI is the sole subscriber.
    // The `terminal` namespace has `allow_publish_for_client: true`
    // (centrifugo/config.json), so client publishing needs no subscription. The
    // old subscribe-before-publish here existed only to satisfy a permission the
    // config already grants — and it was the worst offender for the reconnect
    // flapping: subscribing to our OWN high-volume output channel made Centrifugo
    // echo every keystroke of terminal output straight back to the bridge (dead
    // inbound traffic, no handler), and `terminal` has `force_recovery: true`
    // with a 10000-entry history, so each reconnect replayed that backlog and
    // starved the app-level ping. Removed — we publish directly.
    try {
      for (let offset = 0; offset < data.length; offset += 60000) await this.publish(channel, { type: 'output', data: data.slice(offset, offset + 60000) });
    } catch (err) {
      console.error(`[Centrifugo] Failed to publish terminal data to ${channel}:`, err);
    }
  }

  subscribeToTerminalInput(
    userId: string,
    sessionId: string,
    onInput: TerminalInputHandler,
    onResize: TerminalResizeHandler,
    onInit?: TerminalInitHandler,
  ): void {
    if (this.disabled || this.security?.options?.ledger) return;
    const channel = sessionChannel('terminal-input', sessionId, userId);
    if (this.subscriptions.has(channel)) {
      return;
    }

    const sub = this.client.newSubscription(channel);

    sub.on('publication', (ctx: PublicationContext) => {
      // Fail-closed: only the channel owner (info.user == userId) may drive this
      // terminal. Drop keystroke/resize/init from any other publisher — see
      // isOwnerPublication for the cross-user-publish threat.
      if (!isOwnerPublication(ctx, userId)) {
        console.warn(
          `[Centrifugo] Dropped foreign publication on ${channel} from user="${ctx.info?.user ?? ''}"`,
        );
        return;
      }
      if (!this.security || ctx.data?.type !== 'ftown_encrypted' || ctx.data.recipientId !== this.security.endpoint.id) return;
      const security = this.security;
      const terminalRun = (this.terminalInbound.get(channel) ?? Promise.resolve()).then(async () => {
        const verified = await security.acceptApplication(ctx.data, { transport: 'cloud', channel, bridgeId: security.bridgeId, pairId: null });
        if (verified.application.route.kind !== 'terminal' || verified.application.route.sessionId !== sessionId) return;
        await security.revalidate(verified.principal);
        const msg = verified.application.data as { kind: string; data?: string; cols?: number; rows?: number };
        if (msg.kind === 'input' && typeof msg.data === 'string') onInput(sessionId, msg.data);
        if (msg.kind === 'resize' && Number.isInteger(msg.cols) && Number.isInteger(msg.rows)) onResize(sessionId, msg.cols!, msg.rows!);
        if (msg.kind === 'init') onInit?.(sessionId);
      }).catch(() => { console.warn('[Centrifugo] Encrypted terminal input rejected'); });
      this.terminalInbound.set(channel, terminalRun);
    });

    sub.subscribe();
    this.subscriptions.set(channel, sub);
  }

  /** Plaintext command adapter is deliberately retired. */
  subscribeToCommands(_userId: string, _handler: CommandHandler, _onDirectCommand?: DirectCommandHandler): void {
    console.warn('[Centrifugo] Plaintext command subscriptions are disabled');
  }

  subscribeSecureCommands(userId: string, dispatch: (message: VerifiedApplication) => Promise<ApplicationJson>, observer?: SecureExecutionObserver): void {
    if (this.disabled) return;
    const channel = accountChannel('commands:rpc', userId);
    const existing = this.subscriptions.get(channel);
    this.secureCommandSubscription = null;
    this.invalidateSecureCommands();
    if (existing) { existing.unsubscribe(); this.client.removeSubscription(existing); }
    const sub = this.client.newSubscription(channel);
    this.secureCommandSubscription = sub;
    this.secureCommandChannel = channel;
    sub.on('subscribed', () => { if (this.secureCommandSubscription === sub && this.client.state === 'connected') this.secureCommandReady = true; });
    const unavailable = () => { if (this.secureCommandSubscription === sub) this.invalidateSecureCommands(); };
    sub.on('subscribing', unavailable);
    sub.on('unsubscribed', unavailable);
    sub.on('publication', (ctx: PublicationContext) => {
      if (!isOwnerPublication(ctx, userId) || !this.security) return;
      const packet = ctx.data as SecureEnvelope;
      if (!packet || !['ftown_encrypted', 'ftown_enrollment'].includes(packet.type)) return;
      const envelope = packet.type === 'ftown_encrypted' ? packet : (ctx.data as { envelope?: SecureEnvelope }).envelope;
      if (envelope?.recipientId !== this.security.endpoint.id) return;
      // A peer bridge answering one of our cross-bridge requests: hand it to the waiting request, never execute it.
      if (packet.type === 'ftown_encrypted') {
        const pending = this.peerPending.get(packet.messageId);
        if (pending) {
          if (pending.senderId === packet.senderId) { this.peerPending.delete(packet.messageId); pending.resolve(packet); }
          return;
        }
      }
      const security = this.security;
      const scoped = scopedUpdateObserver(observer);
      void (async () => {
        try {
        const response = await executeSecurePacket(security, ctx.data, { transport: 'cloud', channel, bridgeId: security.bridgeId, pairId: null }, dispatch, accept => {
          const accepted = this.inbound.then(accept);
          this.inbound = accepted.then(() => undefined, () => undefined);
          return accepted;
        }, scoped);
        await this.client.publish(channel, response);
        if (envelope) scoped?.delivered(envelope.messageId);
        } catch (error) { if (envelope) scoped?.failed(envelope.messageId); throw error; }
      })().catch((error: unknown) => { console.warn(`${COMMAND_REJECTED_WARNING}: ${describeError(error)}`); });
    });
    sub.subscribe(); this.subscriptions.set(channel, sub);
  }

  /** The relay channel cross-bridge requests travel on (the account's commands:rpc), or null while relay commands are unavailable. */
  peerChannel(): string | null {
    return this.disabled ? null : this.secureCommandChannel;
  }

  /**
   * Cross-bridge control: publishes one sealed request to a peer bridge on the account's commands:rpc channel and resolves with the
   * peer's sealed answer (same message id, sent by `peerEndpointId`). Rejects on timeout or when relay commands are unavailable.
   */
  async peerExchange(packet: SecureEnvelope, peerEndpointId: string, timeoutMs: number): Promise<SecureEnvelope> {
    const channel = this.peerChannel();
    if (!channel || packet.channel !== channel) throw new BridgeSecurityError('bridge_offline');
    await this.waitUntilSecureCommandsReady(Math.min(timeoutMs, 10000)).catch(() => { throw new BridgeSecurityError('bridge_offline'); });
    if (this.peerChannel() !== channel || !this.secureCommandReady) throw new BridgeSecurityError('bridge_offline');
    if (this.peerPending.has(packet.messageId) || this.peerPending.size >= 256) throw new BridgeSecurityError('capacity_exceeded');
    return new Promise<SecureEnvelope>((resolve, reject) => {
      const fail = (error: Error) => {
        clearTimeout(timer);
        if (this.peerPending.get(packet.messageId)?.reject === fail) this.peerPending.delete(packet.messageId);
        reject(error);
      };
      const timer = setTimeout(() => fail(new BridgeSecurityError('bridge_offline')), timeoutMs);
      this.peerPending.set(packet.messageId, { senderId: peerEndpointId, resolve: answer => { clearTimeout(timer); resolve(answer); }, reject: fail });
      this.client.publish(channel, packet).catch((error: unknown) => fail(error instanceof Error ? error : new Error(String(error))));
    });
  }

  /** Wait for the current secure commands subscription on the current connection. */
  waitUntilSecureCommandsReady(timeoutMs: number): Promise<void> {
    const sub = this.secureCommandSubscription;
    if (this.client.state !== 'connected') this.secureCommandReady = false;
    if (this.shutdown.signal.aborted || this.disabled || !sub || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new Error('Secure commands unavailable'));
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (error?: Error) => {
        if (done) return; done = true; clearTimeout(timer);
        this.shutdown.signal.removeEventListener('abort', disconnected);
        this.client.off('connected', check); this.client.off('disconnected', disconnected);
        sub.off('subscribed', check); sub.off('unsubscribed', disconnected);
        error ? reject(error) : resolve();
      };
      const check = () => {
        if (this.secureCommandSubscription !== sub) return finish(new Error('Secure commands subscription changed'));
        if (this.client.state === 'connected' && this.secureCommandReady && sub.state === 'subscribed') finish();
      };
      const disconnected = () => finish(new Error('Secure commands disconnected'));
      const timer = setTimeout(() => finish(new Error('Secure commands readiness timed out')), timeoutMs);
      this.shutdown.signal.addEventListener('abort', disconnected);
      this.client.on('connected', check); this.client.on('disconnected', disconnected);
      sub.on('subscribed', check); sub.on('unsubscribed', disconnected);
      check();
    });
  }

  // The loopback rung advert (localPort/localNonce) rides the connection JWT's
  // `info` claim, not subscription data — Centrifugo ignores subscribe data
  // without a subscribe proxy; presence exposes conn_info only.
  joinBridgesChannel(userId: string, bridgeId: string): void {
    if (this.disabled) return;
    const channel = accountChannel('bridges:presence', userId);

    const presenceInfo: BridgePresenceInfo = {
      bridgeId,
      hostname: hostname(),
      connectedAt: new Date().toISOString(),
    };

    const sub = this.client.newSubscription(channel, {
      data: presenceInfo,
    });

    sub.on('subscribed', () => {
      console.log(`[Centrifugo] Joined bridges channel as ${bridgeId} (${presenceInfo.hostname})`);
    });

    sub.on('error', (ctx) => {
      console.error(`[Centrifugo] Bridges channel error:`, ctx.error);
    });

    sub.subscribe();
    this.subscriptions.set(channel, sub);
    if (this.onLedgerMessage) this.joinLedgerChannel(userId, this.onLedgerMessage);
  }

  // Raw subscription: ledger messages are self-authenticating (the receiver
  // verifies the ledger from genesis), so this bypasses the secure-envelope
  // path. Only the owner's own clients may publish; anything malformed is dropped.
  private joinLedgerChannel(userId: string, onMessage: (message: LedgerMessage) => void): void {
    const channel = accountChannel('bridges:ledger', userId);
    const existing = this.subscriptions.get(channel);
    if (existing) { existing.unsubscribe(); this.client.removeSubscription(existing); }
    const sub = this.client.newSubscription(channel);
    // Every (re)subscribe may follow missed ledger messages (e.g. a revocation), so re-read.
    sub.on('subscribed', () => {
      try { this.onLedgerSubscribed?.(); } catch (err) { console.error('[Centrifugo] Ledger subscribed handler failed:', err); }
    });
    sub.on('publication', (ctx) => {
      if (!isOwnerPublication(ctx, userId)) return;
      const message = parseLedgerMessage(ctx.data);
      if (!message) return;
      try { onMessage(message); } catch (err) { console.error('[Centrifugo] Ledger message handler failed:', err); }
    });
    sub.on('error', (ctx) => {
      console.error(`[Centrifugo] Ledger channel error:`, ctx.error);
    });
    sub.subscribe();
    this.subscriptions.set(channel, sub);
  }

  /**
   * Publishes this bridge's signed head announcement on the account's ledger channel, as a raw (self-authenticating) publication on the
   * connection that holds the ledger subscription. Rejects unless that subscription is subscribed on a connected client, or when the value is
   * not a well-formed announcement of `userId`'s account. Not mirrored to local publication listeners.
   */
  async publishLedgerAnnouncement(userId: string, announcement: HeadAnnouncement): Promise<void> {
    const channel = accountChannel('bridges:ledger', userId);
    const sub = this.subscriptions.get(channel);
    if (this.disabled || !sub || sub.state !== 'subscribed' || this.client.state !== 'connected') throw new Error('Ledger channel not subscribed');
    const parsed = parseHeadAnnouncement(announcement);
    if (parsed === null || parsed.accountId !== userId) throw new Error('Invalid head announcement');
    await this.client.publish(channel, parsed);
  }

  async publishTerminalScreen(userId: string, sessionId: string, raw: string): Promise<void> {
    const channel = sessionChannel('terminal', sessionId, userId);
    try {
      await this.publish(channel, { type: 'screen_dump', raw: raw.slice(0, 60000), timestamp: new Date().toISOString() });
      for (let offset = 60000; offset < raw.length; offset += 60000) await this.publish(channel, { type: 'output', data: raw.slice(offset, offset + 60000) });
    } catch (err) {
      console.error(`[Centrifugo] Failed to publish terminal screen to ${channel}:`, err);
    }
  }

  async publishHookEvent(userId: string, sessionId: string, event: Record<string, unknown>): Promise<void> {
    const channel = sessionChannel('events', sessionId, userId);
    // The events namespace permits client publishing without subscribing.
    // Waiting for a subscription here deadlocks local hooks during cloud loss.
    try {
      await this.publish(channel, truncateData(event));
    } catch (err) {
      console.error(`[Centrifugo] Failed to publish hook event to ${channel}:`, err);
    }
  }

  /** Publishes a bridge-originated WebRTC signaling message on the commands channel. */
  async publishSignal(userId: string, msg: SignalMessage): Promise<void> {
    const channel = accountChannel('commands:rpc', userId);
    try {
      await this.publish(channel, msg as unknown as Record<string, unknown>);
    } catch (err) {
      console.error(`[Centrifugo] Failed to publish signal to ${channel}:`, err);
    }
  }

  async publishCommandResponse(userId: string, response: CommandResponse): Promise<void> {
    const channel = accountChannel('commands:rpc', userId);
    try {
      await this.publish(channel, truncateData({
        type: 'command_response',
        response: response as unknown as Record<string, unknown>,
        timestamp: new Date().toISOString(),
      }));
    } catch (err) {
      console.error(`[Centrifugo] Failed to publish command response to ${channel}:`, err);
      throw err;
    }
  }
}
