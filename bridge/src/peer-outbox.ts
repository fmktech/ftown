import { randomUUID } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import type { TreeEventInput } from './coordination/contract.js';
import { TEAM_EVENT_PATH, type teamEvent } from './coordination/peer-team.js';
import type { MailInput } from './mail-delivery.js';
import { mailIdForKey } from './mail-store.js';
import { PeerTargetError, type PeerControl } from './peer-control.js';
import { CHILD_PLAN_PATH } from './remote-child-plan.js';
import type { ApplicationJson } from './security/protocol.js';
import type { Session } from './types.js';

const DAY = 24 * 60 * 60_000;
export const PEER_MAIL_EXPIRY_MS = 7 * DAY;
/** Child events and plan updates carry no notice, so they wait longer before they are dropped. */
const TEAM_EXPIRY_MS = 30 * DAY;
export const MAX_QUEUED_MAIL_PER_BRIDGE = 500;
const MAX_QUEUED_MAIL_CHARS = 32 * 1024 * 1024;
const MAX_QUEUED_EVENTS_PER_BRIDGE = 5_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** First delay for a destination on a reachable bridge, for example one that is still starting. */
const RETRY_MIN_MS = 5_000;
/** First delay for an unreachable bridge. An opened link ends it early. */
const OFFLINE_MIN_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;
/** An entry that merely lost its confirmation is retried as soon as the link returns, a few times. */
const EAGER_ATTEMPTS = 3;
/** Child updates a peer keeps refusing (an older bridge, a failing plan store) stop blocking their manager after this many answers. */
const MAX_TEAM_REFUSALS = 20;
/** Destination sessions served at once on one bridge: a stalled one never holds up the others. */
const MAX_PARALLEL = 4;
const MAX_LISTED = 10;
/** Refusals that describe the envelope or the peer's current state, not this bridge's permission. */
const PASSING_REFUSALS = new Set(['epoch_changed', 'expired', 'replayed', 'capacity_exceeded', 'audit_unavailable',
  'storage_unavailable', 'account_offline_expired', 'invalid_account_trust']);
const UNPAIRED = 'that bridge is no longer paired with this one';
const EXPIRED = 'it could not be delivered before it expired';

type Route = Pick<Session, 'id' | 'bridgeId' | 'parentBridgeId' | 'parentSessionId'>;
type TeamEntry = { child: Route; action: 'complete' | 'release' } | { event: z.infer<typeof teamEvent> };
type MailEntry = { sessionId: string; mail: MailInput & { idempotencyKey: string } };
interface Row {
  seq: number; id: string; kind: 'mail' | 'team'; owner: string; endpoint: string | null; label: string; lane: string;
  body: string; created_at: number; expires_at: number; attempts: number; uncertain: number;
}
interface Failure { notice: string; reason: string }

type Outcome = { state: 'delivered'; mailId?: string }
  | { state: 'queued'; reason: 'offline' | 'unconfirmed' | 'waiting' }
  | { state: 'failed'; status: number; error: string };
export type PeerMailResult = Outcome & { id: string; bridge: { id: string; label: string } };
interface Waiter { row: string; lane: string; owner: string; settle(outcome: Outcome): void }

export interface PeerOutboxDeps {
  peers: Pick<PeerControl, 'http' | 'resolve'>;
  /** False while the signed roster cannot be read or has lapsed: a missing peer is then unknown, not removed. */
  rosterCurrent(): boolean;
  /** Store a delivery-failure notice in a local session's inbox. True when stored, or when that session is not here. */
  notify(sessionId: string, notice: { body: string; idempotencyKey: string }): Promise<boolean>;
  now?(): number;
  /** How long a sender waits to learn whether its mail was delivered or queued. */
  waitMs?: number;
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

/**
 * Everything this bridge sends to sessions on other bridges: session mail, child events and plan updates.
 *
 * An entry is committed here before its first attempt and removed once the peer answers. Entries for one destination session go in
 * order; sessions do not wait for each other. The receiver recognizes a repeated entry by its key, so an unconfirmed attempt is
 * safe to repeat. Only a first attempt may use hosted signaling: retries use an open link, the LAN or a tunnel through another bridge.
 */
export class PeerOutbox {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly active = new Map<string, Promise<void>>();
  /** Destinations with an attempt in flight, and the bridge that hosts each. */
  private readonly busy = new Map<string, string>();
  /** Destinations that received an entry since their last attempt, and the bridge that hosts each. */
  private readonly fresh = new Map<string, string>();
  private readonly offline = new Map<string, { until: number; delay: number }>();
  private readonly waiters = new Set<Waiter>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private reporting?: Promise<void>;
  private reportDue = false;
  private stopped = false;

