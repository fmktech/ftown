import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PullRequestObservation } from './pull-request-status.js';

import type { MailMessage, Session } from './types.js';
import { NON_WAKING_MAIL_TYPES } from './coordination/contract.js';
import { isSettledStamp, sameStamp, toFileStamp, type FileStamp } from './file-stamp.js';

/** Rewrites cap the inbox file at the newest N messages. */
const MAX_STORED_MESSAGES = 500;

export interface MailMessageInput {
  from: string;
  fromName?: string;
  to: string;
  type: MailMessage['type'];
  threadId?: string;
  discussion?: MailMessage['discussion'];
  idempotencyKey?: string;
  body: string;
}

/** The stored id of a message with this key. A sender can name it before the message reaches the inbox. */
export function mailIdForKey(idempotencyKey: string): string {
  return `idem-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24)}`;
}

export function createMailMessage(input: MailMessageInput): MailMessage {
  return {
    id: input.idempotencyKey
      ? mailIdForKey(input.idempotencyKey)
      : `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
    ts: new Date().toISOString(),
    ...input,
  };
}

export function createNudgeToken(nowMs: number = Date.now()): string {
  return `${new Date(nowMs).toISOString()}#${randomBytes(3).toString('hex')}`;
}

type PrCheckpoint = { _ftown: 'pr-event-checkpoint'; version: 1; linkId: string; headOid?: string; state: 'in_progress' | 'failed' | 'passed' | 'merged'; /** With `failed`: a check was only cancelled. A state of its own would make an older version refuse the whole mailbox. */ cancelled?: true; ordinal: number };
type ReplyReceipt = { _ftown: 'reply-receipt'; id: string; digest: string };
/** Remembers a compacted message that had an idempotency key, so a late retry from another bridge is still recognized. */
type MailReceipt = { _ftown: 'mail-receipt'; id: string; ts: string };
/** Twice the time a sending bridge keeps retrying. */
const MAIL_RECEIPT_TTL_MS = 14 * 24 * 60 * 60_000;
const MAX_MAIL_RECEIPTS = 5_000;
const browserReplyMessageId = /^browser-reply-[0-9a-f]{64}$/;

type Inbox = { messages: MailMessage[]; checkpoint?: PrCheckpoint; receipts?: readonly ReplyReceipt[]; mailReceipts?: readonly MailReceipt[] };

function replyDigest(message: MailMessage): string {
  return createHash('sha256').update(JSON.stringify([message.threadId ?? null, message.body])).digest('hex');
}

/** Deep-frozen parse result shared between readers; mutators copy before changing it. */
type CachedInbox = { readonly messages: readonly MailMessage[]; readonly checkpoint?: Readonly<PrCheckpoint>; readonly receipts?: readonly ReplyReceipt[];
  readonly mailReceipts?: readonly MailReceipt[] };

/** Filesystem seam so tests can count the calls a read performs. */
export interface MailStoreIo {
  stat(path: string): Promise<FileStamp>;
  readFile(path: string): Promise<string>;
  now(): number;
}

const defaultIo: MailStoreIo = {
  stat: path => stat(path, { bigint: true }),
  readFile: path => readFile(path, 'utf-8'),
  now: () => Date.now(),
};

const MAX_CACHED_INBOXES = 256;
const EMPTY_INBOX: CachedInbox = Object.freeze({ messages: Object.freeze([]) as readonly MailMessage[] });

type CacheEntry = { stamp: FileStamp; inbox: CachedInbox };
/** Keyed by inbox path and shared by every MailStore in the process. */
const inboxCache = new Map<string, CacheEntry>();

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function checkpoint(value: Record<string, unknown>): PrCheckpoint {
  if (value.version !== 1 || typeof value.linkId !== 'string' || !value.linkId || !['in_progress', 'failed', 'passed', 'merged'].includes(String(value.state)) || !Number.isSafeInteger(value.ordinal) || Number(value.ordinal) < 0 || (value.state !== 'merged' && (typeof value.headOid !== 'string' || !value.headOid)) || (value.headOid !== undefined && typeof value.headOid !== 'string')) throw new Error('Invalid PR event checkpoint');
  return value as PrCheckpoint;
}

/**
 * Per-session append-only inbox (inbox.jsonl in the session's data dir).
 * Delivery marking rewrites the file atomically (tmp+rename); files are small.
 */
export class MailStore {
  private readonly resolveDir: (sessionId: string) => string;
  private readonly locks: Map<string, Promise<unknown>> = new Map();

  private readonly io: MailStoreIo;

  constructor(resolveDir: (sessionId: string) => string, io: MailStoreIo = defaultIo) {
    this.resolveDir = resolveDir;
    this.io = io;
  }

  private inboxPath(sessionId: string): string {
    return join(this.resolveDir(sessionId), 'inbox.jsonl');
  }

  /** Serialize file operations per session so appends never race rewrites. */
  private withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(sessionId, next.catch(() => undefined));
    return next;
  }

  /** Old malformed message lines remain ignored; recognized checkpoints fail closed. */
  private async parseInbox(filePath: string): Promise<Inbox> {
    const raw = await this.io.readFile(filePath);
    const messages: MailMessage[] = [];
    let state: PrCheckpoint | undefined;
    const receipts: ReplyReceipt[] = [];
    const mailReceipts: MailReceipt[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch {
        // A broken recognizable metadata record must not silently reset deduplication.
        if (line.includes('pr-event-checkpoint')) throw new Error('Invalid PR event checkpoint');
        if (line.includes('reply-receipt')) throw new Error('Invalid reply receipt');
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const item = value as Record<string, unknown>;
      if (item._ftown === 'pr-event-checkpoint') {
        if (state) throw new Error('Duplicate PR event checkpoint');
        state = checkpoint(item);
      } else if (item._ftown === 'reply-receipt') {
        if (typeof item.id !== 'string' || !browserReplyMessageId.test(item.id) ||
          typeof item.digest !== 'string' || !/^[0-9a-f]{64}$/.test(item.digest)) {
          throw new Error('Invalid reply receipt');
        }
        receipts.push(item as ReplyReceipt);
      } else if (item._ftown === 'mail-receipt') {
        if (typeof item.id === 'string' && typeof item.ts === 'string') mailReceipts.push(item as MailReceipt);
      } else if (typeof item.id === 'string' && typeof item.body === 'string') messages.push(item as unknown as MailMessage);
    }
    return { messages, checkpoint: state, receipts, mailReceipts };
  }

  /**
   * One `stat` per call. The parsed file is reused only while that stat matches the one taken
   * BEFORE the cached read, so a cached parse can never be older than its stamp. The result is
   * frozen: callers that change it must copy first.
   */
  private async readInbox(sessionId: string): Promise<CachedInbox> {
    const filePath = this.inboxPath(sessionId);
    const startedAt = this.io.now();
    let stamp: FileStamp;
    try { stamp = toFileStamp(await this.io.stat(filePath)); }
    catch (error) {
      inboxCache.delete(filePath);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_INBOX;
      throw error;
    }
    const cached = inboxCache.get(filePath);
    if (cached && sameStamp(cached.stamp, stamp)) return cached.inbox;
    inboxCache.delete(filePath);
    const inbox: CachedInbox = deepFreeze(await this.parseInbox(filePath));
    // A file changed within a timestamp tick of this read could keep its stamp through a later
    // rewrite, so only a file that has been quiet for a while is cached; younger files are re-read.
    if (isSettledStamp(stamp, startedAt)) {
      if (inboxCache.size >= MAX_CACHED_INBOXES) for (const oldest of inboxCache.keys()) { inboxCache.delete(oldest); break; }
      inboxCache.set(filePath, { stamp, inbox });
    }
    return inbox;
  }

  private async readAll(sessionId: string): Promise<readonly MailMessage[]> {
    return (await this.readInbox(sessionId)).messages;
  }

  private async replaceInbox(sessionId: string, inbox: Inbox): Promise<void> {
    const filePath = this.inboxPath(sessionId);
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const records = [...(inbox.checkpoint ? [inbox.checkpoint] : []), ...(inbox.receipts ?? []), ...(inbox.mailReceipts ?? []), ...inbox.messages];
    const lines = records.map(record => JSON.stringify(record));
    try {
      await writeFile(tmp, lines.join('\n') + '\n', { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
      await rename(tmp, filePath);
    } catch (error) { await import('node:fs/promises').then(fs => fs.rm(tmp, { force: true })).catch(() => {}); throw error; }
    // Success or failure, the file may have changed: never serve the previous parse again.
    finally { inboxCache.delete(filePath); }
  }

  /** Caller fences the link under the session mutation lock; never creates its directory. */
  async commitPullRequestObservation(sessionId: string, linkId: string, observation: PullRequestObservation): Promise<{ enqueued: boolean; messageId?: string }> {
    if (observation.stale || !observation.checkedAt || observation.reason || !['in_progress', 'failed', 'cancelled', 'passed', 'merged'].includes(observation.state) || (observation.state !== 'merged' && !observation.headOid)) return { enqueued: false };
    return this.withLock(sessionId, async () => {
      const current = await this.readInbox(sessionId);
      const inbox: Inbox = { ...current, messages: [...current.messages] };
      const old = inbox.checkpoint?.linkId === linkId ? inbox.checkpoint : undefined;
      const cancelled = observation.state === 'cancelled', state = (cancelled ? 'failed' : observation.state) as PrCheckpoint['state'];
      if (old?.state === 'merged' || (old && old.state === state && !!old.cancelled === cancelled && old.headOid === observation.headOid)) return { enqueued: false };
      const ordinal = (old?.ordinal ?? 0) + 1;
      inbox.checkpoint = { _ftown: 'pr-event-checkpoint', version: 1, linkId, state, ...(cancelled ? { cancelled } : {}), ordinal, ...(observation.headOid ? { headOid: observation.headOid } : {}) };
      let messageId: string | undefined;
      if (state !== 'in_progress') {
        messageId = `pr-${createHash('sha256').update(JSON.stringify([linkId, ordinal, observation.state, observation.headOid ?? 'merged'])).digest('hex')}`;
        const heading = state === 'merged' ? 'Pull request merged.' : cancelled ? 'A check was cancelled and has not run again.' : state === 'failed' ? 'GitHub rollup checks failed.' : 'GitHub rollup checks passed.';
        const advice = cancelled ? 'If a newer layer or push took its place, nothing is to be done; otherwise run it again.' : state === 'failed' ? 'Inspect the checks and reproduce failures before fixing them within your existing task authorization.' : 'Follow your existing task and user instructions; this notification does not authorize merging or other actions.';
        inbox.messages.push({ id: messageId, ts: new Date().toISOString(), from: 'external', fromName: 'FTown PR updates', to: sessionId, type: state === 'passed' ? 'fyi' : 'message', body: `${heading}\nPR: ${observation.url}\nChecks: ${observation.url}/checks\n${observation.headOid ? `Observed head: ${observation.headOid}\n` : ''}Observed at: ${observation.checkedAt}\n${advice}` });
      }
      await this.replaceInbox(sessionId, inbox);
      return { enqueued: !!messageId, ...(messageId ? { messageId } : {}) };
    });
  }

  /** False when the inbox already received a message with this idempotency key. */
  async append(msg: MailMessage): Promise<boolean> {
    return this.withLock(msg.to, async () => {
      const dir = this.resolveDir(msg.to);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const inbox = await this.readInbox(msg.to);
      if (msg.idempotencyKey) {
        const id = mailIdForKey(msg.idempotencyKey);
        if (inbox.messages.some((existing) => existing.idempotencyKey === msg.idempotencyKey)
          || inbox.mailReceipts?.some((receipt) => receipt.id === id)) return false;
      }
      await this.appendMessage(msg);
      return true;
    });
  }

  private async appendMessage(msg: MailMessage): Promise<void> {
    const filePath = this.inboxPath(msg.to);
    try {
      await appendFile(filePath, JSON.stringify(msg) + '\n', { encoding: 'utf-8', mode: 0o600 });
    } finally { inboxCache.delete(filePath); }
  }

  /** An owner can confirm a committed reply even after the session stops and after inbox compaction. */
  async appendBrowserReply(session: Session, replyId: string, text: string, eventId?: string) {
    const sessionId = session.id;
    const id = 'browser-reply-' + createHash('sha256').update(JSON.stringify([session.bridgeId, sessionId, replyId.toLowerCase()])).digest('hex');
    const msg: MailMessage = { id, ts: new Date().toISOString(), from: 'browser', fromName: 'You', to: sessionId, type: 'message', body: text, ...(eventId && { threadId: eventId }) };
    return this.withLock(sessionId, async () => {
      const inbox = await this.readInbox(sessionId);
      const original = inbox.messages.find(message => message.id === id);
      const digest = original ? replyDigest(original) : inbox.receipts?.find(r => r.id === id)?.digest;
      if (digest !== undefined) {
        return digest === replyDigest(msg) ? { ok: true, id } as const : { ok: false, error: 'Reply ID conflict' } as const;
      }
      if (session.status !== 'running') return { ok: false, error: 'Session unavailable' } as const;
      // The session owns this directory. Never recreate it after removal.
      await this.appendMessage(msg);
      return { ok: true, id, appended: msg } as const;
    });
  }

  /** Keep a digest when the original reply body ages out so stale retries cannot recreate the mail. */
  private async compact(sessionId: string, inbox: CachedInbox, messages: MailMessage[]): Promise<void> {
    let toDrop = messages.length - MAX_STORED_MESSAGES;
    const receipts = [...(inbox.receipts ?? [])];
    const oldest = this.io.now() - MAIL_RECEIPT_TTL_MS;
    const mailReceipts = (inbox.mailReceipts ?? []).filter(receipt => Date.parse(receipt.ts) >= oldest);
    const kept = messages.filter(message => {
      if (toDrop <= 0 || !message.deliveredAt) return true;
      toDrop--;
      if (browserReplyMessageId.test(message.id)) receipts.push({ _ftown: 'reply-receipt', id: message.id, digest: replyDigest(message) });
      else if (message.idempotencyKey && Date.parse(message.ts) >= oldest) mailReceipts.push({ _ftown: 'mail-receipt', id: mailIdForKey(message.idempotencyKey), ts: message.ts });
      return false;
    });
    await this.replaceInbox(sessionId, { ...inbox, receipts, mailReceipts: mailReceipts.slice(-MAX_MAIL_RECEIPTS), messages: kept });
  }

  async listUndelivered(sessionId: string): Promise<MailMessage[]> {
    return this.withLock(sessionId, async () =>
      (await this.readAll(sessionId)).filter((m) => !m.deliveredAt),
    );
  }

  async listUnnudgedWaking(sessionId: string): Promise<MailMessage[]> {
    return this.withLock(sessionId, async () =>
      (await this.readAll(sessionId)).filter(
        (m) => !m.deliveredAt && !m.nudgedAt && !NON_WAKING_MAIL_TYPES.has(m.type),
      ),
    );
  }

  async unreadCount(sessionId: string): Promise<number> {
    return this.withLock(sessionId, async () =>
      (await this.readAll(sessionId)).filter((m) => !m.deliveredAt).length,
    );
  }

  async listAll(sessionId: string, limit: number): Promise<MailMessage[]> {
    return this.withLock(sessionId, async () => {
      const all = await this.readAll(sessionId);
      return limit > 0 ? all.slice(-limit) : all.slice();
    });
  }

  /** Stamp nudgedAt = token on the given un-nudged message ids; returns the newly stamped messages. */
  async markNudged(
    sessionId: string,
    ids: string[],
    token: string = createNudgeToken(this.io.now()),
  ): Promise<MailMessage[]> {
    return this.withLock(sessionId, async () => {
      if (ids.length === 0) {
        return [];
      }
      const inbox = await this.readInbox(sessionId);
      const all = inbox.messages.map((message) => ({ ...message }));
      const wanted = new Set(ids);
      const marked: MailMessage[] = [];
      for (const msg of all) {
        if (wanted.has(msg.id) && !msg.nudgedAt) {
          msg.nudgedAt = token;
          marked.push(msg);
        }
      }
      if (marked.length === 0) {
        return [];
      }
      await this.compact(sessionId, inbox, all);
      return marked;
    });
  }

  /** Clear nudgedAt only on messages in ids whose nudgedAt === token; returns the unstamped messages. */
  async unmarkNudged(
    sessionId: string,
    ids: string[],
    token: string,
  ): Promise<MailMessage[]> {
    return this.withLock(sessionId, async () => {
      if (ids.length === 0 || !token) {
        return [];
      }
      const inbox = await this.readInbox(sessionId);
      const all = inbox.messages.map((message) => ({ ...message }));
      const wanted = new Set(ids);
      const unmarked: MailMessage[] = [];
      for (const msg of all) {
        if (wanted.has(msg.id) && msg.nudgedAt === token) {
          delete msg.nudgedAt;
          unmarked.push(msg);
        }
      }
      if (unmarked.length === 0) {
        return [];
      }
      await this.replaceInbox(sessionId, {
        ...inbox, messages: all,
      });
      return unmarked;
    });
  }

  /**
   * Makes messages unread again that markDelivered returned but nobody received, also when they were compacted meanwhile, and lets
   * them wake their session again. Fails when the folder of the session is gone, and never creates it.
   */
  async unmarkDelivered(sessionId: string, marked: readonly MailMessage[]): Promise<void> {
    if (!marked.length) return;
    await this.withLock(sessionId, async () => {
      const inbox = await this.readInbox(sessionId);
      const all = inbox.messages.map((message) => ({ ...message }));
      for (const { deliveredAt, deliveredVia, nudgedAt: _nudgedAt, ...unread } of marked) {
        const index = all.findIndex((message) => message.id === unread.id);
        if (index >= 0) {
          if (all[index].deliveredAt === deliveredAt && all[index].deliveredVia === deliveredVia) all[index] = unread;
        } else {
          const next = all.findIndex((message) => message.ts > unread.ts);
          all.splice(next < 0 ? all.length : next, 0, unread);
        }
      }
      await this.replaceInbox(sessionId, { ...inbox, messages: all });
    });
  }

  /** Where the mail with this idempotency key is, if the inbox still holds it. */
  async stateOf(sessionId: string, idempotencyKey: string): Promise<'unread' | 'handed_over' | undefined> {
    return this.withLock(sessionId, async () => {
      const message = (await this.readAll(sessionId)).find((entry) => entry.idempotencyKey === idempotencyKey);
      return message && (message.deliveredAt ? 'handed_over' : 'unread');
    });
  }

  /**
   * Takes an unread mail back whose content reached the session another way. A mail already announced becomes `note`, so that the
   * session does not look into an empty inbox. `before` runs once the mail is known to be unread; if it fails, the mail stays.
   */
  async takeBack(sessionId: string, idempotencyKey: string, note: string, before: () => Promise<void>): Promise<'taken' | 'handed_over' | 'none'> {
    return this.withLock(sessionId, async () => {
      const inbox = await this.readInbox(sessionId);
      const message = inbox.messages.find((entry) => entry.idempotencyKey === idempotencyKey);
      if (!message || message.body === note) return 'none';
      if (message.deliveredAt) return 'handed_over';
      await before();
      if (message.nudgedAt) {
        await this.replaceInbox(sessionId, { ...inbox, messages: inbox.messages.map((entry) => entry === message ? { ...entry, body: note } : entry) });
      } else {
        // The key stays known, so the same mail cannot come a second time.
        const mailReceipts = [...(inbox.mailReceipts ?? []), { _ftown: 'mail-receipt' as const, id: mailIdForKey(idempotencyKey), ts: message.ts }];
        await this.replaceInbox(sessionId, { ...inbox, mailReceipts: mailReceipts.slice(-MAX_MAIL_RECEIPTS), messages: inbox.messages.filter((entry) => entry !== message) });
      }
      return 'taken';
    });
  }

  /** Mark the given undelivered ids delivered now; returns the marked messages. Those of `leftOver` may wake their session again. */
  async markDelivered(
    sessionId: string,
    ids: string[],
    via: NonNullable<MailMessage['deliveredVia']>,
    leftOver: string[] = [],
  ): Promise<MailMessage[]> {
    return this.withLock(sessionId, async () => {
      if (ids.length + leftOver.length === 0) {
        return [];
      }
      const inbox = await this.readInbox(sessionId);
      // Copies: the cached messages are frozen and must stay equal to the file if the rewrite fails.
      const all = inbox.messages.map((message) => ({ ...message }));
      const wanted = new Set(ids);
      const now = new Date().toISOString();
      const marked: MailMessage[] = [];
      for (const msg of all) {
        if (wanted.has(msg.id) && !msg.deliveredAt) {
          msg.deliveredAt = now;
          msg.deliveredVia = via;
          marked.push(msg);
        }
      }
      const renewed = all.filter((msg) => !msg.deliveredAt && msg.nudgedAt && leftOver.includes(msg.id));
      for (const msg of renewed) delete msg.nudgedAt;
      if (marked.length + renewed.length === 0) {
        return [];
      }
      // Cap drops oldest DELIVERED messages only — undelivered mail must survive
      // until a session reads it, even if the file temporarily exceeds the cap.
      await this.compact(sessionId, inbox, all);
      return marked;
    });
  }
}
