import { activeWriter, leaseOrdering, transaction, type WorkspaceMember, type WorkspaceSnapshot } from './authority.js';
import { openRendezvousDescription, sealRendezvousDescription, workspaceRendezvousCryptoAvailable, type RendezvousDescription } from './rendezvous-crypto.js';
import { BrokerCooldownError } from './pq/broker-gate.js';
import { RendezvousBroker, RendezvousBrokerError, waitForRendezvous, type BrokerIdentity } from './rendezvous-client.js';
import { loadWorkspaceRendezvousKey } from './device.js';
import { createSignalRelay, type SignalRelay, type SignalTopic } from './bridge-signal-relay.js';
import { MembershipRenewal } from './membership-renewal.js';
import {
  exactRecord, newSignalId, parseSignal, rendezvousAddress, rendezvousAuthority, rendezvousCapabilityDigest, rendezvousNamespace,
  sharedDelay, signalId, SIGNAL_TTL_MS, type SignalFrame, type SignalReceipt,
} from './rendezvous-wire.js';

const MAX_INBOUND = 8;
const MAX_REPLAY_CACHE = 128;
const MAX_PENDING_DIALS = 16;
const MAX_PARALLEL_INTRODUCERS = 2;
const INTRODUCTION_TIMEOUT_MS = 5_000;
const DIAL_TIMEOUT_MS = 16_000;
/** Mailbox polling while some unlinked bridge can only reach this one through the broker. */
export const PRESENCE_POLL_MS = 3_000;
/** How long the mailbox is polled at that rate for the same unreachable peers before the interval starts to double. */
const PRESENCE_URGENT_MS = 60_000;
const PRESENCE_MAX_POLL_MS = 30 * 60_000;
const GRANT_RETRY_MS = 5_000;
/**
 * Removals from before this process started are repeated in case the broker lost them, but nothing waits for them. The broker
 * takes 90 grants a minute: at most 30 of these a minute, and none while 60 requests of any kind went out in the last minute.
 */
const REPEAT_SPACING_MS = 2_000;
const REPEAT_BUSY_REQUESTS = 60;
const ANSWER_POLL_MS = 2_000;
/** How long a dial waits for a relay answer before also posting the offer to the broker mailbox. */
const RELAY_ANSWER_MS = 4_000;
/** How long a dial waits for a relay connection that is still being set up. */
const RELAY_READY_MS = 3_000;

interface LocalIdentity { privateKey: string; publicKey: string; secret?: string; digest?: string }
type SignalPath = 'introduction' | 'broker';

export type Introduction = { type: 'introduce' | 'deliver'; offer: SignalFrame };
interface Options {
  dataDir: string;
  snapshot(): WorkspaceSnapshot;
  memberId: string;
  signingKey: string;
  /** Required to suppress all public network discovery, with an optional private peer introduction path. */
  localOnly: boolean;
  brokerOrigin?: string;
  /** Permit receiving remote-initiated dials and renewing this writer's broker grants while idle. */
  presence?: boolean;
  accept(memberId: string, offer: RendezvousDescription, publicIce: boolean): Promise<{ sdp: string }>;
  /** Endpoint ids of currently authenticated direct bridge links. */
  linked(): string[];
  introduce(viaEndpointId: string, message: Introduction, signal: AbortSignal): Promise<unknown>;
  /** Replaces the relay used for bridge-to-bridge signals; null disables it. */
  signalRelay?: ((onFrame: (frame: SignalFrame, peer: string, topic?: SignalTopic) => void) => SignalRelay) | null;
}

export interface RendezvousContext {
  roster: WorkspaceSnapshot;
  self: WorkspaceMember;
  address: string;
  identity: LocalIdentity;
  brokerIdentity: BrokerIdentity | null;
}

interface Pending {
  offer: SignalFrame;
  peerId: string;
  pairId: string;
  resolve(sdp: string): void;
  reject(error: Error): void;
}

function matchesAnswer(frame: SignalFrame, offer: SignalFrame): boolean {
  return frame.type === 'answer' && frame.from === offer.to && frame.to === offer.from && frame.id === offer.id && frame.expiresAt === offer.expiresAt;
}