  constructor(path: string, private readonly deps: PeerOutboxDeps) {
    this.now = deps.now ?? Date.now;
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`CREATE TABLE IF NOT EXISTS outbox(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, owner TEXT NOT NULL, endpoint TEXT,
      label TEXT NOT NULL, lane TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, next_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      uncertain INTEGER NOT NULL DEFAULT 0, failure TEXT, UNIQUE(lane, key));
      CREATE INDEX IF NOT EXISTS outbox_lane ON outbox(owner, lane, seq);
      UPDATE outbox SET next_at=0`);
    this.adoptPending();
  }

  /** Earlier versions kept child updates in `pending`. The table stays, so a bridge rolled back to one of them still starts. */
  private adoptPending(): void {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pending'").get()) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of this.db.prepare('SELECT owner, body FROM pending ORDER BY seq').all()) {
        try { this.insertTeam(String(row.owner), JSON.parse(String(row.body)) as TeamEntry); }
        catch { console.warn('[Peers] Dropped an unreadable pending child update'); }
      }
      this.db.exec('DELETE FROM pending');
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** The peer currently enrolled under exactly this bridge id. */
  private peer(owner: string): { endpoint: string; label: string } | null {
    try {
      const peer = this.deps.peers.resolve(owner);
      return peer.bridgeId === owner ? { endpoint: peer.endpoint.id, label: peer.label || owner } : null;
    } catch { return null; }
  }

