import { exportWorkspaceState, importWorkspaceState, leaseOrdering, MAX_ROSTER_BYTES, type WorkspaceMember } from './authority.js';
import type { SignalRelay } from './bridge-signal-relay.js';
import { isWorkspaceVersion, sameVersion, workspaceVersion, type WorkspaceVersion } from './pq/member-list-mark.js';
import type { RendezvousContext } from './rendezvous.js';
import { openMembershipMessage, sealMembershipMessage } from './rendezvous-crypto.js';
import { exactRecord, newSignalId, rendezvousAddress, sharedDelay, signalId, SIGNAL_TTL_MS, type SignalFrame } from './rendezvous-wire.js';

/** Raw bytes of the list in one answer. As base64 inside the sealed message it stays below MAX_SIGNAL_CIPHERTEXT_BYTES. */
const PART_BYTES = 14_000;
const ANSWER_TIMEOUT_MS = 5_000;
const READY_TIMEOUT_MS = 5_000;
/** Pause after no computer could answer; doubles up to the maximum, because the others may be away for days and every try wakes the hosted database. */
const RETRY_MS = 15_000;
const MAX_RETRY_MS = 30 * 60_000;
/** Questions answered within the lifetime of a frame, so a repeated one costs nothing. */
const MAX_ANSWERED = 4_096;
const MAX_ANSWERED_PER_PEER = 1_024;

interface Options {
  dataDir: string;
  signingKey: string;
  relay: SignalRelay;
  /** The context of a valid lease, or null. */
  current(): RendezvousContext | null;
  /** The context of a lease that is over, or null. */
  expired(): RendezvousContext | null;
  signal: AbortSignal;
}

interface Part { version: WorkspaceVersion; total: number; data: Buffer }
interface Pending { question: SignalFrame; peer: WorkspaceMember; resolve(part: Part): void }

/**
 * A bridge that was off until its lease ended has no links, and learns of the renewed lease only from another bridge. On the
 * same network the enrollment listener tells it. This does the same over the relay: an enrolled bridge with an expired lease
 * asks the others for the signed member list, and can do nothing else until that list is checked and stored.
 */
export class MembershipRenewal {
  private readonly pending = new Map<string, Pending>();
  private readonly answered = new Map<string, { from: string; expiresAt: number }>();
  private served?: { version: WorkspaceVersion; wire: Buffer };
  private nextTry = 0;
  private delay = RETRY_MS;
  /** The expired lease that the pause and the message in the log belong to. */
  private lease = 0;

  constructor(private readonly options: Options) {}

  /** Asks one bridge after the other. Resolves without an error when none could help; the caller calls again later. */
  async renew(context: RendezvousContext): Promise<void> {
    const { roster, self } = context;
    if (!context.brokerIdentity || self.id === roster.writerId) return;
    if (this.lease !== roster.leaseUntil) {
      this.lease = roster.leaseUntil;
      this.delay = RETRY_MS;
      this.nextTry = 0;
      console.log(`[Bridge] Workspace access ended at ${new Date(roster.leaseUntil).toISOString()} while this computer was away. Asking your other computers to renew it.`);
    }
    if (performance.now() < this.nextTry) return;
    // The writer issues the leases, so it has the newest one.
    const peers = roster.members.filter(member => member.role === 'bridge' && member.id !== self.id && member.rendezvousEncryptionKey &&
      signalId(member.rendezvousGrantDigest))
      .sort((a, b) => Number(b.id === roster.writerId) - Number(a.id === roster.writerId));
    for (const peer of peers) {
      if (this.options.signal.aborted) return;
      try {
        if (!await this.fetchFrom(context, peer)) continue;
        console.log(`[Bridge] Workspace access renewed by ${peer.label}.`);
        return;
      } catch { /* The next computer may have a list that can be used. */ }
      finally { this.options.relay.update(null, []); }
    }
    this.nextTry = performance.now() + sharedDelay(this.delay);
    this.delay = Math.min(this.delay * 2, MAX_RETRY_MS);
  }

  private async fetchFrom(context: RendezvousContext, peer: WorkspaceMember): Promise<boolean> {
    const { dataDir, relay } = this.options;
    const { roster } = context;
    const target = rendezvousAddress(roster.workspaceId, peer.id);
    // One channel at a time: the relay refuses a request as a whole when it names a bridge that was removed, and this old list may.
    relay.update(context.brokerIdentity, [target]);
    if (!await relay.whenReady(target, READY_TIMEOUT_MS)) return false;
    const known = workspaceVersion(roster);
    const chunks: Buffer[] = [];
    let size = 0, first: Part | undefined;
    do {
      const part = await this.ask(context, peer, known, size);
      if (!part || (first && (!sameVersion(part.version, first.version) || part.total !== first.total))) return false;
      first ??= part;
      chunks.push(part.data);
      size += part.data.length;
    } while (size < first.total);
    // The import checks the workspace root, every signature and that the list continues the one stored here.
    const installed = importWorkspaceState(dataDir, JSON.parse(Buffer.concat(chunks).toString('utf8')), roster.workspaceId);
    return installed.leaseUntil > Date.now();
  }