export class WorkspaceRendezvous {
  private readonly stop = new AbortController();
  private readonly broker?: RendezvousBroker;
  private readonly pending = new Map<string, Pending>();
  private readonly handled = new Map<string, { offer: SignalFrame; result: Promise<SignalFrame | null> }>();
  private readonly introductions = new Map<string, number>();
  private answerPolling = false;
  private presenceStarted = false;
  private activeInbound = 0;
  private activeDials = 0;
  private grantSync?: Promise<void>;
  private refreshRequested = false;
  private syncedState?: string;
  private grantRetryAt = 0;
  private grantRetryMs = GRANT_RETRY_MS;
  private grantRetryState = '';
  private readonly synced = new Map<string, number>();
  /** Members already removed at the first grant update of this process. */
  private removedBefore?: ReadonlySet<string>;
  private repeating = false;
  private readonly relay?: SignalRelay;
  private readonly renewal?: MembershipRenewal;

  constructor(private readonly options: Options) {
    if (workspaceRendezvousCryptoAvailable() && !options.localOnly && options.brokerOrigin) {
      try { this.broker = new RendezvousBroker(options.brokerOrigin); }
      catch { /* An unavailable broker cannot prevent local bridge startup. */ }
    }
    if (this.broker && options.signalRelay !== null) {
      const onFrame = (frame: SignalFrame, _peer: string, topic: SignalTopic = 'rendezvous-signal') => {
        const handled = topic === 'workspace-membership' ? this.renewal?.receive(frame) : this.relayed(frame);
        handled?.catch((error: unknown) => { console.error('[Bridge] Handling a relayed signal failed:', error); });
      };
      try { this.relay = options.signalRelay ? options.signalRelay(onFrame) : createSignalRelay({ brokerOrigin: options.brokerOrigin!, onFrame }); }
      catch { /* The broker mailbox remains available. */ }
      if (this.relay) this.renewal = new MembershipRenewal({
        dataDir: options.dataDir, signingKey: options.signingKey, relay: this.relay,
        current: () => this.context(), expired: () => this.context(true), signal: this.stop.signal,
      });
    }
  }

  /** While some bridge is unlinked, subscribe the relay to every other bridge that holds a broker grant. */
  private syncRelay(context: RendezvousContext | null, needed: boolean): void {
    if (!this.relay || this.stop.signal.aborted) return;
    if (!context?.brokerIdentity || !needed) { this.relay.update(null, []); return; }
    const peers = context.roster.members.flatMap(member => member.id !== context.self.id && member.role === 'bridge' &&
      member.rendezvousEncryptionKey && signalId(member.rendezvousGrantDigest) ? [rendezvousAddress(context.roster.workspaceId, member.id)] : []);
    this.relay.update(context.brokerIdentity, peers);
  }

  private async relayed(frame: SignalFrame): Promise<void> {
    const context = this.context();
    if (!context?.brokerIdentity || frame.to !== context.address || this.stop.signal.aborted) return;
    if (frame.type === 'answer') {
      const pending = this.pending.get(frame.id);
      const sdp = pending && this.openAnswer(pending.offer, pending.peerId, pending.pairId, frame);
      if (sdp) pending.resolve(sdp);
      return;
    }
    const answer = await this.answerOffer(context, frame, true);
    if (!answer || this.stop.signal.aborted) return;
    try { await this.relay!.publish(frame.from, answer); }
    catch { await this.broker!.send(context.brokerIdentity, answer, this.stop.signal).catch(() => undefined); }
  }

  get publicIceAllowed(): boolean { return !this.options.localOnly; }

  /** Nothing without a valid lease. Only the renewal asks for the context of an expired one, and nothing else may use that. */
  private context(expired = false): RendezvousContext | null {
    if (!workspaceRendezvousCryptoAvailable()) return null;
    try {
      const roster = this.options.snapshot();
      const self = roster.members.find(member => member.id === this.options.memberId);
      if ((roster.leaseUntil <= Date.now()) !== expired || !self || self.role !== 'bridge') return null;
      const identity: LocalIdentity | null = loadWorkspaceRendezvousKey(this.options.dataDir);
      if (!identity || identity.publicKey !== self.rendezvousEncryptionKey) return null;
      const address = rendezvousAddress(roster.workspaceId, self.id);
      const brokerIdentity = signalId(roster.rendezvousNamespace) && signalId(identity.secret) &&
        identity.digest === self.rendezvousGrantDigest && rendezvousCapabilityDigest(identity.secret) === identity.digest
        ? { namespace: roster.rendezvousNamespace, peer: address, secret: identity.secret } : null;
      return { roster, self, identity, address, brokerIdentity };
    } catch { return null; }
  }