  private insert(kind: Row['kind'], owner: string, session: string, key: string, entry: MailEntry | TeamEntry, lifetime: number): { row: string; lane: string } {
    const lane = `${kind}:${owner}:${session}`, at = this.now(), peer = this.peer(owner);
    this.db.prepare(`INSERT OR IGNORE INTO outbox(id, kind, owner, endpoint, label, lane, key, body, created_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), kind, owner, peer?.endpoint ?? null, peer?.label ?? owner, lane, key, JSON.stringify(entry), at, at + lifetime);
    return { row: String(this.db.prepare('SELECT id FROM outbox WHERE lane=? AND key=?').get(lane, key)!.id), lane };
  }

  private insertTeam(owner: string, entry: TeamEntry): string {
    const manager = 'event' in entry ? entry.event.manager : entry.child.parentSessionId;
    if (!manager) throw new Error('Child update has no manager');
    return this.insert('team', owner, manager, 'event' in entry ? entry.event.deliveryId : randomUUID(), entry, TEAM_EXPIRY_MS).lane;
  }

  private addTeam(owner: string, entry: TeamEntry): void {
    const lane = this.insertTeam(owner, entry);
    if (!this.offline.has(owner)) this.fresh.set(lane, owner);
    this.pump(owner);
  }

  plan(child: Route, action: 'complete' | 'release'): void {
    const { id, bridgeId, parentSessionId, parentBridgeId } = child;
    if (parentBridgeId && parentSessionId && parentBridgeId !== bridgeId) {
      this.addTeam(parentBridgeId, { child: { id, bridgeId, parentSessionId, parentBridgeId }, action });
    }
  }

  event(child: Route, event: TreeEventInput): void {
    const { parentBridgeId: owner, parentSessionId: manager } = child;
    if (!owner || !manager) return;
    if (this.count('team', owner) >= MAX_QUEUED_EVENTS_PER_BRIDGE) {
      console.warn(`[Peers] Dropped a child event: ${MAX_QUEUED_EVENTS_PER_BRIDGE} are already waiting for bridge ${owner}`);
      return;
    }
    this.addTeam(owner, { event: { manager, deliveryId: randomUUID(), event: {
      ...event, sessionName: event.sessionName.slice(0, 200), summary: event.summary.slice(0, 1000),
      ...(event.ref ? { ref: event.ref.slice(0, 1000) } : {}),
    } } });
  }

  private count(kind: Row['kind'], owner: string): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE kind=? AND owner=?').get(kind, owner)!.n);
  }

  /** Store mail for a peer's session, then report whether that peer has it. Throws PeerTargetError for an unknown bridge or a full queue. */
  async sendMail(target: string, sessionId: string, input: MailInput): Promise<PeerMailResult> {
    const peer = this.deps.peers.resolve(target), owner = peer.bridgeId, label = peer.label || owner;
    if (this.stopped) throw new PeerTargetError(503, 'This bridge is stopping; mail was not queued');
    if (this.count('mail', owner) >= MAX_QUEUED_MAIL_PER_BRIDGE) {
      throw new PeerTargetError(503, `Mail queue for ${label} is full (${MAX_QUEUED_MAIL_PER_BRIDGE} messages waiting); mail was not queued`);
    }
    if (Number(this.db.prepare("SELECT COALESCE(SUM(LENGTH(body)), 0) AS n FROM outbox WHERE kind='mail'").get()!.n) >= MAX_QUEUED_MAIL_CHARS) {
      throw new PeerTargetError(503, 'The queue for mail to other bridges is full; mail was not queued');
    }
    const mail = { ...input, idempotencyKey: input.idempotencyKey ?? 'peer-mail:' + randomUUID() };
    const { row, lane } = this.insert('mail', owner, sessionId, mail.idempotencyKey, { sessionId, mail }, PEER_MAIL_EXPIRY_MS);
    const outcome = await new Promise<Outcome>(resolve => {
      const timer = setTimeout(() => waiter.settle({ state: 'queued', reason: 'unconfirmed' }), this.deps.waitMs ?? REQUEST_TIMEOUT_MS);
      const waiter: Waiter = { row, lane, owner, settle: value => { clearTimeout(timer); this.waiters.delete(waiter); resolve(value); } };
      this.waiters.add(waiter);
      this.fresh.set(lane, owner);
      const gate = this.offline.get(owner);
      if (gate) gate.until = 0;
      // An earlier message in backoff holds this one back; say so now instead of after the wait.
      const head = this.db.prepare('SELECT next_at FROM outbox WHERE lane=? AND failure IS NULL ORDER BY seq LIMIT 1').get(lane);
      if (head && Number(head.next_at) > this.now()) waiter.settle({ state: 'queued', reason: 'waiting' });
      this.pump(owner);
    });
    return { ...outcome, id: (outcome.state === 'delivered' && outcome.mailId) || mailIdForKey(mail.idempotencyKey), bridge: { id: owner, label } };
  }

  private settle(match: (waiter: Waiter) => boolean, outcome: Outcome): boolean {
    const matched = [...this.waiters].filter(match);
    for (const waiter of matched) waiter.settle(outcome);
    return matched.length > 0;
  }

  /** A data link to this bridge opened: whatever failed for want of one is due now. */
  linkOpened(owner: string): void {
    if (this.stopped) return;
    this.offline.delete(owner);
    this.db.prepare('UPDATE outbox SET next_at=0 WHERE owner=? AND attempts<=?').run(owner, EAGER_ATTEMPTS);
    this.pump(owner);
  }

  /** Maintenance tick: expire, drop what was meant for removed bridges, and retry what is due. Resolves once nothing is in flight. */
  async flush(): Promise<void> {
    if (this.stopped) return;
    this.fail(this.rows('expires_at<=?', this.now()), EXPIRED);
    for (const row of this.db.prepare('SELECT DISTINCT owner FROM outbox WHERE failure IS NULL').all()) {
      const owner = String(row.owner);
      this.dropRemoved(owner);
      this.pump(owner);
    }
    this.report();
    await this.idle();
  }

  /** Entries still to be delivered, without those whose attempt is in flight. */
  private rows(where: string, ...values: (string | number)[]): Row[] {
    return (this.db.prepare(`SELECT * FROM outbox WHERE failure IS NULL AND ${where} ORDER BY seq`).all(...values) as unknown as Row[])
      .filter(row => !this.active.has(row.id));
  }

  /** Mail is bound to the enrollment it was addressed to: a bridge that was removed, or enrolled again with a new key, gets none of it. */
  private dropRemoved(owner: string): void {
    const peer = this.peer(owner);
    if (peer) this.fail(this.rows('owner=? AND endpoint<>?', owner, peer.endpoint), UNPAIRED);
    else if (this.deps.rosterCurrent()) this.fail(this.rows('owner=?', owner), UNPAIRED);
  }

  /** Runs from timers and after attempts, where nobody could catch an error. The maintenance tick tries again. */
  private pump(owner: string): void {
    try { this.sendDue(owner); }
    catch (error) { console.warn('[Peers] Could not read the queued deliveries:', error instanceof Error ? error.message : String(error)); }
  }

  private sendDue(owner: string): void {
    while (!this.stopped) {
      if ((this.offline.get(owner)?.until ?? 0) > this.now()) return;
      if ([...this.busy.values()].filter(id => id === owner).length >= MAX_PARALLEL) return;
      const heads = this.db.prepare(`SELECT * FROM outbox WHERE seq IN (SELECT MIN(seq) FROM outbox WHERE owner=? AND failure IS NULL GROUP BY lane)
        AND next_at<=? ORDER BY seq`).all(owner, this.now()) as unknown as Row[];
      const row = heads.find(head => !this.busy.has(head.lane));
      if (!row) return;
      this.busy.set(row.lane, owner);
      this.active.set(row.id, this.attempt(row)
        .catch((error: unknown) => {
          console.warn('[Peers] Could not process a queued delivery:', error instanceof Error ? error.message : String(error));
          this.postpone(owner);
        })
        .finally(() => { this.active.delete(row.id); this.busy.delete(row.lane); this.pump(owner); }));
    }
  }

  /** The bridge itself is out of reach. */
  private postpone(owner: string): void {
    const delay = Math.min((this.offline.get(owner)?.delay ?? OFFLINE_MIN_MS / 2) * 2, RETRY_MAX_MS);
    this.offline.set(owner, { until: this.now() + delay, delay });
    for (const [lane, host] of this.fresh) if (host === owner) this.fresh.delete(lane);
    // Attempts already under way report their own outcome.
    this.settle(waiter => waiter.owner === owner && !this.active.has(waiter.row), { state: 'queued', reason: 'offline' });
  }

  /** Only this destination has to wait. */
  private retryLater(row: Row, reason: 'unconfirmed' | 'waiting'): void {
    const delay = Math.min(RETRY_MIN_MS * 2 ** Math.min(row.attempts, 10), RETRY_MAX_MS);
    this.db.prepare('UPDATE outbox SET attempts=attempts+1, next_at=? WHERE id=?').run(this.now() + delay, row.id);
    if (!this.stopped) this.pumpAfter(row, delay + 50); // close() waits for attempts, and no timer may outlive it
    this.settle(waiter => waiter.row === row.id, { state: 'queued', reason });
    this.settle(waiter => waiter.lane === row.lane, { state: 'queued', reason: 'waiting' });
  }

  private pumpAfter(row: Row, delay: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      // The wait is over, whatever the computer's clock says: it may have been set back meanwhile.
      try { this.db.prepare('UPDATE outbox SET next_at=0 WHERE id=? AND attempts=?').run(row.id, row.attempts + 1); }
      catch (error) { console.warn('[Peers] Could not note that a delivery is due:', error instanceof Error ? error.message : String(error)); }
      this.pump(row.owner);
    }, delay);
    timer.unref();
    this.timers.add(timer);
  }

  private async attempt(row: Row): Promise<void> {
    const { owner } = row;
    const outOfReach = () => {
      this.settle(waiter => waiter.row === row.id, { state: 'queued', reason: 'offline' });
      this.postpone(owner);
    };
    const peer = this.peer(owner);
    if (!peer && !this.deps.rosterCurrent()) return outOfReach();
    if (!peer || (row.endpoint && row.endpoint !== peer.endpoint)) return this.fail([row], UNPAIRED);
    if (row.expires_at <= this.now()) return this.fail([row], EXPIRED);
    const discovery = this.fresh.delete(row.lane) ? 'on-demand' : 'queued';
    const entry = JSON.parse(row.body) as MailEntry | TeamEntry;
    const [path, body] = 'mail' in entry ? [`/api/sessions/${encodeURIComponent(entry.sessionId)}/inbox`, entry.mail]
      : 'event' in entry ? [TEAM_EVENT_PATH, entry.event]
        : [CHILD_PLAN_PATH, { action: entry.action, parentId: entry.child.parentSessionId, childId: entry.child.id }];
    // Recorded first: a bridge that stops mid-request must not later claim the mail never arrived.
    this.db.prepare('UPDATE outbox SET uncertain=1 WHERE id=?').run(row.id);
    let reply: { status: number; body: ApplicationJson };
    try { reply = await this.deps.peers.http(owner, 'POST', path, body, REQUEST_TIMEOUT_MS, discovery); }
    catch (error) {
      // 503: no request left this bridge. Anything else may have been applied, and concerns only this destination.
      if (!(error instanceof PeerTargetError) || error.status !== 503) return this.retryLater(row, 'unconfirmed');
      this.db.prepare('UPDATE outbox SET uncertain=? WHERE id=?').run(row.uncertain, row.id);
      return outOfReach();
    }
    this.offline.delete(owner);
    const answer = reply.body && typeof reply.body === 'object' && !Array.isArray(reply.body) ? reply.body : {};
    if (reply.status === 200 || reply.status === 201 || (row.kind === 'team' && reply.status === 410)) {
      this.db.prepare('DELETE FROM outbox WHERE id=?').run(row.id);
      this.settle(waiter => waiter.row === row.id, { state: 'delivered', ...(typeof answer.id === 'string' ? { mailId: answer.id } : {}) });
      return;
    }
    const passing = reply.status < 400 || reply.status >= 500 || [408, 425, 429].includes(reply.status)
      || (reply.status === 403 && PASSING_REFUSALS.has(String(answer.code)));
    // An older peer refuses child-update routes it does not know; it may be updated meanwhile.
    if (passing || (row.kind === 'team' && row.attempts < MAX_TEAM_REFUSALS)) return this.retryLater(row, 'waiting');
    const error = oneLine(typeof answer.error === 'string' ? answer.error : 'Request refused', 200);
    if (row.kind === 'mail' && reply.status === 404) {
      return this.fail([row, ...this.rows('lane=?', row.lane)], 'that session no longer exists there', { status: 404, error });
    }
    this.fail([row], `the bridge refused it (${error})`, { status: reply.status, error });
  }

  /** Stop retrying. A sender still waiting for the outcome is told directly; any other sender gets one notice per destination. */
  private fail(rows: Row[], reason: string, answer?: { status: number; error: string }): void {
    const notices = new Map<string, string>();
    for (const row of rows) {
      const told = this.settle(waiter => waiter.row === row.id,
        { state: 'failed', status: answer?.status ?? 410, error: answer?.error ?? `Mail was not delivered: ${reason}` });
      if (told || row.kind === 'team') {
        if (!told) console.warn(`[Peers] Dropped a child update for bridge ${row.owner}: ${reason}`);
        this.db.prepare('DELETE FROM outbox WHERE id=?').run(row.id);
        continue;
      }
      const group = JSON.stringify([row.lane, (JSON.parse(row.body) as MailEntry).mail.from]);
      const notice = notices.get(group) ?? randomUUID();
      notices.set(group, notice);
      // `row` was read before this attempt, and an answered refusal proves this attempt was not applied.
      this.db.prepare('UPDATE outbox SET failure=?, uncertain=? WHERE id=?')
        .run(JSON.stringify({ notice, reason } satisfies Failure), row.uncertain, row.id);
    }
    if (notices.size) this.report();
  }

  private report(): void {
    this.reportDue = true;
    this.reporting ??= (async () => {
      while (this.reportDue && !this.stopped) {
        this.reportDue = false;
        await this.reportFailures();
      }
    })().catch((error: unknown) => console.warn('[Peers] Could not report undelivered mail:', error instanceof Error ? error.message : String(error)))
      // A failure recorded while the last pass was ending still gets its own.
      .finally(() => { this.reporting = undefined; if (this.reportDue && !this.stopped) this.report(); });
  }

  /** Notices are ordinary local mail with a stored key, so a restart in the middle neither loses nor repeats one. */
  private async reportFailures(): Promise<void> {
    const refused = new Set<string>();
    while (!this.stopped) {
      const failed = (this.db.prepare('SELECT * FROM outbox WHERE failure IS NOT NULL ORDER BY seq').all() as unknown as (Row & { failure: string })[])
        .map(row => ({ row, failure: JSON.parse(row.failure) as Failure, entry: JSON.parse(row.body) as MailEntry }))
        .filter(item => !refused.has(item.failure.notice));
      if (!failed.length) return;
      const { notice, reason } = failed[0].failure;
      const group = failed.filter(item => item.failure.notice === notice);
      const { row, entry } = group[0];
      const body = [
        `[ftown] Mail to session ${entry.sessionId} on bridge ${oneLine(row.label, 100)} was not delivered: ${reason}. ftown will not retry it.`,
        ...(group.some(item => item.row.uncertain) ? ['An earlier attempt lost its confirmation, so the session may still have received it.'] : []),
        ...group.slice(0, MAX_LISTED).map(item =>
          `- ${new Date(item.row.created_at).toISOString()} ${item.entry.mail.type} ${mailIdForKey(item.entry.mail.idempotencyKey)}: "${oneLine(item.entry.mail.body, 300)}"`),
        ...(group.length > MAX_LISTED ? [`- and ${group.length - MAX_LISTED} more`] : []),
      ].join('\n');
      if (await this.deps.notify(entry.mail.from, { body, idempotencyKey: 'peer-mail-failed:' + notice }).catch(() => false)) {
        for (const item of group) this.db.prepare('DELETE FROM outbox WHERE id=?').run(item.row.id);
      } else refused.add(notice);
    }
  }

  private async idle(): Promise<void> {
    while (this.active.size || this.reporting) await Promise.all([...this.active.values(), this.reporting]);
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.settle(waiter => !this.active.has(waiter.row), { state: 'queued', reason: 'waiting' });
    await this.idle();
    this.db.close();
  }
}
