import { z } from 'zod';
import { createMailMessage, createNudgeToken, type MailMessageInput } from './mail-store.js';
import { createHash, randomBytes } from 'node:crypto';
import { HOOKED_SHELL_TYPES } from './harness-registry.js';
import { createNativeMailWaker, type NativeMailWaker } from './native-mail.js';
import {
  DIGEST_MAX,
  MAIL_TYPES_V2,
  MAX_WAKE_ATTEMPTS,
  NON_WAKING_MAIL_TYPES,
  type DigestProvider,
  type MailCounts,
  type MailEventSink,
  type MailTypeV2,
} from './coordination/contract.js';

import type { MailMessage, Session, ShellType } from './types.js';

export { MAIL_TYPES_V2, MAX_WAKE_ATTEMPTS, NON_WAKING_MAIL_TYPES };

const discussionContext = z.object({
  projectId: z.uuid(),
  homeBridgeId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional(),
}).strict();
export const MAX_MAIL_BODY_LENGTH = 64 * 1024;
export const MAX_INBOX_RESPONSE_BYTES = 200_000;
export const MAX_INBOX_PAGE_BYTES = 32_000;
export const MAX_MAIL_CHUNK_CHARS = 7_000;
export const MAIL_CONTINUATION_TTL_MS = 15 * 60_000;
export const MAX_MAIL_CONTINUATIONS_PER_SESSION = 4;
const INBOX_PAGE_OVERHEAD_BYTES = Buffer.byteLength(JSON.stringify({ messages: [], moreAvailable: false,
  nextOffset: Number.MAX_SAFE_INTEGER, oversizedMessages: [] }));
const requiresContinuation = (message: MailMessage): boolean =>
  Buffer.byteLength(JSON.stringify(message)) + INBOX_PAGE_OVERHEAD_BYTES >= MAX_INBOX_PAGE_BYTES;
export const MAX_MAIL_WAIT_SECONDS = 30;
export const MAIL_NUDGE_DELAY_MS = 5_000;
// Hooked agents (claude/codex and claude flavors) get mail through their Stop
// pump; the nudge is only a safety net for them, so wait much longer before
// typing into their pane — fast nudges race the pump and queue stale prompts.
export const MAIL_NUDGE_DELAY_HOOKED_MS = 60_000;
export const MAIL_NUDGE_MIN_INTERVAL_MS = 30_000;
// While an agent is mid-turn its Stop hook pump delivers mail at turn end, so
// nudging would only queue a stale prompt; re-check periodically in case the
// turn never reaches Stop, and ignore busy markers old enough to be a crash.
export const MAIL_NUDGE_BUSY_RECHECK_MS = 60_000;
export const AGENT_BUSY_STALE_MS = 30 * 60_000;
// Hooked harnesses with no native wake (e.g. antigravity) set the busy marker on
// every PreToolUse/PostToolUse/UserPromptSubmit and clear it only on a posted
// Stop; a hook error or timeout can leave the marker stuck, and their Stop-drain
// keeps the turn going, so treat the marker as stale far sooner than the 30
// minute crash window. Harnesses with a native wake keep the long window.
export const HOOKED_BUSY_STALE_MS = 120_000;
export const NATIVE_WAKE_LEASE_MS = 30_000;
/** Leading literals of every ftown-originated prompt (bridge or installed plugin). Trimmed prompts starting with one are injected. */
export const INJECTED_PROMPT_PREFIXES = ['[ftown msg from ', '[ftown mail]', 'FTown mail may be available.'] as const;
/** Claude starts a turn with this by itself when a background task ends. Nobody has answered anything then. */
const TASK_ENDED_PREFIX = '<task-notification>';
export const MAIL_WAKE_TEXT = `${INJECTED_PROMPT_PREFIXES[2]} If this prompt's hooks supplied [ftown mail], process that mail without reading it again. Otherwise run \`ftown harness mail read\` once; if no mail is returned, no action is needed.`;
/** The opencode plugin's effective wake prompt; mirrored by the static asset (asset-tested). */
export const OPENCODE_MAIL_WAKE_TEXT = `${INJECTED_PROMPT_PREFIXES[1]} You have new ftown mail — run \`ftown harness mail read\` to read it.`;
export interface NativeWakeRegistration { adapter: 'claude-mod' | 'opencode'; nativeSessionId: string }
export class NativeWakeRegistrationError extends Error {
  constructor(readonly status: 400 | 409, message: string) { super(message); }
}
export function parseNativeWakeRegistration(query: URLSearchParams): NativeWakeRegistration | undefined {
  const adapter = query.get('adapter');
  const nativeSessionId = query.get('nativeSessionId');
  if (adapter === null && nativeSessionId === null) return undefined;
  if ((adapter !== 'claude-mod' && adapter !== 'opencode') || !nativeSessionId
    || nativeSessionId.length > 200 || !/^[a-zA-Z0-9_-]+$/.test(nativeSessionId)
    || query.getAll('adapter').length !== 1 || query.getAll('nativeSessionId').length !== 1
    || query.get('peek') !== '1' || query.get('wait') !== '0') {
    throw new NativeWakeRegistrationError(400, 'Native wake registration requires peek=1, wait=0, adapter and nativeSessionId');
  }
  return { adapter, nativeSessionId };
}

export const MAIL_TYPES: ReadonlyArray<MailMessage['type']> = MAIL_TYPES_V2;

const NUDGE_COUNT_ORDER: ReadonlyArray<MailTypeV2> = ['task', 'escalation', 'result', 'message'];

export function countMailTypes(messages: readonly MailMessage[]): MailCounts {
  const counts: MailCounts = {};
  for (const msg of messages) {
    if (NON_WAKING_MAIL_TYPES.has(msg.type)) continue;
    counts[msg.type] = (counts[msg.type] ?? 0) + 1;
  }
  return counts;
}

export function formatNudgeText(counts: MailCounts, digest?: string | null): string {
  const parts: string[] = [];
  let total = 0;
  for (const type of NUDGE_COUNT_ORDER) {
    const count = counts[type] ?? 0;
    if (count > 0) {
      total += count;
      parts.push(`${count} ${type}`);
    }
  }
  const base = `[ftown] ${total} new mail (${parts.join(', ')}) — run: ftown harness mail read`;
  const trimmedDigest = typeof digest === 'string' ? sanitizeMessageText(digest).slice(0, DIGEST_MAX) : '';
  return trimmedDigest ? `${base} | ${trimmedDigest}` : base;
}

export const NUDGE_TEXT = formatNudgeText;

// Composer TUIs detect pastes by input arrival rate; the submit CR must come well
// after that window or it is treated as a pasted newline.
const COMPOSER_PASTE_SETTLE_MS = 600;

function usesExtensionMailListener(session: Session): boolean {
  return session.shellType === 'pi' || session.shellType === 'omp';
}

// Messages are sanitized to a single line, so a delayed plain CR submits everywhere.
// (ESC+CR reads as Alt+Enter — insert newline — on current Claude Code.)
function submitSuffixFor(_shellType: ShellType | undefined): string {
  return '\r';
}