  private member(context: RendezvousContext, id: string): WorkspaceMember | undefined {
    return context.roster.members.find(member => member.id === id && member.role === 'bridge');
  }

  private addressedMember(context: RendezvousContext, address: string): WorkspaceMember | undefined {
    return context.roster.members.find(member => member.role === 'bridge' &&
      rendezvousAddress(context.roster.workspaceId, member.id) === address);
  }

  /** Publish the writer's approved digests and revocation tombstones. Workspaces without a broker remain local. */
  async refreshGrants(): Promise<void> {
    if (!this.broker || this.stop.signal.aborted) return;
    this.refreshRequested = true;
    if (this.grantSync) return this.grantSync;
    this.grantSync = this.drainGrantUpdates().finally(() => { this.grantSync = undefined; });
    return this.grantSync;
  }

  private async drainGrantUpdates(): Promise<void> {
    while (this.refreshRequested && !this.stop.signal.aborted) {
      this.refreshRequested = false;
      await this.syncGrants();
    }
  }

  private async syncGrants(): Promise<void> {
    const context = this.context();
    if (!context?.brokerIdentity || context.self.id !== context.roster.writerId) return;
    const { roster } = context;
    const namespace = context.brokerIdentity.namespace;
    const revision = leaseOrdering(roster);
    const state = `${namespace}:${roster.head}:${revision}`;
    this.removedBefore ??= new Set(roster.revoked);
    void this.repeatRemovals();
    if (this.syncedState === state) return;
    if (this.grantRetryState !== state) { this.grantRetryState = state; this.grantRetryMs = GRANT_RETRY_MS; this.grantRetryAt = 0; }
    if (Date.now() < this.grantRetryAt) throw new RendezvousBrokerError(503);
    const writer = transaction(this.options.dataDir, activeWriter);
    const authority = rendezvousAuthority(writer, context.roster.workspaceId);
    if (rendezvousNamespace(authority) !== namespace) return;
    // The ledger issues a new lease with each membership revision. Resending a current grant is idempotent.
    let conflict: RendezvousBrokerError | undefined;
    const earlier = this.removedBefore;
    const revoke = roster.revoked.filter(id => !earlier.has(id)).map(id => ({ id, grant: null }));
    const active = roster.members.flatMap(member => (member.role === 'bridge' || member.role === 'pq-browser') &&
      signalId(member.rendezvousGrantDigest)
      ? [{ id: member.id, grant: { digest: member.rendezvousGrantDigest, expiresAt: roster.leaseUntil } }] : []);
    for (const update of [...revoke, ...active]) {
      const peer = rendezvousAddress(roster.workspaceId, update.id);
      const key = `${namespace}:${peer}`;
      if (this.synced.get(key) === (update.grant ? revision : 0)) continue;
      try {
        await this.broker!.grant({ type: 'grant', authority, peer, revision, grant: update.grant }, this.stop.signal);
      } catch (error) {
        if (!(error instanceof RendezvousBrokerError) || error.status !== 409) {
          this.grantRetryAt = Date.now() + (error instanceof RendezvousBrokerError && error.status === 429 ? 60_000 : GRANT_RETRY_MS);
          throw error;
        }
        // A stale/conflicting acknowledgement does not confirm this operation. Drain other peers first.
        conflict = error;
        continue;
      }
      this.synced.set(key, update.grant ? revision : 0);
    }
    if (conflict) {
      // The broker keeps refusing until the roster changes, which resets this delay.
      this.grantRetryAt = Date.now() + (this.grantRetryMs === GRANT_RETRY_MS ? GRANT_RETRY_MS : sharedDelay(this.grantRetryMs));
      this.grantRetryMs = Math.min(this.grantRetryMs * 2, PRESENCE_MAX_POLL_MS);
      throw conflict;
    }
    this.syncedState = state;
  }

