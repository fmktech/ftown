import { isFinishedNotice, NOTICE_MESSAGE_MAX } from './finished-notice.js';
import { legacyDateTimeSchema } from './zod-compat.js';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PushNotice } from './push-notifier.js';
import { classifyAttentionHook, normalizeAttentionPrompt, promptSchema, sanitizeAttentionText, type Activity, type AttentionItem, type AttentionObservation, type Resolution } from './attention-events.js';
import { ATTENTION_ITEM_WAIT_MAX_SECONDS, ATTENTION_PROMPT_LIMITS, type AttentionPrompt, type AttentionReader } from './attention-prompt-protocol.js';
import { OpenCalls } from './open-calls.js';
import { commandMayAsk } from './turn-over.js';
import { validateAttentionAnswer } from './attention-prompt.js';
import { ESCALATION_NOTE_MAX, type AttentionAnsweredBy, type AttentionRoute, type AttentionRoutingFields, type AttentionRoutingStoreApi } from './coordination/contract-b.js';

const L = ATTENTION_PROMPT_LIMITS;
/** JSON with object keys sorted, so equal prompts always hash alike. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const answerSchema = z.object({
  answers: z.array(z.object({
    selected: z.array(z.number().int().nonnegative()).max(L.options),
    text: z.string().max(L.answerTextChars).optional(),
  }).strict()).min(1).max(L.questions),
  answeredAt: z.string(),
  delivery: z.literal('mail').optional(),
}).strict();

const answeredBySchema = z.object({
  kind: z.enum(['human', 'session']),
  sessionId: z.string().optional(),
  name: z.string().optional(),
}).strict();

const itemSchema = z.object({
  id: z.string(), sequence: z.number().int().positive(),
  type: z.enum(['permission_prompt', 'elicitation_dialog', 'agent_needs_input', 'ask_user']),
  title: z.string().max(200), message: z.string().max(NOTICE_MESSAGE_MAX),
  createdAt: z.string(), lastSeenAt: z.string(), occurrences: z.number().int().positive(),
  acknowledgedAt: z.string().optional(), resolvedAt: z.string().optional(),
  resolution: z.enum(['manual', 'user_prompt', 'elicitation_complete', 'session_end', 'answered', 'tool_complete', 'replied']).optional(),
  prompt: promptSchema.optional(), answer: answerSchema.optional(),
  route: z.enum(['parent', 'human']).optional(),
  routedTo: z.string().optional(),
  escalatedAt: z.string().optional(),
  escalationNote: z.string().max(ESCALATION_NOTE_MAX).optional(),
  answeredBy: answeredBySchema.optional(),
  fingerprint: z.string(), sourceId: z.string().optional(), reason: z.string().optional(), blockNotice: z.literal(true).optional(),
});
const ledgerSchema = z.object({
  version: z.literal(1), epoch: z.string().guid(), sequence: z.number().int().nonnegative(),
  prunedThrough: z.number().int().nonnegative(),
  activity: z.object({ state: z.enum(['thinking', 'tool_use', 'idle', 'unknown']), lastActivityAt: z.string().optional() }).strict(),
  events: z.array(itemSchema),
  idleCycle: z.object({ id: z.string().guid(), startedAt: legacyDateTimeSchema, dueAt: legacyDateTimeSchema, notifiedAt: legacyDateTimeSchema.optional() }).strict().optional(),
}).strict();
type Ledger = z.infer<typeof ledgerSchema>;
type StoredItem = Ledger['events'][number];
export interface AttentionPage {
  events: AttentionItem[]; cursor: string; hasMore: boolean; cursorReset: boolean; activity: Activity; openCount: number;
  /** The open entries without those that only report finished work. */
  waitingCount: number; latest?: AttentionItem;
}
export interface AttentionReadOptions { cursor?: string; limit?: number; includeResolved?: boolean; actionableOnly?: boolean }
export interface ExplicitAttentionSnapshot { attention: AttentionItem | null; sequence: number }
export interface SummaryAttentionSnapshot extends ExplicitAttentionSnapshot { lastActivityAt?: string }
export interface AttentionAnswerResult { item: AttentionItem; snapshot: ExplicitAttentionSnapshot; waiterLive: boolean }
/** `questionsSettled`: true if this event settled the last open permission question, false if one certainly or probably still waits. */
export interface AttentionRecorded { item: AttentionItem | undefined; created: boolean; questionsSettled?: boolean }
/** `blockNotice`: the bridge itself reports that a limit or a crash stopped the session. */
export interface AttentionRecordOptions { prompt?: AttentionPrompt; promptOrigin?: 'human' | 'injected'; blockNotice?: boolean }
export class AttentionError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}
function publicItem(item: StoredItem): AttentionItem {
  const result: AttentionItem = {
    id: item.id,
    sequence: item.sequence,
    type: item.type,
    title: item.title,
    message: item.message,
    createdAt: item.createdAt,
    lastSeenAt: item.lastSeenAt,
    occurrences: item.occurrences,
  };
  if (item.acknowledgedAt !== undefined) result.acknowledgedAt = item.acknowledgedAt;
  if (item.resolvedAt !== undefined) result.resolvedAt = item.resolvedAt;
  if (item.resolution !== undefined) result.resolution = item.resolution;
  if (item.prompt !== undefined) result.prompt = item.prompt;
  if (item.answer !== undefined) result.answer = item.answer;
  if (item.route !== undefined) result.route = item.route;
  if (item.routedTo !== undefined) result.routedTo = item.routedTo;
  if (item.escalatedAt !== undefined) result.escalatedAt = item.escalatedAt;
  if (item.escalationNote !== undefined) result.escalationNote = item.escalationNote;
  if (item.answeredBy !== undefined) result.answeredBy = item.answeredBy;
  return result;
}