// Strip control chars and collapse whitespace so a message cannot inject keystrokes.
export function sanitizeMessageText(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Pending long-poll request for a session's inbox. */
interface MailWaiter {
  /** False when the wait was already over: then nobody gets these messages. */
  deliver: (messages: MailMessage[]) => boolean;
  receipt?: Promise<boolean>;
}

/** What one answer takes from the unread mail, oldest first. */
interface MailPage {
  selected: Array<{ message: MailMessage; tooLarge: boolean }>;
  leftOver: MailMessage[];
}
/** `undo` makes the messages unread again. It is called in turn (withSelection). */
interface TakenMail { messages: MailMessage[]; undo: () => Promise<void> }

const NOTICE_BYTES = 1_000;
const deliveredBytes = (message: MailMessage) =>
  Buffer.byteLength(JSON.stringify({ ...message, deliveredAt: message.ts, deliveredVia: 'drain' })) + 1;

/**
 * As much as fits into one answer. A message that never fits is announced once: by a wake-up or, here, by a notice. Both set
 * nudgedAt. After that it holds nothing up, and stays unread for `ftown harness mail read`.
 */
function choosePage(undelivered: readonly MailMessage[]): MailPage {
  const page: MailPage = { selected: [], leftOver: [] };
  const empty = Buffer.byteLength(JSON.stringify({ messages: [] })), limit = MAX_INBOX_RESPONSE_BYTES;
  let bytes = empty;
  for (const message of undelivered) {
    const own = deliveredBytes(message), tooLarge = empty + own > limit;
    if (tooLarge && message.nudgedAt) continue;
    const size = tooLarge ? NOTICE_BYTES : own;
    if (page.leftOver.length || bytes + size > limit) { if (!tooLarge) page.leftOver.push(message); continue; }
    page.selected.push({ message, tooLarge });
    bytes += size;
  }
  return page;
}

function tooLargeNotice(message: MailMessage): MailMessage {
  const from = (message.fromName ?? message.from).slice(0, 100);
  return { id: `notice-${message.id}`, ts: message.ts, from: 'external', fromName: 'FTown', to: message.to, type: message.type,
    body: `A mail from ${from} is too large to show here. Read it with: ftown harness mail read` };
}
const CODEX_MAIL_WAKE_TEXT = '[ftown mail] You have new ftown mail. Run `ftown harness mail read` to read it.';
const nativeIdentity = (session: Session) => `${session.shellType}:${session.shellType === 'codex' ? session.codexSessionId ?? '' : session.museSessionId ?? ''}`;

/** The slice of SessionStore the mail engine needs. */
export interface MailDeliverySessionStore {
  loadSession(sessionId: string): Promise<Session | null>;
  listSessions(): Promise<Session[]>;
}

/** The slice of MailStore the mail engine needs. */
export interface MailDeliveryMailStore {
  append(msg: MailMessage): Promise<boolean | void>;
  listUndelivered(sessionId: string): Promise<MailMessage[]>;
  listUnnudgedWaking(sessionId: string): Promise<MailMessage[]>;
  listAll(sessionId: string, limit: number): Promise<MailMessage[]>;
  markDelivered(
    sessionId: string,
    ids: string[],
    via: NonNullable<MailMessage['deliveredVia']>,
    leftOver?: string[],
  ): Promise<MailMessage[]>;
  unmarkDelivered(sessionId: string, marked: readonly MailMessage[]): Promise<void>;
  takeBack(sessionId: string, idempotencyKey: string, note: string, before: () => Promise<void>): Promise<'taken' | 'handed_over' | 'none'>;
  markNudged(sessionId: string, ids: string[], token?: string): Promise<MailMessage[]>;
  unmarkNudged(sessionId: string, ids: string[], token: string): Promise<MailMessage[]>;
}

/** The slice of ProcessRunner the mail engine needs. */
export interface MailDeliveryRunner {
  isRunning(sessionId: string): boolean;
  write(sessionId: string, data: string): boolean;
}

/** Timer handle as returned by the injected setTimeout (Node's supports unref). */
export type MailTimerHandle = { unref?: () => void };

export interface MailDeliveryOptions {
  store?: MailDeliverySessionStore | null;
  mailStore?: MailDeliveryMailStore | null;
  runner?: MailDeliveryRunner | null;
  /** Clock seam — defaults to the real Date.now/setTimeout/clearTimeout. */
  now?: () => number;
  monotonicNow?: () => number;
  setTimeout?: (fn: () => void, ms: number) => MailTimerHandle;
  clearTimeout?: (handle: MailTimerHandle) => void;
  nativeWake?: NativeMailWaker;
}

/** Mail fields a sender may set, after validation. */
export type MailInput = Omit<MailMessageInput, 'to'> & { discussionProject?: string };

/** The one validation of incoming mail, also applied before mail is queued for another bridge. */
export function parseMailInput(body: Record<string, unknown>): { ok: true; mail: MailInput } | { ok: false; error: string } {
  const text = body.body;
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Missing body' };
  if (text.length > MAX_MAIL_BODY_LENGTH) return { ok: false, error: `Body too long (max ${MAX_MAIL_BODY_LENGTH} chars)` };
  if (body.type !== undefined && (typeof body.type !== 'string' || !MAIL_TYPES.includes(body.type as MailMessage['type']))) {
    return { ok: false, error: `Invalid type (expected one of: ${MAIL_TYPES.join(', ')})` };
  }
  const field = (name: string) => {
    const value = body[name];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  const from = field('from') ?? 'external', threadId = field('threadId'), idempotencyKey = field('idempotencyKey');
  if (idempotencyKey && idempotencyKey.length > 512) return { ok: false, error: 'Idempotency key too long (max 512 chars)' };
  const discussion = body.discussion === undefined ? undefined : discussionContext.safeParse(body.discussion);
  if (discussion && (!discussion.success || from !== 'project-discussion' || !z.uuid().safeParse(threadId).success)) {
    return { ok: false, error: 'Invalid discussion notification' };
  }
  return { ok: true, mail: { from, fromName: field('fromName'), type: (body.type as MailMessage['type'] | undefined) ?? 'message',
    threadId, idempotencyKey, body: text, ...(discussion?.success && { discussion: discussion.data }),
    ...(typeof body.discussionProject === 'string' && { discussionProject: body.discussionProject }) } };
}

export type AcceptMailResult = { ok: true; id: string } | { ok: false; error: string };

export type InboxReadResult =
  | { kind: 'immediate'; messages: MailMessage[]; moreAvailable?: boolean; nextOffset?: number | null;
      oversizedMessages?: Array<{ id: string; serializedBytes: number; index: number }> }
  | { kind: 'longpoll'; messages: Promise<MailMessage[]>; abandon: () => void };

export interface MailContentPart {
  offset: number;
  chunk: string;
  totalChars: number;
  nextOffset: number | null;
}
export interface MailContinuation {
  messageId: string;
  body: MailContentPart;
  metadata: MailContentPart;
  nextCursor: string | null;
  completionToken: string | null;
}
interface MailReadTicket {
  sessionId: string; mailId: string; bodyOffset: number; metadataOffset: number; fingerprint: string;
  expires: number; kind: 'continue' | 'complete';
}

/**
 * The bridge's mail-delivery engine, extracted from the HTTP router so its
 * timing logic (long-poll waiters, nudge debounce/rate-limit/busy-recheck,
 * composer-paste injection) is unit-testable with a controlled clock.
 *
 * Owns ALL mail state: one long-poll waiter per session, nudge timers,
 * pending-nudge sender labels, last-nudge timestamps, and agent busy markers.
 * The HTTP server keeps route parsing/response writing and delegates here.
 */
export class MailDeliveryService {
  private store: MailDeliverySessionStore | null;
  private mailStore: MailDeliveryMailStore | null;
  private runner: MailDeliveryRunner | null;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => MailTimerHandle;
  private readonly clearTimeoutFn: (handle: MailTimerHandle) => void;

  private mailWaiters: Map<string, MailWaiter> = new Map();
  private nudgeTimers: Map<string, MailTimerHandle> = new Map();
  private pendingNudgeFrom: Map<string, string> = new Map();
  private lastNudgeAt: Map<string, number> = new Map();
  private agentBusySince: Map<string, number> = new Map();
  private agentBusyEvent: Map<string, 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit'> = new Map();
  private nativeLeases = new Map<string, NativeWakeRegistration & { until: number }>();
  private selectionLocks = new Map<string, Promise<void>>();
  private codexClaims = new Map<string, Set<string>>();
  private codexRetryAt = new Map<string, number>();
  private batchAttempts = new Map<string, { key: string; count: number }>();
  private museNativeTried = new Map<string, string>();
  private wakeLocks = new Map<string, Promise<void>>();
  private mailReadTickets = new Map<string, MailReadTicket>();
  private wakeControllers = new Map<string, AbortController>();
  private legacyReadyAt = new Map<string, number>();
  private lastInjection = new Map<string, { text: string; at: number }>();
  private lastInjectionMonotonic = new Map<string, number>();
  private digestProvider: DigestProvider | null = null;
  private eventSink: MailEventSink | null = null;
  private stopped = false;
  private dependencyEpoch = 0;
  private readonly nativeWake: NativeMailWaker;

  constructor(options: MailDeliveryOptions = {}) {
    this.store = options.store ?? null;
    this.mailStore = options.mailStore ?? null;
    this.runner = options.runner ?? null;
    this.now = options.now ?? (() => Date.now());
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.setTimeoutFn = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeout ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.nativeWake = options.nativeWake ?? createNativeMailWaker();
  }

  setStore(store: MailDeliverySessionStore): void {
    if (this.store !== store) this.invalidateRecovery();
    this.store = store;
  }

  async hasResultFrom(recipient: string, sender: string): Promise<boolean> {
    return !!(await this.mailStore?.listAll(recipient, 0))?.some(message => message.from === sender && message.type === 'result');
  }

  setMailStore(mailStore: MailDeliveryMailStore): void {
    if (this.mailStore !== mailStore) this.invalidateRecovery();
    this.mailStore = mailStore;
  }

  setRunner(runner: MailDeliveryRunner): void {
    if (this.runner !== runner) this.invalidateRecovery();
    this.runner = runner;
  }

  setDigestProvider(p: DigestProvider): void {
    this.digestProvider = p;
  }

  setEventSink(s: MailEventSink): void {
    this.eventSink = s;
  }

  private invalidateRecovery(): void {
    this.dependencyEpoch++;
    for (const timer of this.nudgeTimers.values()) this.clearTimeoutFn(timer);
    this.nudgeTimers.clear();
    this.batchAttempts.clear();
    this.museNativeTried.clear();
    this.mailReadTickets.clear();
    for (const controller of this.wakeControllers.values()) controller.abort();
  }

  /** Re-arm the existing wake path when an attached receiver becomes available.
   * The mailbox remains the consumption authority; recovery only sends a pointer.
   */
  async recoverPendingMail(sessionId: string): Promise<void> {
    const { store, mailStore, runner, dependencyEpoch } = this;
    const current = () => !this.stopped && dependencyEpoch === this.dependencyEpoch;
    if (!current() || !store || !mailStore || !runner || !runner.isRunning(sessionId)) return;
    const session = await store.loadSession(sessionId);
    if (!current() || !session || session.status !== 'running' || usesExtensionMailListener(session)
      || !runner.isRunning(sessionId)) return;
    const pending = await mailStore.listUnnudgedWaking(sessionId);
    if (!current() || !pending.length || !runner.isRunning(sessionId)) return;
    // Reads may have raced deletion/stop or an inbox drain. The wake path checks
    // them again immediately before dispatch, including native capability probes.
    const legacyDelay = HOOKED_SHELL_TYPES.has(session.shellType ?? 'claude')
      ? MAIL_NUDGE_DELAY_HOOKED_MS : MAIL_NUDGE_DELAY_MS;
    if (!this.legacyReadyAt.has(sessionId)) this.legacyReadyAt.set(sessionId, this.monotonicNow() + legacyDelay);
    const sender = this.pendingNudgeFrom.get(sessionId) ?? pending[0].fromName ?? pending[0].from;
    this.scheduleMailNudge(sessionId, sender,
      session.shellType === 'codex' || session.shellType === 'muse' ? MAIL_NUDGE_DELAY_MS : legacyDelay);
  }

  /** Both the session store and the mail store are wired. */
  isReady(): boolean {
    return this.store !== null && this.mailStore !== null;
  }

  /** Clear all timers and resolve every pending long poll with []. */
  stop(): void {
    this.stopped = true;
    this.invalidateRecovery();
    for (const timer of this.nudgeTimers.values()) this.clearTimeoutFn(timer);
    this.nudgeTimers.clear();
    for (const waiter of [...this.mailWaiters.values()]) waiter.deliver([]);
    this.mailWaiters.clear();
    this.nativeLeases.clear();
    this.legacyReadyAt.clear();
    this.codexRetryAt.clear();
    this.batchAttempts.clear();
    this.museNativeTried.clear();
    this.lastInjection.clear();
    this.lastInjectionMonotonic.clear();
    for (const controller of this.wakeControllers.values()) controller.abort();
    this.wakeControllers.clear();
  }

  private pluginIdentity(session: Session, adapter: NativeWakeRegistration['adapter']): string | undefined {
    if (adapter === 'opencode') return session.shellType === 'opencode' ? session.opencodeSessionId : undefined;
    return ['claude', 'zai', 'kimi', 'deepseek', 'fireworks'].includes(session.shellType ?? 'claude')
      ? session.claudeSessionId : undefined;
  }

  registerNativeWake(session: Session, registration: NativeWakeRegistration): void {
    if (this.stopped || session.status !== 'running' || !this.runner?.isRunning(session.id)
      || this.pluginIdentity(session, registration.adapter) !== registration.nativeSessionId) {
      this.nativeLeases.delete(session.id);
      throw new NativeWakeRegistrationError(409, 'Native wake session identity or running process does not match');
    }
    this.nativeLeases.set(session.id, { ...registration, until: this.monotonicNow() + NATIVE_WAKE_LEASE_MS });
  }

  private pluginLeaseRemaining(session: Session): number {
    const lease = this.nativeLeases.get(session.id);
    if (!lease) return 0;
    if (session.status !== 'running' || !this.runner?.isRunning(session.id)
      || this.pluginIdentity(session, lease.adapter) !== lease.nativeSessionId || lease.until <= this.monotonicNow()) {
      this.nativeLeases.delete(session.id);
      return 0;
    }
    return lease.until - this.monotonicNow();
  }

  private async withSelection<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.selectionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => held);
    this.selectionLocks.set(sessionId, tail);
    await previous;
    try { return await fn(); }
    finally {
      release();
      if (this.selectionLocks.get(sessionId) === tail) this.selectionLocks.delete(sessionId);
    }
  }

  private available(sessionId: string, messages: MailMessage[]): MailMessage[] {
    const claimed = this.codexClaims.get(sessionId);
    return claimed?.size ? messages.filter(message => !claimed.has(message.id)) : messages;
  }

  /** Hook activity (UserPromptSubmit/PreToolUse/PostToolUse): the agent is mid-turn.
   *  The event name is kept because the staleness window depends on it: PreToolUse
   *  can precede a single tool call far longer than HOOKED_BUSY_STALE_MS, while a
   *  fresh PostToolUse/UserPromptSubmit means a new turn boundary is imminent. */
  markAgentBusy(sessionId: string, event?: 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit'): void {
    this.agentBusySince.set(sessionId, this.monotonicNow());
    if (event !== undefined) this.agentBusyEvent.set(sessionId, event);
  }

  /** Hook Stop: the agent's turn ended (the injection record is kept). */
  markAgentIdle(sessionId: string): void {
    this.agentBusySince.delete(sessionId);
    this.agentBusyEvent.delete(sessionId);
  }

  /** Hook SessionEnd / session removal: forget the injection record. */
  markSessionEnded(sessionId: string): void {
    this.lastInjection.delete(sessionId);
    this.lastInjectionMonotonic.delete(sessionId);
  }

  /** Last bridge-submitted text for a session (PTY nudge or native wake), if any. */
  lastPromptInjection(sessionId: string): { text: string; at: number } | undefined {
    return this.lastInjection.get(sessionId);
  }

  private recordInjection(sessionId: string, text: string): void {
    this.lastInjection.set(sessionId, { text, at: this.now() });
    this.lastInjectionMonotonic.set(sessionId, this.monotonicNow());
  }

  /** Let the API server record an opencode/claude-mod plugin handoff (mail handed to the plugin). */
  async notePluginHandoff(sessionId: string): Promise<void> {
    this.recordInjection(sessionId, OPENCODE_MAIL_WAKE_TEXT);
    const existingTimer = this.nudgeTimers.get(sessionId);
    if (existingTimer) {
      this.clearTimeoutFn(existingTimer);
      this.nudgeTimers.delete(sessionId);
    }
    this.pendingNudgeFrom.delete(sessionId);
    const mailStore = this.mailStore;
    if (!mailStore) return;
    const token = createNudgeToken(this.now());
    try {
      const snapshot = await mailStore.listUnnudgedWaking(sessionId);
      const undeliveredWaking = this.wakeLocks.has(sessionId)
        ? (await mailStore.listUndelivered(sessionId)).filter((m) => !NON_WAKING_MAIL_TYPES.has(m.type))
        : snapshot;
      const batchIds = Array.from(new Set([...snapshot.map((m) => m.id), ...undeliveredWaking.map((m) => m.id)]));
      if (batchIds.length === 0) return;
      await this.withSelection(sessionId, async () => {
        await mailStore.markNudged(sessionId, batchIds, token);
      });
      const inFlightWake = this.wakeLocks.get(sessionId);
      if (inFlightWake) {
        void inFlightWake
          .then(async () => {
            const retryTimer = this.nudgeTimers.get(sessionId);
            if (retryTimer) {
              this.clearTimeoutFn(retryTimer);
              this.nudgeTimers.delete(sessionId);
            }
            this.pendingNudgeFrom.delete(sessionId);
            await this.withSelection(sessionId, async () => {
              await mailStore.markNudged(sessionId, batchIds, token);
            });
          })
          .catch((err) => {
            console.error('[MailDelivery] Plugin handoff stamp failed:', err instanceof Error ? err.message : String(err));
          });
      }
    } catch (err) {
      console.error('[MailDelivery] Plugin handoff stamp failed:', err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Whether a UserPromptSubmit hook payload was submitted by ftown itself (bridge or installed plugin).
   * Generic over harnesses: any `prompt` string counts as prompt text. A human typing a marker at
   * the start is treated as injected (accepted false positive); a marker merely contained mid-text is human.
   */
  isInjectedPrompt(sessionId: string, hookData: Record<string, unknown>): boolean {
    const rawPrompt = typeof hookData.prompt === 'string' ? hookData.prompt : '';
    const last = this.lastInjection.get(sessionId);
    if (rawPrompt.trim().length > 0) {
      const trimmed = rawPrompt.trim();
      if ([...INJECTED_PROMPT_PREFIXES, TASK_ENDED_PREFIX].some((prefix) => trimmed.startsWith(prefix))) return true;
      const firstLine = last?.text.split('\n')[0]?.trim() ?? '';
      if (firstLine && trimmed.startsWith(firstLine)) return true;
      return false;
    }
    if (!last) return false;
    // One-shot: the first no-prompt hook consumes the record; the timed rule
    // for hooks carrying text is not consumed.
    if (this.monotonicNow() - (this.lastInjectionMonotonic.get(sessionId) ?? -Infinity) < 15_000) {
      this.lastInjection.delete(sessionId);
      this.lastInjectionMonotonic.delete(sessionId);
      return true;
    }
    return false;
  }

  // Plain shells would execute the message as a command; deliver it as a quoted no-op
  // (`: '...'`) — interactive zsh has no '#' comments by default.
  // origin 'human' deliveries (dashboard-typed text, if any) must not record an injection.
  // Recorded BEFORE the first write: the prompt hook can fire before the settle
  // delays finish, and a stale record after a failed write is acceptable.
  async injectPtyLine(
    session: Session,
    sender: string,
    text: string,
    options?: { origin?: 'injected' | 'human'; onFirstWrite?: () => void },
  ): Promise<boolean> {
    if (this.stopped || !this.runner) return false;
    const epoch = this.dependencyEpoch;
    const isAgent = session.shellType && session.shellType !== 'shell';
    const safeSender = sender.replace(/['\r\n]/g, '');
    const line = isAgent
      ? `${INJECTED_PROMPT_PREFIXES[0]}${safeSender}] ${text}`
      : `: '${INJECTED_PROMPT_PREFIXES[0]}${safeSender}] ${text.replace(/'/g, '')}'`;
    if (options?.origin !== 'human') this.recordInjection(session.id, line);
    if (!this.runner.write(session.id, line)) return false;
    options?.onFirstWrite?.();
    // Composer TUIs detect pastes by input arrival rate; the submit CR must come well
    // after that window or it is treated as a pasted newline.
    await this.delay(COMPOSER_PASTE_SETTLE_MS);
    if (this.stopped || epoch !== this.dependencyEpoch) return false;
    if (!this.runner.write(session.id, submitSuffixFor(session.shellType))) return false;
    if (isAgent) {
      // Retry Enter separately after the same settle window so it cannot become
      // part of the first paste/submit batch.
      await this.delay(COMPOSER_PASTE_SETTLE_MS);
      if (this.stopped || epoch !== this.dependencyEpoch) return false;
      if (!this.runner.write(session.id, submitSuffixFor(session.shellType))) return false;
    }
    return true;
  }

  /**
   * Store incoming mail for a session: validate, append, then either kick the
   * session's long-poll waiter or schedule an idle nudge.
   * `quiet`: the content is on its way to the session by another way too, so a waiting reader is not handed the mail at once.
   */
  async acceptMail(session: Session, body: Record<string, unknown>, quiet = false): Promise<AcceptMailResult> {
    if (!this.mailStore) {
      return { ok: false, error: 'Mail store not ready' };
    }

    const parsed = parseMailInput(body);
    if (!parsed.ok) return parsed;
    const { discussionProject: _checkedByRoute, ...mail } = parsed.mail;
    const msg = createMailMessage({ ...mail, to: session.id });
    if (await this.mailStore.append(msg) !== false) await this.notifyAccepted(session, msg, quiet);
    // A repeated delivery already produced its events; only make sure the unread original still wakes the session.
    else await this.notifyCommittedMail(session, msg.fromName ?? msg.from);
    return { ok: true, id: msg.id };
  }

  /** Emit delivery events and wake the recipient only for newly committed mail. */
  async notifyAccepted(session: Session, msg: MailMessage, quiet = false): Promise<void> {
    if (this.eventSink) {
      const sink = this.eventSink;
      try {
        void Promise.resolve(sink.onAccepted(msg, session)).catch((err) => {
          console.error('[MailDelivery] Event sink failed:', err instanceof Error ? err.message : String(err));
        });
      } catch (err) {
        console.error('[MailDelivery] Event sink failed:', err instanceof Error ? err.message : String(err));
      }
    }
    await this.notifyCommittedMail(session, msg.fromName ?? msg.from, false, quiet);
  }

  /** Wake existing consumers for committed unread mail without appending it again. */
  async notifyCommittedMail(session: Session, sender: string, requireRunning = false, quiet = false): Promise<void> {
    const mailStore = this.mailStore;
    if (!mailStore || this.stopped || this.closing) return;
    let hadWaiter = false, pending = false;
    await this.withSelection(session.id, async () => {
      if (requireRunning) {
        const current = await this.store?.loadSession(session.id);
        if (!current || current.status !== 'running' || !this.runner?.isRunning(session.id) || this.stopped) return;
        session = current;
      }
      // A quiet mail is left to the nudge, and to the waiting reader when its poll ends.
      const waiter = quiet ? undefined : this.mailWaiters.get(session.id);
      hadWaiter = !!waiter;
      if (waiter) {
        const page = choosePage(await mailStore.listUndelivered(session.id));
        if (this.mailWaiters.get(session.id) === waiter && page.selected.length > 0) await this.handTo(session, waiter, page);
      }
      pending = (await mailStore.listUnnudgedWaking(session.id)).length > 0;
    });
    if (pending && (!hadWaiter || session.shellType === 'codex') && !usesExtensionMailListener(session)) {
      const legacyDelay = HOOKED_SHELL_TYPES.has(session.shellType ?? 'claude')
        ? MAIL_NUDGE_DELAY_HOOKED_MS : MAIL_NUDGE_DELAY_MS;
      if (!this.pendingNudgeFrom.has(session.id)) this.legacyReadyAt.set(session.id, this.monotonicNow() + legacyDelay);
      const nudgeDelay = session.shellType === 'codex' || session.shellType === 'muse' ? MAIL_NUDGE_DELAY_MS : legacyDelay;
      this.scheduleMailNudge(session.id, sender, nudgeDelay);
    }
  }

  /** Explicit consumer acknowledgment, serialized with competing inbox selections. */
  async acknowledgeMail(sessionId: string, ids: string[], completionToken?: string): Promise<MailMessage[]> {
    const mailStore = this.mailStore;
    if (!mailStore) return [];
    return this.withSelection(sessionId, async () => {
      this.expireMailReadTickets();
      const selected = (await mailStore.listAll(sessionId, 0)).filter(message => ids.includes(message.id));
      if (completionToken !== undefined) {
        const ticket = this.mailReadTickets.get(completionToken);
        if (ids.length !== 1 || !ticket || ticket.kind !== 'complete' || ticket.sessionId !== sessionId || ticket.mailId !== ids[0]
          || selected.length !== 1 || this.mailFingerprint(selected[0]) !== ticket.fingerprint) throw new RangeError('Invalid or expired mail completion token');
        this.mailReadTickets.delete(completionToken);
      } else if (selected.some(requiresContinuation)) {
        throw new RangeError('Oversized mail requires a completion token');
      }
      return mailStore.markDelivered(sessionId, ids, 'cli');
    });
  }

  /** Takes an unread mail back, in turn with every hand-over: exactly one of the two gets it. */
  async takeBackMail(sessionId: string, idempotencyKey: string, note: string, before: () => Promise<void>): Promise<'taken' | 'handed_over' | 'none'> {
    const mailStore = this.mailStore;
    if (!mailStore) return 'none';
    return this.withSelection(sessionId, () => mailStore.takeBack(sessionId, idempotencyKey, note, before));
  }

  private mailFingerprint(message: MailMessage): string {
    const { body, ...metadata } = message;
    return createHash('sha256').update(String(body.length)).update(':').update(body).update(JSON.stringify(metadata)).digest('hex');
  }

  private expireMailReadTickets(): void {
    for (const [token, ticket] of this.mailReadTickets) if (ticket.expires <= this.monotonicNow()) this.mailReadTickets.delete(token);
  }

  private issueMailReadTicket(ticket: MailReadTicket): string {
    const sessionTokens = [...this.mailReadTickets].filter(([, existing]) => existing.sessionId === ticket.sessionId);
    for (const [token] of sessionTokens.slice(0, Math.max(0, sessionTokens.length - MAX_MAIL_CONTINUATIONS_PER_SESSION + 1))) this.mailReadTickets.delete(token);
    const token = randomBytes(32).toString('base64url');
    this.mailReadTickets.set(token, ticket);
    return token;
  }

  /** Opaque one-time cursors prove contiguous body and exact metadata progress. */
  async readMailChunk(sessionId: string, mailId: string, cursor?: string): Promise<MailContinuation | null> {
    return this.withSelection(sessionId, async () => {
      this.expireMailReadTickets();
      const ticket = cursor === undefined ? undefined : this.mailReadTickets.get(cursor);
      if (cursor !== undefined && (!ticket || ticket.kind !== 'continue' || ticket.sessionId !== sessionId || ticket.mailId !== mailId)) {
        throw new RangeError('Invalid, replayed or expired mail cursor');
      }
      const message = (await this.mailStore?.listAll(sessionId, 0))?.find(entry => entry.id === mailId);
      if (!message) return null;
      const fingerprint = this.mailFingerprint(message);
      if (ticket && ticket.fingerprint !== fingerprint) throw new RangeError('Mail changed; restart continuation');
      const { body, ...metadata } = message;
      const metadataJson = JSON.stringify(metadata);
      const part = (content: string, offset: number): MailContentPart => {
        const chunk = content.slice(offset, offset + MAX_MAIL_CHUNK_CHARS);
        const next = offset + chunk.length;
        return { offset, chunk, totalChars: content.length, nextOffset: next < content.length ? next : null };
      };
      const bodyPart = part(body, ticket?.bodyOffset ?? 0);
      const metadataPart = part(metadataJson, ticket?.metadataOffset ?? 0);
      if (cursor !== undefined) this.mailReadTickets.delete(cursor);
      const complete = bodyPart.nextOffset === null && metadataPart.nextOffset === null;
      const next = this.issueMailReadTicket({ sessionId, mailId, fingerprint, kind: complete ? 'complete' : 'continue',
        bodyOffset: bodyPart.nextOffset ?? body.length, metadataOffset: metadataPart.nextOffset ?? metadataJson.length,
        expires: this.monotonicNow() + MAIL_CONTINUATION_TTL_MS });
      return { messageId: mailId, body: bodyPart, metadata: metadataPart, nextCursor: complete ? null : next, completionToken: complete ? next : null };
    });
  }

  /** Marks a page as read. Called in turn (withSelection). */
  private async takePage(sessionId: string, page: MailPage, via: 'poll' | 'drain'): Promise<TakenMail> {
    const mailStore = this.mailStore!;
    const ids = (tooLarge: boolean) => page.selected.filter(entry => entry.tooLarge === tooLarge).map(entry => entry.message.id);
    const marked = await mailStore.markDelivered(sessionId, ids(false), via, page.leftOver.map(message => message.id));
    const large = ids(true), token = createNudgeToken(this.now());
    // Without this memory the notice would come again and again: then rather none now.
    const announced = large.length ? await mailStore.markNudged(sessionId, large, token).catch(() => []) : [];
    const messages = page.selected.flatMap(({ message, tooLarge }) => {
      const found = (tooLarge ? announced : marked).find(entry => entry.id === message.id);
      return found ? [tooLarge ? tooLargeNotice(found) : found] : [];
    });
    return { messages, undo: async () => {
      await mailStore.unmarkDelivered(sessionId, marked);
      if (announced.length) await mailStore.unmarkNudged(sessionId, large, token);
    } };
  }

  /** Gives a page to a waiting reader. Called in turn (withSelection). */
  private async handTo(session: Session, waiter: MailWaiter, page: MailPage): Promise<void> {
    const taken = await this.takePage(session.id, page, 'poll');
    const accepted = waiter.deliver(taken.messages);
    if (accepted) this.followReceipt(session, taken, waiter.receipt); else await taken.undo();
    if (!accepted || page.leftOver.length) this.wakeAgain(session, page.selected[0].message);
  }

  private wakeAgain(session: Session, message: MailMessage): void {
    void this.notifyCommittedMail(session, message.fromName ?? message.from)
      .catch(err => console.error('[MailDelivery] Wake-up failed:', err instanceof Error ? err.message : String(err)));
  }

  /** Answers with mail that the transport has not reported on yet. */
  private readonly openAnswers = new Set<{ giveUp: () => void; done: Promise<void> }>();
  private closing = false;
  private noMoreReports = false;

  /** An answer that did not reach its reader leaves its mail unread. Without a receipt it counts as received. */
  private followReceipt(session: Session, taken: TakenMail, receipt?: Promise<boolean>): void {
    if (!receipt || !taken.messages.length) return;
    let giveUp!: () => void;
    const late = new Promise<boolean>(resolve => { giveUp = () => resolve(false); });
    const done = Promise.race([receipt, late]).then(async received => {
      if (received) return;
      await this.withSelection(session.id, taken.undo);
      this.wakeAgain(session, taken.messages[0]);
    }).catch(err => console.error('[MailDelivery] Mail that nobody received stays marked:', err instanceof Error ? err.message : String(err)))
      .finally(() => { this.openAnswers.delete(open); });
    const open = { giveUp, done };
    this.openAnswers.add(open);
    if (this.noMoreReports) giveUp();
  }

  /** Before the connections close: from now on nothing is marked, waits end, and each open answer has arrived or its mail is unread again. */
  async finish(timeoutMs = 2_000): Promise<void> {
    this.closing = true;
    this.endWaits();
    const over = async () => {
      while (this.selectionLocks.size || this.openAnswers.size) {
        await Promise.allSettled([...this.selectionLocks.values(), ...[...this.openAnswers].map(open => open.done)]);
      }
    };
    let atEnd!: () => void;
    const end = new Promise<void>(resolve => { atEnd = resolve; });
    // The last quarter is for writing.
    const reports = this.setTimeoutFn(() => {
      this.noMoreReports = true;
      for (const open of this.openAnswers) open.giveUp();
    }, timeoutMs * 0.75);
    const all = this.setTimeoutFn(atEnd, timeoutMs);
    await Promise.race([over(), end]);
    this.clearTimeoutFn(reports);
    this.clearTimeoutFn(all);
  }

  private waitGate: () => boolean = () => true;
  /** While closed nobody waits: a long poll answers at once. */
  setWaitGate(open: () => boolean): void { this.waitGate = open; }
  /** In turn with whoever hands mail over: mail already marked as delivered must reach its reader. */
  endWaits(): void {
    for (const [sessionId, waiter] of [...this.mailWaiters]) void this.withSelection(sessionId, async () => {
      if (this.mailWaiters.get(sessionId) === waiter) waiter.deliver([]);
    });
  }

  /**
   * Read a session's inbox: peek, drain, or long poll. A long poll returns a
   * promise that resolves when mail arrives (or the wait elapses) plus an
   * `abandon` callback the caller must invoke if the client disconnects —
   * abandoning never marks messages delivered, so no mail is lost. Mail whose
   * answer did not arrive (`receipt`) becomes unread again.
   */
  async readMail(
    session: Session,
    query: { wait: number; peek: boolean; all: boolean; limit: number; offset?: number },
    /** Whether the answer reached the reader, for a transport that can tell. */
    receipt?: Promise<boolean>,
  ): Promise<InboxReadResult> {
    const mailStore = this.mailStore;
    if (!mailStore) {
      return { kind: 'immediate', messages: [] };
    }

    const wait = Math.min(query.wait, MAX_MAIL_WAIT_SECONDS);

    if (query.peek) {
      const candidates = query.all
        ? await mailStore.listAll(session.id, 0)
        : await mailStore.listUndelivered(session.id);
      const offset = typeof query.offset === 'number' && Number.isSafeInteger(query.offset) && query.offset > 0 ? query.offset : 0;
      const limit = Number.isSafeInteger(query.limit) && query.limit > 0 ? Math.min(query.limit, 50) : 50;
      const messages: MailMessage[] = [];
      const oversizedMessages: Array<{ id: string; serializedBytes: number; index: number }> = [];
      // Reserve the largest possible offset field and the longer boolean spelling.
      const envelopeBytes = INBOX_PAGE_OVERHEAD_BYTES;
      let bytes = envelopeBytes;
      let scanned = 0;
      for (const message of candidates.slice(offset)) {
        if (scanned >= limit) break;
        const serializedBytes = Buffer.byteLength(JSON.stringify(message));
        const oversized = serializedBytes + envelopeBytes >= MAX_INBOX_PAGE_BYTES;
        const descriptor = { id: message.id, serializedBytes, index: scanned };
        const extraBytes = oversized
          ? Buffer.byteLength(JSON.stringify(descriptor)) + (oversizedMessages.length ? 1 : 0)
          : serializedBytes + (messages.length ? 1 : 0);
        if (bytes + extraBytes >= MAX_INBOX_PAGE_BYTES) break;
        if (oversized) oversizedMessages.push(descriptor);
        else messages.push(message);
        bytes += extraBytes;
        scanned++;
      }
      const moreAvailable = offset + scanned < candidates.length;
      return { kind: 'immediate', messages, moreAvailable,
        nextOffset: moreAvailable ? offset + scanned : null, oversizedMessages };
    }

    // The listen window is earned, not universal: a session with no mail
    // relationships (no parent, no children) gets an
    // instant stop instead of holding its Stop hook open for `wait` seconds.
    // Late mail for everyone is still covered by the idle nudge.
    let effectiveWait = wait;
    if (wait > 0 && !(await this.participatesInMail(session))) {
      effectiveWait = 0;
    }

    return this.withSelection(session.id, async () => {
      if (this.closing) return { kind: 'immediate', messages: [] };
      const page = choosePage(await mailStore.listUndelivered(session.id));
      // A claim without remaining mail must not hold a queue-triggered hook open.
      if (page.selected.length > 0 || effectiveWait <= 0 || this.codexClaims.has(session.id)) {
        const taken = await this.takePage(session.id, page, effectiveWait > 0 ? 'poll' : 'drain');
        this.followReceipt(session, taken, receipt);
        if (page.leftOver.length) this.wakeAgain(session, page.leftOver[0]);
        return { kind: 'immediate', messages: taken.messages };
      }

      if (!this.waitGate()) return { kind: 'immediate', messages: [] };
      // Long poll: hold until mail arrives or `wait` seconds elapse. One waiter
      // per session — a newer waiter resolves the previous one with [].
      const existing = this.mailWaiters.get(session.id);
      if (existing) existing.deliver([]);

      let settled = false;
      let resolveMessages!: (messages: MailMessage[]) => void;
      const messages = new Promise<MailMessage[]>((resolve) => {
        resolveMessages = resolve;
      });
      const waiter: MailWaiter = {
        deliver: (delivered: MailMessage[]) => {
          if (settled) return false;
          settled = true;
          this.clearTimeoutFn(timer);
          if (this.mailWaiters.get(session.id) === waiter) {
            this.mailWaiters.delete(session.id);
          }
          resolveMessages(delivered);
          return true;
        },
        receipt,
      };
      const timer = this.setTimeoutFn(() => {
        // Guard each async step on settled: once the client disconnects (or a new
        // waiter replaced this one) we must not mark messages delivered — they
        // would be lost without ever reaching a session.
        if (settled || this.mailWaiters.get(session.id) !== waiter) return;
        void this.withSelection(session.id, async () => {
          const page = choosePage(await mailStore.listUndelivered(session.id));
          if (this.closing || settled || this.mailWaiters.get(session.id) !== waiter || page.selected.length === 0) waiter.deliver([]);
          else await this.handTo(session, waiter, page);
        }).catch(() => waiter.deliver([]));
      }, effectiveWait * 1000);
      this.mailWaiters.set(session.id, waiter);

      const abandon = (): void => {
        if (this.mailWaiters.get(session.id) !== waiter) return;
        settled = true;
        this.clearTimeoutFn(timer);
        this.mailWaiters.delete(session.id);
      };

      return { kind: 'longpoll', messages, abandon };
    });
  }

  /** A session earns the listen window when it has a native persistent listener
   *  (Pi), a parent, children, or prior mail history. */
  async participatesInMail(session: Session): Promise<boolean> {
    if (usesExtensionMailListener(session)) return true;
    if (session.parentSessionId) return true;
    if (!this.store || !this.mailStore) return false;
    const sessions = await this.store.listSessions();
    if (sessions.some((s) => s.parentSessionId === session.id)) return true;
    const history = await this.mailStore.listAll(session.id, 1);
    return history.length > 0;
  }

  // Debounced wake-up for mail that no long-poll consumed: after 5s, if it is still
  // undelivered and the session is running, inject a one-line pointer to the
  // harness mail command. At most one nudge per session per 30s; senders coalesce.
  private scheduleMailNudge(sessionId: string, fromLabel: string, delayMs = MAIL_NUDGE_DELAY_MS): void {
    if (this.stopped) return;
    this.pendingNudgeFrom.set(sessionId, fromLabel);
    if (this.nudgeTimers.has(sessionId)) return;
    const timer = this.setTimeoutFn(() => {
      this.nudgeTimers.delete(sessionId);
      this.fireMailNudge(sessionId).catch((err) => {
        console.error('[MailDelivery] Mail nudge failed:', err instanceof Error ? err.message : String(err));
      });
    }, Math.ceil(delayMs));
    timer.unref?.();
    this.nudgeTimers.set(sessionId, timer);
  }

  /** True while the agent is mid-turn (hook activity since the last Stop), up to the session's busy-stale window. */
  isAgentRecentlyBusy(sessionId: string, session?: Session): boolean {
    const busySince = this.agentBusySince.get(sessionId);
    if (busySince === undefined) return false;
    return this.monotonicNow() - busySince < this.busyStaleFor(sessionId, session);
  }

  /** Staleness window for a session's current busy marker, computed once per check. */
  private busyStaleFor(sessionId: string, session?: Session): number {
    return this.busyStaleMs(session, this.agentBusyEvent.get(sessionId));
  }

  /** The busy marker of a hooked harness with no native wake (no codex/muse waker,
   *  no claude-mod/opencode plugin identity) goes stale quickly — but only when the
   *  last hook event was PostToolUse or UserPromptSubmit: a lone PreToolUse (or an
   *  unknown/omitted event) can precede one long tool call, so it keeps
   *  AGENT_BUSY_STALE_MS. */
  private busyStaleMs(session: Session | undefined, busyEvent?: 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit'): number {
    if (!session || !session.shellType || !HOOKED_SHELL_TYPES.has(session.shellType)) return AGENT_BUSY_STALE_MS;
    if (session.shellType === 'codex' || session.shellType === 'muse' || usesExtensionMailListener(session)) return AGENT_BUSY_STALE_MS;
    if (this.pluginIdentity(session, 'claude-mod') !== undefined || this.pluginIdentity(session, 'opencode') !== undefined) return AGENT_BUSY_STALE_MS;
    return busyEvent === 'PostToolUse' || busyEvent === 'UserPromptSubmit' ? HOOKED_BUSY_STALE_MS : AGENT_BUSY_STALE_MS;
  }

  private logMail(sessionId: string, action: 'defer' | 'nudge' | 'unmark', reason: string): void {
    console.debug(`[mail] ${sessionId} ${action} ${reason}`);
  }

  private fireMailNudge(sessionId: string): Promise<void> {
    const epoch = this.dependencyEpoch;
    const previous = this.wakeLocks.get(sessionId) ?? Promise.resolve();
    const next = previous.then(() => epoch === this.dependencyEpoch ? this.wakeSession(sessionId) : undefined);
    const settled = next.catch(() => undefined);
    this.wakeLocks.set(sessionId, settled);
    void settled.then(() => { if (this.wakeLocks.get(sessionId) === settled) this.wakeLocks.delete(sessionId); });
    return next;
  }

  private async wakeCodex(session: Session, store: MailDeliverySessionStore, mailStore: MailDeliveryMailStore,
    runner: MailDeliveryRunner | null, epoch: number, fromLabel: string): Promise<void> {
    const sessionId = session.id;
    const current = () => !this.stopped && this.dependencyEpoch === epoch && this.mailStore === mailStore;
    const wait = (this.codexRetryAt.get(sessionId) ?? 0) - this.monotonicNow();
    if (wait > 0) { this.scheduleMailNudge(sessionId, fromLabel, wait); return; }
    if (!runner || !runner.isRunning(sessionId) || session.status !== 'running') {
      const pending = await this.withSelection(sessionId, async () =>
        current() ? this.available(sessionId, await mailStore.listUnnudgedWaking(sessionId)) : [],
      );
      if (!current() || !pending.length) {
        this.pendingNudgeFrom.delete(sessionId);
        this.codexRetryAt.delete(sessionId);
        this.batchAttempts.delete(sessionId);
        return;
      }
      const batchIds = pending.map((m) => m.id);
      const batchKey = batchIds.slice().sort().join(',');
      const prev = this.batchAttempts.get(sessionId);
      const attempts = (prev?.key === batchKey ? prev.count : 0) + 1;
      if (attempts >= MAX_WAKE_ATTEMPTS) {
        const token = createNudgeToken(this.now());
        await this.withSelection(sessionId, async () => {
          if (!current()) return;
          await mailStore.markNudged(sessionId, batchIds, token);
        });
        this.batchAttempts.delete(sessionId);
        this.codexRetryAt.delete(sessionId);
        this.pendingNudgeFrom.delete(sessionId);
      } else {
        this.batchAttempts.set(sessionId, { key: batchKey, count: attempts });
        this.codexRetryAt.set(sessionId, this.monotonicNow() + MAIL_NUDGE_BUSY_RECHECK_MS);
        this.scheduleMailNudge(sessionId, fromLabel, MAIL_NUDGE_BUSY_RECHECK_MS);
      }
      return;
    }
    let claimSet: Set<string> | undefined;
    const batch = await this.withSelection(sessionId, async () => {
      if (!current()) return [];
      const pending = this.available(sessionId, await mailStore.listUnnudgedWaking(sessionId));
      if (!current() || !pending.length) return [];
      claimSet = new Set(pending.map(m => m.id));
      this.codexClaims.set(sessionId, claimSet);
      return pending;
    });
    if (!batch.length || !claimSet) {
      this.pendingNudgeFrom.delete(sessionId);
      this.codexRetryAt.delete(sessionId);
      this.batchAttempts.delete(sessionId);
      return;
    }
    const batchIds = batch.map(m => m.id);
    const batchKey = batchIds.slice().sort().join(',');
    if (!current()) {
      await this.withSelection(sessionId, async () => {
        if (this.codexClaims.get(sessionId) === claimSet) this.codexClaims.delete(sessionId);
      });
      return;
    }
    const identity = nativeIdentity(session);
    const controller = new AbortController();
    this.wakeControllers.set(sessionId, controller);
    let accepted = false;
    try {
      const isCurrent = async () => {
        if (!current() || controller.signal.aborted) return false;
        const live = await store.loadSession(sessionId);
        const pending = await mailStore.listUnnudgedWaking(sessionId);
        const pendingIds = new Set(pending.map(m => m.id));
        return current() && !controller.signal.aborted && !!live && live.status === 'running'
          && live.shellType === 'codex' && nativeIdentity(live) === identity && runner.isRunning(sessionId)
          && this.codexClaims.get(sessionId) === claimSet && batchIds.some(id => pendingIds.has(id));
      };
      const wakeText = CODEX_MAIL_WAKE_TEXT;
      // Recorded BEFORE the wake call: the prompt hook can fire before it resolves.
      this.recordInjection(sessionId, wakeText);
      const result = await this.nativeWake(session, wakeText, controller.signal, isCurrent)
        .catch(() => ({ status: 'unknown' as const }));
      if (result.status === 'accepted' && current() && !controller.signal.aborted) {
        const token = createNudgeToken(this.now());
        accepted = await this.withSelection(sessionId, async () => {
          if (!current() || controller.signal.aborted || this.codexClaims.get(sessionId) !== claimSet) return false;
          const marked = await mailStore.markNudged(sessionId, batchIds, token);
          return marked.length > 0;
        });
      }
    } catch {
      // Mark failures leave the record durable and retry with the same ID.
    } finally {
      if (this.wakeControllers.get(sessionId) === controller) this.wakeControllers.delete(sessionId);
      await this.withSelection(sessionId, async () => {
        if (this.codexClaims.get(sessionId) === claimSet) this.codexClaims.delete(sessionId);
      });
    }
    if (!current()) return;
    if (accepted) {
      this.codexRetryAt.delete(sessionId);
      this.batchAttempts.delete(sessionId);
    } else {
      const prev = this.batchAttempts.get(sessionId);
      const attempts = (prev?.key === batchKey ? prev.count : 0) + 1;
      if (attempts >= MAX_WAKE_ATTEMPTS) {
        const token = createNudgeToken(this.now());
        await this.withSelection(sessionId, async () => {
          if (!current()) return;
          await mailStore.markNudged(sessionId, batchIds, token);
        });
        this.batchAttempts.delete(sessionId);
        this.codexRetryAt.delete(sessionId);
      } else {
        this.batchAttempts.set(sessionId, { key: batchKey, count: attempts });
        this.codexRetryAt.set(sessionId, this.monotonicNow() + MAIL_NUDGE_BUSY_RECHECK_MS);
      }
    }
    const remaining = await mailStore.listUnnudgedWaking(sessionId);
    if (!current()) return;
    if (remaining.length) {
      this.scheduleMailNudge(sessionId, fromLabel, accepted ? MAIL_NUDGE_DELAY_MS : MAIL_NUDGE_BUSY_RECHECK_MS);
    } else {
      this.pendingNudgeFrom.delete(sessionId);
      this.codexRetryAt.delete(sessionId);
      this.batchAttempts.delete(sessionId);
    }
  }

  private async wakeSession(sessionId: string): Promise<void> {
    const { store, mailStore, runner, dependencyEpoch } = this;
    const current = () => !this.stopped && dependencyEpoch === this.dependencyEpoch;
    if (!current() || !store || !mailStore) return;

    const fromLabel = this.pendingNudgeFrom.get(sessionId) ?? 'ftown';
    const undelivered = await mailStore.listUnnudgedWaking(sessionId);
    if (!current()) return;
    if (undelivered.length === 0) {
      this.pendingNudgeFrom.delete(sessionId);
      this.legacyReadyAt.delete(sessionId);
      this.batchAttempts.delete(sessionId);
      return;
    }
    let session = await store.loadSession(sessionId);
    if (!current()) return;
    if (session?.shellType === 'codex') {
      await this.wakeCodex(session, store, mailStore, runner, dependencyEpoch, fromLabel);
      return;
    }
    if (!session || session.status !== 'running' || usesExtensionMailListener(session) || !runner || !runner.isRunning(sessionId)) {
      this.nativeLeases.delete(sessionId);
      return;
    }
    const leaseRemaining = this.pluginLeaseRemaining(session);
    if (leaseRemaining > 0) { this.scheduleMailNudge(sessionId, fromLabel, leaseRemaining); return; }
    if (this.isAgentRecentlyBusy(sessionId, session)) {
      this.logMail(sessionId, 'defer', `busy within ${this.busyStaleFor(sessionId, session)}ms stale window`);
      this.scheduleMailNudge(sessionId, fromLabel, MAIL_NUDGE_BUSY_RECHECK_MS);
      return;
    }

    let museStamped: { batch: MailMessage[]; batchIds: string[]; token: string } | undefined;
    if (session.shellType === 'muse') {
      // A hook may have drained mail during the session lookup. Never wake for a stale snapshot.
      session = await store.loadSession(sessionId);
      const pending = await mailStore.listUnnudgedWaking(sessionId);
      if (!current() || !pending.length || !session || session.status !== 'running' || !runner.isRunning(sessionId)) return;
      if (session.shellType !== 'muse') { this.scheduleMailNudge(sessionId, fromLabel, MAIL_NUDGE_DELAY_MS); return; }
      const batchIds = pending.map((message) => message.id);
      const batchKey = batchIds.slice().sort().join(',');
      if (this.museNativeTried.get(sessionId) !== batchKey) {
        const museToken = createNudgeToken(this.now());
        const stamped = await mailStore.markNudged(sessionId, batchIds, museToken);
        if (!stamped.length) {
          this.pendingNudgeFrom.delete(sessionId);
          return;
        }
        if (!current()) {
          await mailStore.unmarkNudged(sessionId, batchIds, museToken);
          return;
        }
        this.museNativeTried.set(sessionId, batchKey);
        const prev = this.batchAttempts.get(sessionId);
        const museAttempts = (prev?.key === batchKey ? prev.count : 0) + 1;
        this.batchAttempts.set(sessionId, { key: batchKey, count: museAttempts });
        const identity = nativeIdentity(session);
        const controller = new AbortController();
        this.wakeControllers.set(sessionId, controller);
        const isCurrent = async () => {
          if (!current() || controller.signal.aborted) return false;
          const live = await store.loadSession(sessionId);
          const currentPending = await mailStore.listUndelivered(sessionId);
          return current() && !controller.signal.aborted && !!live && live.status === 'running'
            && nativeIdentity(live) === identity && !this.isAgentRecentlyBusy(sessionId)
            && runner.isRunning(sessionId) && currentPending.some(message => batchIds.includes(message.id));
        };
        let result;
        // Recorded BEFORE the wake call: the prompt hook can fire before it resolves.
        this.recordInjection(sessionId, MAIL_WAKE_TEXT);
        try { result = await this.nativeWake(session, MAIL_WAKE_TEXT, controller.signal, isCurrent).catch(() => ({ status: 'unknown' as const })); }
        finally { if (this.wakeControllers.get(sessionId) === controller) this.wakeControllers.delete(sessionId); }
        // Never unstamp after an accepted/unknown native wake, regardless of later busy/isCurrent checks.
        if (result.status === 'accepted' || result.status === 'unknown') {
          this.pendingNudgeFrom.delete(sessionId);
          this.batchAttempts.delete(sessionId);
          return;
        }
        if (museAttempts >= MAX_WAKE_ATTEMPTS) {
          this.pendingNudgeFrom.delete(sessionId);
          this.batchAttempts.delete(sessionId);
          return;
        }
        if (!current() || !(await isCurrent())) {
          await mailStore.unmarkNudged(sessionId, batchIds, museToken);
          if (current() && runner.isRunning(sessionId)) {
            const live = await store.loadSession(sessionId);
            if (current() && live && live.status === 'running' && runner.isRunning(sessionId)) {
              this.scheduleMailNudge(sessionId, fromLabel, MAIL_NUDGE_BUSY_RECHECK_MS);
            }
          }
          return;
        }
        museStamped = { batch: stamped, batchIds: stamped.map((m) => m.id), token: museToken };
      }
    }

    const unstampMuse = async () => {
      if (museStamped?.batchIds.length) {
        await mailStore.unmarkNudged(sessionId, museStamped.batchIds, museStamped.token);
        this.logMail(sessionId, 'unmark', 'native wake attempt undone');
      }
    };

    const legacyWait = (this.legacyReadyAt.get(sessionId) ?? 0) - this.monotonicNow();
    if (legacyWait > 0) { await unstampMuse(); this.scheduleMailNudge(sessionId, fromLabel, legacyWait); return; }

    if (this.isAgentRecentlyBusy(sessionId, session)) {
      await unstampMuse();
      this.logMail(sessionId, 'defer', `busy within ${this.busyStaleFor(sessionId, session)}ms stale window`);
      this.scheduleMailNudge(sessionId, fromLabel, MAIL_NUDGE_BUSY_RECHECK_MS);
      return;
    }

    // "Never nudged" must be its own state, not `lastNudgeAt ?? 0` — a clock
    // that starts near zero (tests, or a freshly booted process) would make
    // `now() - 0` look like it's already inside the rate-limit window.
    const lastNudgeAt = this.lastNudgeAt.get(sessionId);
    if (lastNudgeAt !== undefined) {
      const sinceLast = this.monotonicNow() - lastNudgeAt;
      if (sinceLast < MAIL_NUDGE_MIN_INTERVAL_MS) {
        // Rate-limited: retry once the window reopens (mail may still be unread).
        await unstampMuse();
        this.scheduleMailNudge(sessionId, fromLabel, MAIL_NUDGE_MIN_INTERVAL_MS - sinceLast);
        return;
      }
    }

    let digest: string | null = null;
    if (this.digestProvider) {
      try {
        digest = await this.digestProvider.digestFor(sessionId);
      } catch {
        digest = null;
      }
      if (!current()) { await unstampMuse(); return; }
    }

    // Recheck after native probing/rejection and before each legacy side effect.
    let pending: MailMessage[];
    if (museStamped) {
      const stillUndelivered = new Set((await mailStore.listUndelivered(sessionId)).map((m) => m.id));
      pending = museStamped.batch.filter((m) => stillUndelivered.has(m.id));
    } else {
      pending = await mailStore.listUnnudgedWaking(sessionId);
    }
    session = await store.loadSession(sessionId);
    if (!current() || !pending.length || !session || session.status !== 'running' || !runner.isRunning(sessionId)) {
      await unstampMuse();
      return;
    }
    if (session.shellType === 'codex') { await unstampMuse(); this.scheduleMailNudge(sessionId, fromLabel, MAIL_NUDGE_DELAY_MS); return; }
    const refreshedLease = this.pluginLeaseRemaining(session);
    if (refreshedLease > 0) { await unstampMuse(); this.scheduleMailNudge(sessionId, fromLabel, refreshedLease); return; }
    if (this.isAgentRecentlyBusy(sessionId, session)) {
      await unstampMuse();
      this.logMail(sessionId, 'defer', `busy within ${this.busyStaleFor(sessionId, session)}ms stale window`);
      this.scheduleMailNudge(sessionId, fromLabel, MAIL_NUDGE_BUSY_RECHECK_MS);
      return;
    }

    let activeBatch: MailMessage[];
    let batchIds: string[];
    let token: string;
    if (museStamped) {
      activeBatch = pending;
      batchIds = museStamped.batchIds;
      token = museStamped.token;
    } else {
      token = createNudgeToken(this.now());
      const requestedIds = pending.map((m) => m.id);
      const stamped = await mailStore.markNudged(sessionId, requestedIds, token);
      if (!stamped.length) {
        await mailStore.unmarkNudged(sessionId, requestedIds, token);
        this.logMail(sessionId, 'unmark', 'stamp claimed nothing');
        this.pendingNudgeFrom.delete(sessionId);
        return;
      }
      activeBatch = stamped;
      batchIds = stamped.map((m) => m.id);
    }
    if (!current()) {
      await mailStore.unmarkNudged(sessionId, batchIds, token);
      return;
    }

    const batchKey = batchIds.slice().sort().join(',');
    const prev = this.batchAttempts.get(sessionId);
    const attempts = (prev?.key === batchKey ? prev.count : 0) + 1;
    this.batchAttempts.set(sessionId, { key: batchKey, count: attempts });

    const text = sanitizeMessageText(formatNudgeText(countMailTypes(activeBatch), digest));
    let wroteToPty = false;
    const injected = await this.injectPtyLine(session, 'ftown-mail', text, {
      onFirstWrite: () => {
        wroteToPty = true;
      },
    });
    const deliveredToPty = wroteToPty || injected;
    if (!deliveredToPty) {
      if (attempts >= MAX_WAKE_ATTEMPTS) {
        this.batchAttempts.delete(sessionId);
        this.pendingNudgeFrom.delete(sessionId);
        return;
      }
      await mailStore.unmarkNudged(sessionId, batchIds, token);
      if (current()) this.scheduleMailNudge(sessionId, fromLabel, MAIL_NUDGE_DELAY_MS);
      return;
    }
    this.batchAttempts.delete(sessionId);
    this.pendingNudgeFrom.delete(sessionId);
    if (current()) {
      this.lastNudgeAt.set(sessionId, this.monotonicNow());
      this.logMail(sessionId, 'nudge', `pty wake with ${batchIds.length} message(s)`);
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => this.setTimeoutFn(resolve, ms));
  }
}