  private async ask(context: RendezvousContext, peer: WorkspaceMember, known: WorkspaceVersion, offset: number): Promise<Part | null> {
    const { roster, address } = context;
    const question = sealMembershipMessage(roster.workspaceId, {
      type: 'offer', from: address, to: rendezvousAddress(roster.workspaceId, peer.id), id: newSignalId(), expiresAt: Date.now() + SIGNAL_TTL_MS - 10_000,
    }, { known, offset }, this.options.signingKey, peer.rendezvousEncryptionKey!);
    let timer: NodeJS.Timeout | undefined;
    let stop: (() => void) | undefined;
    try {
      const answer = new Promise<Part | null>(resolve => {
        stop = () => resolve(null);
        this.options.signal.addEventListener('abort', stop, { once: true });
        timer = setTimeout(stop, ANSWER_TIMEOUT_MS);
        timer.unref?.();
        this.pending.set(question.id, { question, peer, resolve });
      });
      await this.options.relay.publish(question.to, question, 'workspace-membership');
      const part = await answer;
      return part && part.data.length === Math.min(PART_BYTES, part.total - offset) ? part : null;
    } finally {
      clearTimeout(timer);
      if (stop) this.options.signal.removeEventListener('abort', stop);
      this.pending.delete(question.id);
    }
  }

  async receive(frame: SignalFrame): Promise<void> {
    if (this.options.signal.aborted) return;
    if (frame.type === 'answer') this.receiveAnswer(frame);
    else await this.receiveQuestion(frame);
  }

  private receiveAnswer(frame: SignalFrame): void {
    const pending = this.pending.get(frame.id);
    const context = pending && this.options.expired();
    if (!context || frame.from !== pending.question.to || frame.to !== pending.question.from || frame.expiresAt !== pending.question.expiresAt) return;
    const value = openMembershipMessage(context.roster.workspaceId, frame, context.identity.privateKey, pending.peer.publicKey);
    if (!exactRecord(value, ['version', 'total', 'data']) || !isWorkspaceVersion(value.version) || typeof value.data !== 'string' ||
        typeof value.total !== 'number' || !Number.isSafeInteger(value.total) || value.total < 1 || value.total > MAX_ROSTER_BYTES) return;
    pending.resolve({ version: value.version, total: value.total, data: Buffer.from(value.data, 'base64') });
  }

  /** Only a bridge that the valid list here still names gets an answer. A removed one is told nothing. */
  private async receiveQuestion(frame: SignalFrame): Promise<void> {
    const context = this.options.current();
    if (!context || frame.to !== context.address) return;
    const { roster } = context;
    const peer = roster.members.find(member => member.role === 'bridge' && rendezvousAddress(roster.workspaceId, member.id) === frame.from);
    if (!peer?.rendezvousEncryptionKey || roster.revoked.includes(peer.id) || !this.firstTime(frame)) return;
    const value = openMembershipMessage(roster.workspaceId, frame, context.identity.privateKey, peer.publicKey);
    if (!exactRecord(value, ['known', 'offset']) || !isWorkspaceVersion(value.known) || typeof value.offset !== 'number' ||
        !Number.isSafeInteger(value.offset) || value.offset < 0 || value.offset % PART_BYTES) return;
    const version = workspaceVersion(roster);
    if (!newer(version, value.known)) return;
    const wire = this.wire(version);
    if (!wire || value.offset >= wire.length) return;
    const answer = sealMembershipMessage(roster.workspaceId, {
      type: 'answer', from: frame.to, to: frame.from, id: frame.id, expiresAt: frame.expiresAt,
    }, { version, total: wire.length, data: wire.subarray(value.offset, value.offset + PART_BYTES).toString('base64') },
    this.options.signingKey, peer.rendezvousEncryptionKey);
    // The one who asked tries again when this is lost.
    await this.options.relay.publish(frame.from, answer, 'workspace-membership').catch(() => undefined);
  }

  private firstTime(frame: SignalFrame): boolean {
    const now = Date.now();
    let fromPeer = 0;
    for (const [key, entry] of this.answered) {
      if (entry.expiresAt <= now) this.answered.delete(key);
      else if (entry.from === frame.from) fromPeer++;
    }
    const key = `${frame.from}:${frame.id}`;
    if (this.answered.has(key) || this.answered.size >= MAX_ANSWERED || fromPeer >= MAX_ANSWERED_PER_PEER) return false;
    this.answered.set(key, { from: frame.from, expiresAt: frame.expiresAt });
    return true;
  }

  private wire(version: WorkspaceVersion): Buffer | null {
    if (this.served && sameVersion(this.served.version, version)) return this.served.wire;
    const bundle = exportWorkspaceState(this.options.dataDir);
    // The list may have moved on since the snapshot; the next question finds both in step.
    if (bundle.lease.body.head !== version.head || (bundle.lease.body.order ?? bundle.lease.body.expiresAt) !== leaseOrdering(version)) return null;
    this.served = { version, wire: Buffer.from(JSON.stringify(bundle)) };
    return this.served.wire;
  }
}

function newer(mine: WorkspaceVersion, theirs: WorkspaceVersion): boolean {
  if (mine.generation !== theirs.generation) return mine.generation > theirs.generation;
  if (mine.revision !== theirs.revision) return mine.revision > theirs.revision;
  return leaseOrdering(mine) > leaseOrdering(theirs);
}