  /** Sends the removals from before this process, newest first, one at a time and only while the broker is not busy. */
  private async repeatRemovals(): Promise<void> {
    if (this.repeating) return;
    this.repeating = true;
    // Refused in this pass: tried again only after all others, so one of them cannot hold up the rest.
    const refused = new Set<string>();
    try {
      while (!this.stop.signal.aborted) {
        const context = this.context();
        // A later membership or lease change calls refreshGrants, which starts this again.
        if (!context?.brokerIdentity || context.self.id !== context.roster.writerId) return;
        const { roster, brokerIdentity: { namespace } } = context;
        const key = (id: string) => `${namespace}:${rendezvousAddress(roster.workspaceId, id)}`;
        const waiting = roster.revoked.filter(id => this.removedBefore!.has(id) && this.synced.get(key(id)) !== 0);
        if (!waiting.length) return;
        if (waiting.every(id => refused.has(id))) refused.clear();
        const next = waiting.filter(id => !refused.has(id)).at(-1)!;
        let wait = REPEAT_SPACING_MS;
        if (this.broker!.recentRequests() < REPEAT_BUSY_REQUESTS) {
          try {
            const authority = rendezvousAuthority(transaction(this.options.dataDir, activeWriter), roster.workspaceId);
            if (rendezvousNamespace(authority) !== namespace) return;
            await this.broker!.grant({ type: 'grant', authority, peer: rendezvousAddress(roster.workspaceId, next),
              revision: leaseOrdering(roster), grant: null }, this.stop.signal);
            this.synced.set(key(next), 0);
          } catch (error) {
            // Any other failure is about the broker or the network, not about this entry: it keeps its place.
            if (error instanceof RendezvousBrokerError && error.status === 409) refused.add(next);
            wait = GRANT_RETRY_MS;
          }
        }
        await waitForRendezvous(wait, this.stop.signal);
      }
    } catch { /* Stopped while waiting. */ }
    finally { this.repeating = false; }
  }

  start(): void {
    if (!this.broker || this.presenceStarted || this.stop.signal.aborted) return;
    this.presenceStarted = true;
    if (this.options.presence) void this.listen();
    else void this.refreshGrants().catch(() => undefined);
  }

  close(): void {
    this.stop.abort();
    this.relay?.close();
    for (const pending of this.pending.values()) pending.reject(new Error('Workspace rendezvous stopped'));
    this.pending.clear();
    this.handled.clear();
    this.introductions.clear();
  }

  available(peerId: string, path: SignalPath): boolean {
    const context = this.context();
    const peer = context && this.member(context, peerId);
    if (!context || !peer?.rendezvousEncryptionKey) return false;
    return path === 'broker' ? !!this.broker && !!context.brokerIdentity && signalId(peer.rendezvousGrantDigest) :
      this.options.linked().some(id => id !== peerId && this.member(context, id));
  }