/** A child idle this long wakes its parent (once per idle period). */
export const SUBAGENT_IDLE_DELAY_MS = 180_000;
/** Compatibility for existing consumers of the previous exported constant. */
export const IDLE_NOTIFICATION_DELAY_MS = SUBAGENT_IDLE_DELAY_MS;
const LEGACY_IDLE_DELAY_MS = 600_000;
export interface SubagentIdleSignal {
  sessionId: string; cycleId: string; startedAt: string;
  /** When the work before this idle period began; absent when this bridge process did not see it begin. */
  workStartedAt?: string;
}
export interface AttentionNotificationOptions {
  now?: () => number;
  monotonicNow?: () => number;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (timer: ReturnType<typeof setTimeout>) => void;
  isSessionActive?: (sessionId: string) => Promise<boolean>;
  onIdleCanceled?: (sessionId: string) => void;
  onSubagentIdle?: (signal: SubagentIdleSignal, isCurrent: () => boolean) => Promise<void>;
  maxOpenCalls?: number;
}
interface IdleTimer { cycleId: string; deadline: number; timer: ReturnType<typeof setTimeout> }

/** Single-process, serialized snapshots. Missing/corrupt files never masquerade as recovered history. */
export class AttentionStore implements AttentionRoutingStoreApi {
  private locks = new Map<string, Promise<unknown>>();
  private listeners = new Map<string, Set<() => void>>();
  /** Items a person is replying to. */
  private readonly replying = new Set<string>();
  /** Per session: wake callbacks of item waiters, fired whenever any item is resolved. */
  private itemWaiters = new Map<string, Set<() => void>>();
  /** Confirmed long-polls on each open question, with synchronous cancellation detection. */
  private pollers = new Map<string, Set<{ signal?: AbortSignal; reader: AttentionReader }>>();
  private idleTimers = new Map<string, IdleTimer>();
  /** Start of each session's current work period. In memory only: unknown after a restart until the next prompt. */
  private workStartedAt = new Map<string, string>();
  private calls = new Map<string, OpenCalls>();
  private readonly maxOpenCalls?: number;
  private notificationsStopped = false;
  private notificationOptions: Required<Omit<AttentionNotificationOptions, 'onIdleCanceled' | 'onSubagentIdle' | 'maxOpenCalls'>> & Pick<AttentionNotificationOptions, 'onIdleCanceled' | 'onSubagentIdle'>;
  constructor(private resolveDir: (sessionId: string) => string, private resolvedRetention = 500,
    private onNotification?: (sessionId: string, notice: PushNotice) => void,
    options: AttentionNotificationOptions = {}) {
    this.maxOpenCalls = options.maxOpenCalls;
    this.notificationOptions = { now: Date.now, monotonicNow: () => performance.now(), schedule: setTimeout, cancel: clearTimeout,
      isSessionActive: async () => true, ...options };
  }

  private wakeItemWaiters(id: string): void {
    for (const wake of Array.from(this.itemWaiters.get(id) ?? [])) wake();
  }
  /** Follows the tool calls of a session and returns the open permission questions that this event settles. */
  private settledQuestions(id: string, { callStarted, callFinished, background, commandsGoOn, turn, agent, runsAgent }: AttentionObservation, ledger: Ledger): StoredItem[] {
    let calls = this.calls.get(id);
    // Only in a session without any activity so far is it certain that no call goes on.
    if (!calls) this.calls.set(id, calls = new OpenCalls(ledger.activity.state === 'unknown', this.maxOpenCalls));
    const open = ledger.events.filter(event => event.type === 'permission_prompt' && !event.resolvedAt);
    if (!agent) calls.turnSeen(turn);
    if (background) return calls.ended(turn, background) ? open.filter(event => !(commandsGoOn && commandMayAsk(event.message))) : [];
    if (callStarted) calls.started(callStarted, { turn, agent, runsAgent });
    const settled = callFinished ? calls.finished(callFinished) : [];
    return open.filter(event => settled.includes(event.id));
  }
  /**
   * What the bridge says about permission questions that were open before this event. That one still waits it says only with a reason, as
   * the dashboard then keeps its notice: a call of another agent may be the one, or the end of a turn came after the next one had begun.
   */
  private settledAnswer(id: string, { callFinished, background, agent }: AttentionObservation, open: StoredItem[]): { questionsSettled?: boolean } {
    if (!open.length) return { questionsSettled: true };
    const waits = callFinished ? open.some(event => this.calls.get(id)?.mayBeOfOther(event.id, agent)) : background?.length === 0;
    return waits ? { questionsSettled: false } : {};
  }
  private isExplicit(event: StoredItem): boolean {
    return event.type === 'agent_needs_input' || (event.type === 'ask_user' && !!event.prompt);
  }
  private livePolls(eventId: string): Array<{ reader: AttentionReader }> {
    return [...this.pollers.get(eventId) ?? []].filter(poll => !poll.signal?.aborted);
  }
  hasLiveWaiter(eventId: string): boolean {
    return this.livePolls(eventId).length > 0;
  }