  async exchange(peerId: string, content: RendezvousDescription, path: SignalPath): Promise<{ sdp: string }> {
    const context = this.context();
    const peer = context && this.member(context, peerId);
    if (!context || !peer?.rendezvousEncryptionKey || this.stop.signal.aborted || this.activeDials >= MAX_PENDING_DIALS) {
      throw new Error('Workspace rendezvous unavailable');
    }
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(DIAL_TIMEOUT_MS)]);
    const offer = sealRendezvousDescription(context.roster.workspaceId, {
      type: 'offer', from: context.address, to: rendezvousAddress(context.roster.workspaceId, peerId), id: newSignalId(), expiresAt: Date.now() + SIGNAL_TTL_MS - 10_000,
    }, content, this.options.signingKey, peer.rendezvousEncryptionKey);
    this.activeDials++;
    try {
      const intermediaries = path === 'broker' ? [] : this.options.linked()
        .filter(id => id !== peerId && this.member(context, id)).slice(0, MAX_PARALLEL_INTRODUCERS);
      if (intermediaries.length) {
        const done = new AbortController();
        const direct = AbortSignal.any([signal, done.signal, AbortSignal.timeout(INTRODUCTION_TIMEOUT_MS)]);
        try {
          const sdp = await Promise.any(intermediaries.map(async via => {
            const answer = parseSignal(await this.options.introduce(via, { type: 'introduce', offer }, direct));
            const result = answer && this.openAnswer(offer, peerId, content.pairId, answer);
            if (!result) throw new Error('Peer introduction unavailable');
            return result;
          }));
          return { sdp };
        } catch { /* A trusted peer may go offline during introduction. */ }
        finally { done.abort(); }
      }
      if (path === 'introduction' || !this.broker || !context.brokerIdentity || signal.aborted) throw new Error('No authenticated signal path');
      await this.refreshGrants().catch(() => undefined);
      signal.throwIfAborted();
      // Another dial may already be polling this mailbox when the broker publishes our offer.
      const answered = new Promise<string>((resolve, reject) => {
        this.pending.set(offer.id, { offer, peerId, pairId: content.pairId, resolve, reject });
      });
      const abort = () => this.pending.get(offer.id)?.reject(new Error('No direct path'));
      signal.addEventListener('abort', abort, { once: true });
      try {
        this.syncRelay(context, true);
        const relay = this.relay;
        if (relay && await relay.whenReady(offer.to, RELAY_READY_MS)) {
          // A relayed offer reaches a subscribed peer at once; the broker mailbox stays the fallback for older peers.
          const quick = await Promise.race([
            relay.publish(offer.to, offer).then(() => answered, () => null),
            new Promise<null>(resolve => { const timer = setTimeout(resolve, RELAY_ANSWER_MS, null); timer.unref?.(); }),
          ]).catch(() => null);
          if (quick !== null) return { sdp: quick };
          signal.throwIfAborted();
        }
        const brokerIdentity = context.brokerIdentity;
        const published = this.broker.send(brokerIdentity, offer, signal).then(() => {
          if (!signal.aborted && !this.answerPolling) void this.pollAnswers();
        });
        const [, sdp] = await Promise.all([published, answered]);
        return { sdp };
      } finally {
        signal.removeEventListener('abort', abort);
      }
    } finally {
      this.pending.delete(offer.id);
      this.activeDials--;
    }
  }

  private openAnswer(offer: SignalFrame, peerId: string, pairId: string, answer: SignalFrame): string | null {
    const context = this.context();
    const peer = context && this.member(context, peerId);
    if (!context || !peer || !matchesAnswer(answer, offer)) return null;
    const decoded = openRendezvousDescription(context.roster.workspaceId, answer, context.identity.privateKey, peer.publicKey);
    return decoded?.pairId === pairId ? decoded.sdp : null;
  }

  /** Receives control on a verified direct link, with the authenticated endpoint supplied by that link. */
  async receiveIntroduction(source: string, wire: unknown): Promise<SignalFrame | null> {
    if (this.stop.signal.aborted || !exactRecord(wire, ['type', 'offer']) || (wire.type !== 'introduce' && wire.type !== 'deliver') ||
        !this.options.linked().includes(source)) return null;
    const offer = parseSignal(wire.offer);
    const context = this.context();
    if (!context || !offer || offer.type !== 'offer' || !this.member(context, source)) return null;
    if (wire.type === 'deliver') return offer.to === context.address && offer.from !== rendezvousAddress(context.roster.workspaceId, source)
      ? this.answerOffer(context, offer, this.publicIceAllowed) : null;
    if (offer.from !== rendezvousAddress(context.roster.workspaceId, source) || offer.to === context.address) return null;
    const destination = this.addressedMember(context, offer.to);
    if (!destination || !this.options.linked().includes(destination.id)) return null;
    const now = Date.now();
    for (const [key, expiresAt] of this.introductions) if (expiresAt <= now) this.introductions.delete(key);
    const key = `${offer.from}:${offer.id}`;
    if (this.introductions.has(key) || this.introductions.size >= MAX_REPLAY_CACHE || this.activeInbound >= MAX_INBOUND) return null;
    this.introductions.set(key, offer.expiresAt);
    this.activeInbound++;
    try {
      const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(Math.min(INTRODUCTION_TIMEOUT_MS, offer.expiresAt - now))]);
      const answer = parseSignal(await this.options.introduce(destination.id, { type: 'deliver', offer }, signal));
      return answer && matchesAnswer(answer, offer) ? answer : null;
    } catch { return null; }
    finally { this.activeInbound--; }
  }

  private async answerOffer(context: RendezvousContext, offer: SignalFrame, publicIce: boolean): Promise<SignalFrame | null> {
    const peer = this.addressedMember(context, offer.from);
    if (!peer?.rendezvousEncryptionKey || offer.type !== 'offer' || offer.to !== context.address) return null;
    const now = Date.now();
    for (const [key, entry] of this.handled) if (entry.offer.expiresAt <= now) this.handled.delete(key);
    const key = `${offer.from}:${offer.id}`;
    const existing = this.handled.get(key);
    if (existing) return existing.offer.sealed === offer.sealed ? existing.result : null;
    if (this.handled.size >= MAX_REPLAY_CACHE || this.activeInbound >= MAX_INBOUND) return null;
    const content = openRendezvousDescription(context.roster.workspaceId, offer, context.identity.privateKey, peer.publicKey);
    if (!content) return null;
    this.activeInbound++;
    const result = Promise.resolve().then(async () => {
      const response = await this.options.accept(peer.id, content, publicIce);
      const fresh = this.context();
      if (!fresh || !this.member(fresh, peer.id) || this.stop.signal.aborted || offer.expiresAt <= Date.now()) return null;
      return sealRendezvousDescription(context.roster.workspaceId, {
        type: 'answer', from: offer.to, to: offer.from, id: offer.id, expiresAt: offer.expiresAt,
      }, { pairId: content.pairId, sdp: response.sdp }, this.options.signingKey, peer.rendezvousEncryptionKey!);
    }).catch(() => null).finally(() => { this.activeInbound--; });
    this.handled.set(key, { offer, result });
    return result;
  }

  private async pollAnswers(): Promise<void> {
    this.answerPolling = true;
    let received: SignalReceipt[] = [];
    try {
      while (this.pending.size && !this.stop.signal.aborted) {
        const context = this.context();
        if (!context?.brokerIdentity) break;
        try {
          const frames = await this.broker!.poll(context.brokerIdentity, 'answer', received, this.stop.signal);
          received = frames.map(({ id, from }) => ({ id, from }));
          for (const frame of frames) {
            const pending = this.pending.get(frame.id);
            const sdp = pending && this.openAnswer(pending.offer, pending.peerId, pending.pairId, frame);
            if (sdp) pending.resolve(sdp);
          }
        } catch { /* Follow the dial deadline through transient broker failures. */ }
        await waitForRendezvous(ANSWER_POLL_MS, this.stop.signal);
      }
    } catch { /* The bridge is shutting down. */ }
    finally { this.answerPolling = false; }
  }

  private async listen(): Promise<void> {
    let received: SignalReceipt[] = [];
    let watched = '', watchedSince = 0, interval = PRESENCE_POLL_MS, nextPoll = 0;
    const slower = () => { interval = Math.min(interval * 2, PRESENCE_MAX_POLL_MS); nextPoll = Date.now() + sharedDelay(interval); };
    while (!this.stop.signal.aborted) {
      try {
        const context = this.context();
        if (!context?.brokerIdentity) {
          const expired = this.renewal && this.context(true);
          if (expired) await this.renewal!.renew(expired);
          else this.syncRelay(null, false);
        }
        if (context?.brokerIdentity) {
          await this.refreshGrants().catch(() => undefined);
          const linked = new Set(this.options.linked());
          const unlinked = context.roster.members.filter(member => member.id !== context.self.id && member.role === 'bridge' &&
            member.rendezvousEncryptionKey && signalId(member.rendezvousGrantDigest) && !linked.has(member.id));
          this.syncRelay(context, unlinked.length > 0);
          // Peers on the relay ring this bridge directly; only peers without a relay channel need the mailbox. Most of those
          // are asleep or away, so the watch slows down until a peer, the roster or a waiting offer changes.
          const unreachable = unlinked.filter(member => !this.relay?.ready(rendezvousAddress(context.roster.workspaceId, member.id)))
            .map(member => member.id).sort();
          const state = unreachable.length ? [leaseOrdering(context.roster), ...unreachable].join() : '';
          if (state !== watched) { watched = state; watchedSince = Date.now(); interval = PRESENCE_POLL_MS; nextPoll = 0; }
          if (received.length || (watched && Date.now() >= nextPoll)) {
            received = await this.pollOffers(context, context.brokerIdentity, received);
            if (received.length) { watchedSince = Date.now(); interval = PRESENCE_POLL_MS; nextPoll = 0; }
            else if (Date.now() - watchedSince >= PRESENCE_URGENT_MS) slower();
          }
        }
      } catch (error) {
        received = [];
        if (error instanceof BrokerCooldownError) nextPoll = error.retryAt;
        else slower();
      }
      try { await waitForRendezvous(PRESENCE_POLL_MS, this.stop.signal); } catch { return; }
    }
  }

  private async pollOffers(context: RendezvousContext, identity: BrokerIdentity, received: SignalReceipt[]): Promise<SignalReceipt[]> {
    const frames = await this.broker!.poll(identity, 'offer', received, this.stop.signal);
    const processed = await Promise.all(frames.map(async frame => {
      try {
        const answer = await this.answerOffer(context, frame, true);
        if (answer) await this.broker!.send(identity, answer, this.stop.signal);
        return { id: frame.id, from: frame.from };
      } catch { return null; }
    }));
    return processed.filter(receipt => receipt !== null);
  }
}