  private clearIdleTimer(id: string): void {
    const entry = this.idleTimers.get(id);
    if (entry) this.notificationOptions.cancel(entry.timer);
    this.idleTimers.delete(id);
  }
  private idleCanceled(id: string): void {
    this.clearIdleTimer(id);
    try { this.notificationOptions.onIdleCanceled?.(id); } catch { /* Optional observer is isolated. */ }
  }
  private scheduleIdle(id: string, cycle: NonNullable<Ledger['idleCycle']>, newDeadline?: number): void {
    if (this.notificationsStopped || cycle.notifiedAt || !this.notificationOptions.onSubagentIdle) return;
    const existing = this.idleTimers.get(id);
    const deadline = newDeadline ?? (existing?.cycleId === cycle.id ? existing.deadline
      : this.notificationOptions.monotonicNow() + Math.min(SUBAGENT_IDLE_DELAY_MS, Math.max(0, Date.parse(cycle.dueAt) - this.notificationOptions.now())));
    this.clearIdleTimer(id);
    const remaining = Math.max(0, deadline - this.notificationOptions.monotonicNow());
    const timer = this.notificationOptions.schedule(() => { void this.emitIdle(id, cycle.id).catch(() => {
      if (this.idleTimers.get(id)?.cycleId === cycle.id) this.clearIdleTimer(id);
    }); }, Math.min(remaining, 2_147_483_647));
    timer.unref?.();
    this.idleTimers.set(id, { cycleId: cycle.id, deadline, timer });
  }
  private async emitIdle(id: string, cycleId: string): Promise<void> {
    await this.withLock(id, async () => {
      const current = () => !this.notificationsStopped && this.idleTimers.get(id)?.cycleId === cycleId;
      if (!current()) return;
      const ledger = await this.load(id);
      const cycle = ledger.idleCycle;
      if (!cycle || cycle.id !== cycleId || cycle.notifiedAt || ledger.activity.state !== 'idle') { this.clearIdleTimer(id); return; }
      const active = await this.notificationOptions.isSessionActive(id);
      if (!current()) return;
      if (!active) { delete ledger.idleCycle; await this.save(id, ledger); this.idleCanceled(id); return; }
      if (this.notificationOptions.monotonicNow() < this.idleTimers.get(id)!.deadline) { this.scheduleIdle(id, cycle); return; }
      const timestamp = new Date(this.notificationOptions.now()).toISOString();
      cycle.notifiedAt = timestamp;
      await this.save(id, ledger);
      if (!current()) return;
      try {
        const workStartedAt = this.workStartedAt.get(id);
        await this.notificationOptions.onSubagentIdle?.({ sessionId: id, cycleId: cycle.id, startedAt: cycle.startedAt,
          ...(workStartedAt ? { workStartedAt } : {}) }, current);
      } catch { /* At-most-once attempt: an exception can occur after durable enqueue. */ }
      finally { if (this.idleTimers.get(id)?.cycleId === cycleId) this.clearIdleTimer(id); }
    });
  }
  async restoreIdleNotifications(ids: Iterable<string>): Promise<void> {
    for (const id of ids) {
      try {
        await this.withLock(id, async () => {
          if (this.notificationsStopped) return;
          const ledger = await this.load(id);
          const cycle = ledger.idleCycle;
          if (cycle && Date.parse(cycle.dueAt) - Date.parse(cycle.startedAt) === LEGACY_IDLE_DELAY_MS) {
            cycle.dueAt = new Date(Date.parse(cycle.startedAt) + SUBAGENT_IDLE_DELAY_MS).toISOString();
            delete cycle.notifiedAt; // The old marker meant human push, not parent mail.
            await this.save(id, ledger);
          }
          if (ledger.activity.state === 'idle' && cycle && !cycle.notifiedAt) this.scheduleIdle(id, cycle);
        });
      } catch { console.warn(`[Bridge] Could not restore idle notification for session ${id}`); }
    }
  }
  async cancelIdleNotification(id: string): Promise<void> {
    this.idleCanceled(id);
    await this.withLock(id, async () => {
      this.idleCanceled(id);
      this.workStartedAt.delete(id);
      const ledger = await this.load(id);
      if (ledger.idleCycle) { delete ledger.idleCycle; await this.save(id, ledger); }
    });
  }
  stopNotifications(): void {
    this.notificationsStopped = true;
    for (const id of Array.from(this.idleTimers.keys())) this.idleCanceled(id);
  }

  private withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) return Promise.reject(new AttentionError('invalid_session', 'Invalid session ID'));
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.locks.set(id, settled);
    void settled.then(() => { if (this.locks.get(id) === settled) this.locks.delete(id); });
    return next;
  }
  private async load(id: string): Promise<Ledger> {
    try { return ledgerSchema.parse(JSON.parse(await readFile(join(this.resolveDir(id), 'attention.json'), 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const ledger: Ledger = { version: 1, epoch: randomUUID(), sequence: 0, prunedThrough: 0, activity: { state: 'unknown' }, events: [] };
        await this.save(id, ledger);
        return ledger;
      }
      throw new AttentionError('attention_storage_error', 'Attention history could not be read', 500);
    }
  }
  private async save(id: string, ledger: Ledger) {
    const dir = this.resolveDir(id);
    const file = join(dir, 'attention.json');
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      // Never mkdir here: deleting a session must not be undone by an in-flight hook.
      const handle = await open(tmp, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(ledger), 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      await rename(tmp, file);
      const directory = await open(dir, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new AttentionError('attention_storage_error', 'Attention history could not be persisted', 500);
    }
  }
  private cursor(id: string, ledger: Ledger, sequence: number) {
    return Buffer.from(JSON.stringify({ v: 1, session: id, epoch: ledger.epoch, sequence })).toString('base64url');
  }
  private parseCursor(id: string, cursor: string) {
    try {
      if (cursor.length > 1000 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
      const value = z.object({ v: z.literal(1), session: z.literal(id), epoch: z.string().guid(), sequence: z.number().int().nonnegative() }).strict().parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
      return value;
    } catch { throw new AttentionError('invalid_cursor', 'Cursor is malformed or belongs to another session'); }
  }
  /** `protect`: items resolved by the current operation; a waiter must still be able to read them. */
  private prune(ledger: Ledger, protect: readonly string[] = []) {
    const resolved = ledger.events.filter((event) => event.resolvedAt && !protect.includes(event.id)).sort((a, b) => b.sequence - a.sequence);
    const drop = new Set(resolved.slice(this.resolvedRetention).map((event) => event.id));
    for (const event of ledger.events) if (drop.has(event.id)) ledger.prunedThrough = Math.max(ledger.prunedThrough, event.sequence);
    ledger.events = ledger.events.filter((event) => !drop.has(event.id));
  }
  async record(id: string, eventName: string, data: Record<string, unknown>, options: AttentionRecordOptions = {}): Promise<AttentionItem | undefined> {
    return (await this.recordDetailed(id, eventName, data, options)).item;
  }
  /** Like record, but also reports whether the returned item was newly created (true) or deduped onto an existing one (false). */
  async recordDetailed(id: string, eventName: string, data: Record<string, unknown>, options: AttentionRecordOptions = {}): Promise<AttentionRecorded> {
    let apiPrompt: AttentionPrompt | undefined;
    if (options.prompt !== undefined) {
      const checked = normalizeAttentionPrompt(options.prompt);
      if (!checked.ok) throw new AttentionError('invalid_prompt', checked.error, 400);
      apiPrompt = checked.value;
    }
    const observation = classifyAttentionHook(eventName, data);
    // An injected prompt (bridge-typed mail pointer/nudge) must not resolve anything.
    // Activity still records thinking so the session reflects the new turn.
    if (options.promptOrigin === 'injected' && (eventName === 'UserPromptSubmit' || eventName === 'beforeSubmitPrompt')) {
      observation.resolve = undefined;
    }
    if (!observation.activity && !observation.attention && !observation.resolve && !observation.toolComplete) return { item: undefined, created: false };
    const cancelIdle = observation.activity === 'thinking' || observation.activity === 'tool_use' || observation.resolve === 'session_end';
    if (cancelIdle) this.idleCanceled(id);
    return this.withLock(id, async () => {
      const ledger = await this.load(id);
      const timestamp = new Date(this.notificationOptions.now()).toISOString();
      const notifications: PushNotice[] = [];
      const openQuestions = () => ledger.events.filter(event => event.type === 'permission_prompt' && !event.resolvedAt);
      const questionWasOpen = openQuestions().length > 0;
      const settled = this.settledQuestions(id, observation, ledger);
      let idleDeadline: number | undefined;
      // A prompt always opens a new work period, also when it lands mid-turn.
      if (['UserPromptSubmit', 'beforeSubmitPrompt'].includes(eventName) || ((observation.activity === 'thinking' || observation.activity === 'tool_use')
        && ledger.activity.state !== 'thinking' && ledger.activity.state !== 'tool_use')) this.workStartedAt.set(id, timestamp);
      if (cancelIdle) { this.idleCanceled(id); delete ledger.idleCycle; }
      else if (observation.activity === 'idle' && ['thinking', 'tool_use'].includes(ledger.activity.state)) {
        idleDeadline = this.notificationOptions.monotonicNow() + SUBAGENT_IDLE_DELAY_MS;
        ledger.idleCycle = { id: randomUUID(), startedAt: timestamp, dueAt: new Date(this.notificationOptions.now() + SUBAGENT_IDLE_DELAY_MS).toISOString() };
      }
      if (observation.activity) ledger.activity = { state: observation.activity, lastActivityAt: timestamp };
      let resolvedAny = false;
      const resolvedIds: string[] = [];
      if (observation.resolve) for (const event of ledger.events) {
        if (event.resolvedAt || (observation.resolve === 'elicitation_complete' && event.type !== 'elicitation_dialog')) continue;
        // Prompts never auto-resolve explicit items (C1): user_prompt covers only non-explicit.
        if (observation.resolve === 'user_prompt' && this.isExplicit(event)) continue;
        event.resolvedAt = timestamp;
        event.resolution = observation.resolve;
        resolvedAny = true; resolvedIds.push(event.id);
      }
      if (observation.toolComplete) {
        const sourceId = createHash('sha256').update(observation.toolComplete).digest('hex');
        for (const event of ledger.events) {
          if (event.resolvedAt || event.type !== 'ask_user' || event.sourceId !== sourceId) continue;
          event.resolvedAt = timestamp;
          event.resolution = 'tool_complete';
          resolvedAny = true; resolvedIds.push(event.id);
        }
      }
      for (const event of settled) {
        if (event.resolvedAt) continue;
        event.resolvedAt = timestamp;
        // No reason of its own: a version before this one could not read the file any more.
        event.resolution = 'tool_complete';
        resolvedAny = true; resolvedIds.push(event.id);
      }
      let created = false;
      let recorded: StoredItem | undefined;
      if (observation.attention) {
        const { sourceId: rawSourceId, prompt: hookPrompt, ...attention } = observation.attention;
        const sourceId = rawSourceId ? createHash('sha256').update(rawSourceId).digest('hex') : undefined;
        // Only a prompt the caller passed explicitly (agent_needs_input) or derived from AskUserQuestion's
        // tool_input is stored; hook payload keys named prompt/attentionPrompt are never read.
        const prompt = attention.type === 'agent_needs_input' ? apiPrompt : hookPrompt;
        const fingerprintOf = (p?: AttentionPrompt) => createHash('sha256').update(p ? `${JSON.stringify(attention)}\u0000${canonical(p)}` : JSON.stringify(attention)).digest('hex');
        const fingerprint = fingerprintOf(prompt);
        // A tool_use_id names one AskUserQuestion call: a replayed hook must not reopen or duplicate a resolved one.
        const existing = ledger.events.find((event) => sourceId
          ? event.sourceId === sourceId && (!event.resolvedAt || (attention.type === 'ask_user' && event.type === 'ask_user'))
          : !event.resolvedAt && event.fingerprint === fingerprint);
        if (existing) {
          existing.lastSeenAt = timestamp; existing.occurrences++; recorded = existing;
          if (!existing.prompt && prompt) { existing.prompt = prompt; existing.fingerprint = fingerprintOf(prompt); }
        }
        else {
          const attentionId = randomUUID();
          notifications.push({ kind: 'question', eventKey: `question:${attentionId}`, title: attention.title, message: attention.message, occurredAt: timestamp });
          recorded = { ...attention, id: attentionId, sequence: ++ledger.sequence, createdAt: timestamp, lastSeenAt: timestamp, occurrences: 1, fingerprint, ...(sourceId ? { sourceId } : {}), ...(prompt ? { prompt } : {}), ...(options.blockNotice ? { blockNotice: true as const } : {}) };
          ledger.events.push(recorded);
          created = true;
        }
        if (recorded.type === 'permission_prompt') this.calls.get(id)?.asked(recorded.id);
      }
      if (observation.resolve === 'session_end') this.calls.set(id, new OpenCalls(true, this.maxOpenCalls));
      this.prune(ledger, resolvedIds);
      await this.save(id, ledger);
      if (ledger.activity.state === 'idle' && ledger.idleCycle && !ledger.idleCycle.notifiedAt
        && !this.idleTimers.has(id)) this.scheduleIdle(id, ledger.idleCycle, idleDeadline);
      for (const notice of notifications) {
        try { if (!this.notificationsStopped) this.onNotification?.(id, notice); } catch { /* Optional delivery cannot fail a committed hook. */ }
      }
      if (created) for (const listener of this.listeners.get(id) ?? []) listener();
      if (resolvedAny) this.wakeItemWaiters(id);
      return { item: recorded ? publicItem(recorded) : undefined, created,
        ...(questionWasOpen && this.settledAnswer(id, observation, openQuestions())) };
    });
  }
  async list(id: string, options: AttentionReadOptions = {}): Promise<AttentionPage> {
    return this.withLock(id, async () => {
      const ledger = await this.load(id);
      const incoming = options.cursor ? this.parseCursor(id, options.cursor) : undefined;
      const cursorReset = !!incoming && (incoming.epoch !== ledger.epoch || incoming.sequence < ledger.prunedThrough || incoming.sequence > ledger.sequence);
      const after = incoming && !cursorReset ? incoming.sequence : 0;
      const limit = Math.min(100, Math.max(1, options.limit ?? 50));
      const eligible = ledger.events.filter((event) => event.sequence > after && (options.includeResolved || !event.resolvedAt) && (!options.actionableOnly || (!event.resolvedAt && !event.acknowledgedAt))).sort((a, b) => a.sequence - b.sequence);
      const events = eligible.slice(0, limit);
      const hasMore = eligible.length > events.length;
      // Do not skip records omitted by this page; filtered-out rows do not block later actionable events.
      const sequence = hasMore ? events.at(-1)!.sequence : ledger.sequence;
      const open = ledger.events.filter(event => !event.resolvedAt), latest = open.at(-1);
      return { events: events.map(publicItem), cursor: this.cursor(id, ledger, sequence), hasMore, cursorReset, activity: { ...ledger.activity },
        openCount: open.length, waitingCount: open.filter(event => !isFinishedNotice(event)).length, ...(latest ? { latest: publicItem(latest) } : {}) };
    });
  }
  /** The item a session shows: the newest open question or request, and a finished note only when none is open. */
  private latestExplicit(ledger: Ledger): AttentionItem | null {
    const open = ledger.events.filter(event => this.isExplicit(event) && !event.resolvedAt && !event.acknowledgedAt);
    const questions = open.filter(event => !isFinishedNotice(event));
    const latest = (questions.length ? questions : open)
      .reduce<StoredItem | undefined>((current, event) => !current || event.sequence > current.sequence ? event : current, undefined);
    return latest ? publicItem(latest) : null;
  }
  /** The activity, and whether an open item waits for an answer. A finished note and the bridge's own notice of a block do not. */
  async waitingActivity(id: string): Promise<Activity & { waiting: boolean }> {
    return this.withLock(id, async () => {
      const { activity, events } = await this.load(id);
      return { ...activity, waiting: events.some(event => !event.resolvedAt && !event.acknowledgedAt && !event.blockNotice && !isFinishedNotice(event)) };
    });
  }
  async explicitSnapshot(id: string): Promise<ExplicitAttentionSnapshot> {
    return this.withLock(id, async () => {
      const ledger = await this.load(id);
      return { attention: this.latestExplicit(ledger), sequence: ledger.sequence };
    });
  }
  /** The explicit snapshot plus the last activity time, from the same single read. */
  async summarySnapshot(id: string): Promise<SummaryAttentionSnapshot> {
    return this.withLock(id, async () => {
      const ledger = await this.load(id);
      const { lastActivityAt } = ledger.activity;
      return { attention: this.latestExplicit(ledger), sequence: ledger.sequence, ...(lastActivityAt !== undefined && { lastActivityAt }) };
    });
  }
  /** Dismiss the displayed incident and its superseded explicit predecessors. */
  async resolveExplicitThrough(id: string, eventId: string): Promise<ExplicitAttentionSnapshot> {
    return this.withLock(id, async () => {
      const ledger = await this.load(id);
      const displayed = ledger.events.find(event => event.id === eventId && this.isExplicit(event));
      if (!displayed) throw new AttentionError('unknown_attention', 'Unknown explicit attention request');
      const timestamp = new Date().toISOString();
      const resolvedIds: string[] = [];
      const onlyFinished = isFinishedNotice(displayed);
      for (const event of ledger.events) {
        // A finished note replaces no question: dismissing it closes only the finished notes before it.
        if (onlyFinished && !isFinishedNotice(event)) continue;
        // Older plain requests are superseded; an older question still awaiting its own answer is not.
        if (this.isExplicit(event) && event.sequence <= displayed.sequence && !event.resolvedAt && (event.id === displayed.id || !event.prompt)) {
          event.resolvedAt = timestamp;
          event.resolution = 'manual';
          resolvedIds.push(event.id);
        }
      }
      this.prune(ledger, resolvedIds);
      await this.save(id, ledger);
      this.wakeItemWaiters(id);
      return { attention: this.latestExplicit(ledger), sequence: ledger.sequence };
    });
  }
  /** A person's reply to this item is on its way. If it fails, the person may send it again. */
  replyStarted(eventId: string): void { this.replying.add(eventId); }
  /** The session works again: close the bridge's own notices of a block, except one with a reply on its way. Says if any was closed. */
  async closeBlockNotices(id: string): Promise<boolean> {
    return this.withLock(id, async () => {
      const ledger = await this.load(id);
      const over = ledger.events.filter(event => event.blockNotice && !event.resolvedAt && !this.replying.has(event.id));
      if (!over.length) return false;
      const timestamp = new Date(this.notificationOptions.now()).toISOString();
      for (const event of over) { event.resolvedAt = timestamp; event.resolution = 'manual'; event.reason = 'The session works again'; }
      this.prune(ledger, over.map(event => event.id));
      await this.save(id, ledger);
      this.wakeItemWaiters(id);
      return true;
    });
  }
  /** Resolve exactly one item as replied (inbox reply after durable mail). Unknown/already-resolved is a no-op. */
  async resolveReplied(id: string, eventId: string): Promise<void> {
    return this.withLock(id, async () => {
      this.replying.delete(eventId);
      const ledger = await this.load(id);
      const event = ledger.events.find(candidate => candidate.id === eventId);
      if (!event || event.resolvedAt) return;
      const timestamp = new Date(this.notificationOptions.now()).toISOString();
      event.resolvedAt = timestamp;
      event.resolution = 'replied';
      ledger.sequence++;
      this.prune(ledger, [event.id]);
      await this.save(id, ledger);
      this.wakeItemWaiters(id);
    });
  }
  /** Record the answer (human or parent session) and resolve the item. The answer is queued as a session message first, so that it cannot
   * be lost: a waiting command says when it has the answer (see `received`), and then the message is taken back. Only a command that cannot
   * say so (an older one) gets the answer without a message. `quiet`: a command waits right now. */
  async answer(id: string, eventId: string, answers: unknown, now?: Date, answeredBy: AttentionAnsweredBy = { kind: 'human' },
    queueMessage?: (item: AttentionItem, quiet: boolean) => Promise<void>): Promise<AttentionAnswerResult> {
    return this.withLock(id, async () => {
      const ledger = await this.load(id);
      const event = ledger.events.find(candidate => candidate.id === eventId);
      if (!event) throw new AttentionError('attention_not_found', 'Unknown attention request', 404);
      if (!event.prompt) throw new AttentionError('attention_not_answerable', 'This attention request has no question to answer', 409);
      if (event.resolvedAt) throw new AttentionError('attention_already_resolved', 'This attention request is already resolved', 409);
      const checked = validateAttentionAnswer(event.prompt, answers);
      if (!checked.ok) throw new AttentionError('invalid_answer', checked.error, 400);
      const at = now ?? new Date(this.notificationOptions.now());
      const polls = this.livePolls(eventId), waiterLive = polls.length > 0;
      const timestamp = at.toISOString();
      event.answer = { answers: checked.value, answeredAt: timestamp };
      if (queueMessage && polls.every(poll => poll.reader === 'session')) {
        event.answer.delivery = 'mail';
        try { await queueMessage(publicItem(event), waiterLive); }
        catch (error) {
          if (!waiterLive) throw error;
          delete event.answer.delivery;
        }
      }
      event.answeredBy = {
        kind: answeredBy.kind,
        ...(answeredBy.sessionId !== undefined ? { sessionId: answeredBy.sessionId } : {}),
        ...(answeredBy.name !== undefined ? { name: answeredBy.name } : {}),
      };
      event.resolvedAt = timestamp;
      event.resolution = 'answered';
      const resolvedIds = [event.id];
      for (const older of ledger.events) {
        if (this.isExplicit(older) && older.sequence < event.sequence && !older.resolvedAt && !older.prompt) {
          older.resolvedAt = timestamp; older.resolution = 'manual'; resolvedIds.push(older.id);
        }
      }
      const item = publicItem(event);
      this.prune(ledger, resolvedIds);
      await this.save(id, ledger);
      this.wakeItemWaiters(id);
      return { item, snapshot: { attention: this.latestExplicit(ledger), sequence: ledger.sequence }, waiterLive };
    });
  }
  /**
   * A command has read the answer. `takeBack` decides whether the queued message can still be taken back and calls `commit` just before it
   * does: the ledger is written first, so an interruption between the two leaves the message in the inbox.
   */
  async received(id: string, eventId: string, takeBack: (commit: () => Promise<void>) => Promise<'taken' | 'handed_over' | 'none'>): Promise<'waiter' | 'mail'> {
    return this.withLock(id, async () => {
      const ledger = await this.load(id);
      const answer = ledger.events.find(candidate => candidate.id === eventId)?.answer;
      if (!answer) throw new AttentionError('attention_not_found', 'Unknown attention answer', 404);
      const outcome = await takeBack(async () => {
        if (!answer.delivery) return;
        delete answer.delivery;
        await this.save(id, ledger);
      });
      return outcome === 'taken' ? 'waiter' : answer.delivery ?? 'waiter';
    });
  }
  async setRoute(sessionId: string, eventId: string, fields: AttentionRoutingFields, expectRoute?: AttentionRoute): Promise<AttentionItem | undefined> {
    return this.withLock(sessionId, async () => {
      const ledger = await this.load(sessionId);
      const event = ledger.events.find(candidate => candidate.id === eventId);
      if (!event || event.resolvedAt) return undefined;
      // Compare-and-set: parent escalate and parent-exit must not both publish.
      if (expectRoute !== undefined && event.route !== expectRoute) return undefined;
      if (fields.route !== undefined) event.route = fields.route;
      if (fields.routedTo !== undefined) event.routedTo = fields.routedTo;
      if (fields.escalatedAt !== undefined) event.escalatedAt = fields.escalatedAt;
      if (fields.escalationNote !== undefined) {
        const cleanedNote = sanitizeAttentionText(fields.escalationNote, ESCALATION_NOTE_MAX);
        if (cleanedNote) event.escalationNote = cleanedNote;
        else delete event.escalationNote;
      }
      if (fields.answeredBy !== undefined) {
        event.answeredBy = {
          kind: fields.answeredBy.kind,
          ...(fields.answeredBy.sessionId !== undefined ? { sessionId: fields.answeredBy.sessionId } : {}),
          ...(fields.answeredBy.name !== undefined ? { name: fields.answeredBy.name } : {}),
        };
      }
      await this.save(sessionId, ledger);
      return publicItem(event);
    });
  }
  async listRouted(childId: string): Promise<AttentionItem[]> {
    return this.withLock(childId, async () => {
      const ledger = await this.load(childId);
      return ledger.events
        .filter(event => !event.resolvedAt && event.route === 'parent')
        .sort((a, b) => a.sequence - b.sequence)
        .map(publicItem);
    });
  }
  async mutate(id: string, ids: string[], operation: 'ack' | 'resolve', reason?: string): Promise<AttentionItem[]> {
    return this.withLock(id, async () => {
      const ledger = await this.load(id);
      const wanted = [...new Set(ids)];
      if (!wanted.length || wanted.length > 100 || wanted.some((eventId) => !ledger.events.some((event) => event.id === eventId))) {
        throw new AttentionError('unknown_attention', 'One or more attention IDs are unknown');
      }
      const timestamp = new Date().toISOString();
      const result = wanted.map((eventId) => ledger.events.find((event) => event.id === eventId)!);
      for (const event of result) {
        if (operation === 'ack' && !event.acknowledgedAt) event.acknowledgedAt = timestamp;
        if (operation === 'resolve' && !event.resolvedAt) {
          event.resolvedAt = timestamp; event.resolution = 'manual' satisfies Resolution;
          if (reason) event.reason = sanitizeAttentionText(reason, 500);
        }
      }
      const output = result.map(publicItem);
      this.prune(ledger, operation === 'resolve' ? wanted : []);
      await this.save(id, ledger);
      if (operation === 'resolve') this.wakeItemWaiters(id);
      return output;
    });
  }
  async wait(id: string, options: AttentionReadOptions, waitSeconds: number, signal?: AbortSignal): Promise<AttentionPage> {
    const deadline = this.notificationOptions.monotonicNow() + Math.min(25, Math.max(0, waitSeconds)) * 1000;
    // Install before the first read so a committed event cannot fall between read and listener setup.
    let notify: (() => void) | undefined;
    const listeners = this.listeners.get(id) ?? new Set<() => void>();
    const listener = () => notify?.();
    listeners.add(listener); this.listeners.set(id, listeners);
    try {
      while (true) {
        if (signal?.aborted) throw new AttentionError('cancelled', 'Attention wait cancelled', 499);
        let wake!: () => void;
        const change = new Promise<void>((resolve) => { wake = resolve; });
        notify = wake;
        const page = await this.list(id, { ...options, actionableOnly: true, includeResolved: false });
        if (page.events.length || this.notificationOptions.monotonicNow() >= deadline) return page;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cancel = () => wake();
        try {
          const timeout = new Promise<void>((resolve) => { timer = this.notificationOptions.schedule(resolve, Math.max(0, deadline - this.notificationOptions.monotonicNow())); });
          signal?.addEventListener('abort', cancel, { once: true });
          if (signal?.aborted) wake();
          await Promise.race([change, timeout]);
        } finally { if (timer !== undefined) this.notificationOptions.cancel(timer); signal?.removeEventListener('abort', cancel); }
      }
    } finally { listeners.delete(listener); if (!listeners.size) this.listeners.delete(id); }
  }
  async readItem(id: string, eventId: string): Promise<AttentionItem> {
    return this.withLock(id, async () => {
      const event = (await this.load(id)).events.find(candidate => candidate.id === eventId);
      if (!event) throw new AttentionError('attention_not_found', 'Unknown attention request', 404);
      return publicItem(event);
    });
  }
  /** Long-poll one item: returns when it is resolved, at the deadline (current item), or rejects on abort. An onlooker is no waiter: it cannot stand in for the session. */
  async waitForItem(id: string, eventId: string, waitMs: number, signal?: AbortSignal, reader: AttentionReader = 'older'): Promise<AttentionItem> {
    const ms = Number.isFinite(waitMs) ? Math.min(Math.max(waitMs, 0), ATTENTION_ITEM_WAIT_MAX_SECONDS * 1000) : 0;
    // A zero-wait read is a status check, not a waiter: it never counts toward liveness.
    if (ms <= 0) return this.readItem(id, eventId);
    const deadline = this.notificationOptions.monotonicNow() + ms;
    // Install before the first read so a resolution cannot fall between read and listener setup.
    let notify: (() => void) | undefined;
    const waiters = this.itemWaiters.get(id) ?? new Set<() => void>();
    const waiter = () => notify?.();
    waiters.add(waiter); this.itemWaiters.set(id, waiters);
    const poll = { signal, reader };
    let pollers: Set<{ signal?: AbortSignal; reader: AttentionReader }> | undefined;
    try {
      while (true) {
        if (signal?.aborted) throw new AttentionError('cancelled', 'Attention wait cancelled', 499);
        let wake!: () => void;
        const change = new Promise<void>((resolve) => { wake = resolve; });
        notify = wake;
        const item = await this.readItem(id, eventId);
        if (item.resolvedAt || this.notificationOptions.monotonicNow() >= deadline) return item;
        if (!pollers && reader !== 'onlooker') {
          pollers = this.pollers.get(eventId) ?? new Set();
          pollers.add(poll);
          this.pollers.set(eventId, pollers);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cancel = () => wake();
        try {
          const timeout = new Promise<void>((resolve) => { timer = this.notificationOptions.schedule(resolve, Math.max(0, deadline - this.notificationOptions.monotonicNow())); });
          signal?.addEventListener('abort', cancel, { once: true });
          if (signal?.aborted) wake();
          await Promise.race([change, timeout]);
        } finally { if (timer !== undefined) this.notificationOptions.cancel(timer); signal?.removeEventListener('abort', cancel); }
      }
    } finally {
      waiters.delete(waiter); if (!waiters.size) this.itemWaiters.delete(id);
      if (pollers) {
        pollers.delete(poll);
        if (!pollers.size) this.pollers.delete(eventId);
      }
    }
  }
}
