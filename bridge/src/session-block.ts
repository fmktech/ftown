/**
 * Records a blocked sub-state when a child hits a harness limit or ends
 * without a result, and tells the parent once per transition.
 */
import { sanitizeAttentionText, type Activity } from './attention-events.js';
import { detectLimit, limitAbovePrompt, stripScreenAnsi, type LimitHit, type LimitReason } from './harness-limits.js';
import { startWords } from './program-state.js';
import type { BlockReason, Session, SessionBlock, SessionStatus, StartFault } from './types.js';
import { AUTOMATION_REMOVED_MESSAGE } from './wire-types.js';

const RING_CHARS = 16_384;
const SCREEN_LINES = 20;
const SCREEN_CHARS = 1500;
const ERROR_CHARS = 2000;
const MAIL_CHARS = 8000;
const ATTENTION_CHARS = 2000;
const BACKOFF_MS = 5000;
/** A working agent animates its screen. One that counts as working and is silent for this long has stopped without saying so. */
const SILENT_MS = 15_000;
/** How a harness marks its own error line. A reply does not start like this. */
const ERROR_MARK = /^\s*[■✖✗⚠×]/;
const LATE_HOOK_MS = 1000;
/** A limit without a reset time that is met again is news only after a turn that ended well, or after this long. */
const SAME_INCIDENT_MS = 60 * 60_000;
/** Failure annotations are transient even if a session never emits again. */
export const BLOCK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function clearSessionBlock(session: Session): void {
  const block = session.block;
  if (!block) return;
  // lastError is written together with the block by this monitor. Keep the
  // terminal status/errorReason itself, which describes process lifecycle.
  delete session.lastError;
  delete session.block;
}

export interface FailureLifecycle {
  kind: 'output' | 'completed' | 'error';
  message?: string;
  /** There was no program at all. */
  startFailed?: SessionBlock['start'];
  /** For an end: no other run of the program has begun since. */
  current?: () => boolean;
}

export interface BlockedMailContext {
  id: string;
  name: string;
  reason: BlockReason;
  resetAt?: string;
  exitCode?: number;
  start?: SessionBlock['start'];
  worktree?: string;
  branch?: string;
  pullRequest?: string;
  planItem?: string;
  screenTail: string;
}

export interface SessionFailureDeps {
  loadSession(id: string): Promise<Session | null>;
  saveSession(session: Session): Promise<void>;
  publishSession(session: Session): Promise<void>;
  withSessionWrite(id: string, task: () => Promise<void>): Promise<void>;
  /** The last `chars` characters of the terminal log. */
  loadTerminalTail?(id: string, chars: number): Promise<string>;
  /** `waiting`: something asks for an answer. */
  loadActivity?(id: string): Promise<Activity & { waiting?: boolean }>;
  /** The screen as a viewer sees it. */
  loadScreen?(id: string): Promise<string>;
  loadParent?(child: Session): Promise<Session | null>;
  remoteResultReported?(child: Session): Promise<boolean>;
  listMail?(sessionId: string): Promise<Array<{ from: string; type: string }>>;
  acceptMail(parent: Session, body: { from: string; fromName?: string; type: 'escalation'; idempotencyKey: string; body: string }): Promise<{ ok: boolean; queued?: boolean; error?: string }>;
  recordAttention(sessionId: string, input: { title: string; message: string; notificationId: string }): Promise<boolean>;
  /** Closes the notices made by recordAttention. */
  closeBlockNotices?(sessionId: string): Promise<void>;
  now?: () => Date;
  debounceMs?: number;
}

const working = (activity: Activity): boolean => activity.state === 'thinking' || activity.state === 'tool_use';

export function transitionKey(reason: BlockReason, resetAt: string | undefined, status: SessionStatus): string {
  return `${reason}|${resetAt ?? ''}|${status}`;
}

/** The block of a start that failed before a program came to be. Whoever asked for the start hears of it at once, so it counts as told. */
export function blockOfFailedStart(why: StartFault | undefined, at: string): SessionBlock {
  return { reason: 'crashed', screenTail: '', start: { failed: true, ...(why && { why }) }, detectedAt: at, transitionKey: transitionKey('crashed', undefined, 'error'), notifiedAt: at };
}

export function screenTail(raw: string, maxLines = SCREEN_LINES, maxChars = SCREEN_CHARS): string {
  const lines = stripScreenAnsi(raw)
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim())
    .filter((line) => line.length > 0);
  const tail = lines.slice(-maxLines).join('\n');
  return tail.length > maxChars ? tail.slice(-maxChars) : tail;
}

export function parseExitCode(message: string | undefined): number | undefined {
  if (!message) return undefined;
  const match = message.match(/(?:exited|exit) with code (-?\d+)/i);
  if (!match) return undefined;
  const code = Number(match[1]);
  return Number.isInteger(code) ? code : undefined;
}

export function buildBlockedMail(context: BlockedMailContext): string {
  const lines = [
    'Session blocked',
    `id: ${context.id}`,
    `name: ${context.name}`,
    `reason: ${context.reason}`,
  ];
  if (context.start) lines.push(`start: ${startWords(context.start)}`);
  if (context.resetAt) lines.push(`resetAt: ${context.resetAt}`);
  if (context.exitCode !== undefined) lines.push(`exitCode: ${context.exitCode}`);
  if (context.worktree) lines.push(`worktree: ${context.worktree}`);
  if (context.branch) lines.push(`branch: ${context.branch}`);
  if (context.pullRequest) lines.push(`pullRequest: ${context.pullRequest}`);
  if (context.planItem) lines.push(`planItem: ${context.planItem}`);
  if (context.screenTail) {
    lines.push('screen:');
    lines.push(context.screenTail);
  }
  const body = lines.join('\n');
  return body.length > MAIL_CHARS ? body.slice(0, MAIL_CHARS) : body;
}

export interface ClassifiedFailure {
  /** Leave the stored session alone. */
  action: 'ignore' | 'apply';
  block?: SessionBlock;
  lastError?: string;
  /** Set only when the session status is error. */
  errorReason?: string;
  exitCode?: number;
  notify: boolean;
}

function retirement(message: string | undefined, errorReason: string | undefined): boolean {
  return message === AUTOMATION_REMOVED_MESSAGE || errorReason === AUTOMATION_REMOVED_MESSAGE;
}

function limitReason(reason: LimitReason | BlockReason | undefined): reason is LimitReason {
  return reason === 'usage_limit' || reason === 'rate_limit' || reason === 'auth';
}

function describeLastError(input: {
  reason: BlockReason;
  line?: string;
  message?: string;
  tail: string;
  exitUnavailable: boolean;
}): string {
  let base: string;
  if (input.line && limitReason(input.reason)) {
    base = `${input.reason}: ${input.line}`;
  } else if (input.exitUnavailable) {
    const message = input.message?.trim() || 'process ended';
    base = /exit code unavailable/i.test(message) ? message : `${message} (exit code unavailable)`;
  } else if (input.reason === 'exited' && !input.message?.trim()) {
    base = 'process ended without a result';
  } else if (input.message?.trim()) {
    base = input.message.trim();
  } else {
    base = 'process ended without an exit code';
  }
  const tail = input.tail.trim();
  const text = tail && !base.includes(tail) ? `${base}\n${tail}` : base;
  return sanitizeAttentionText(text, ERROR_CHARS) || 'process ended without an exit code';
}

/**
 * Decide the blocked sub-state for one observation.
 * A completed session that already sent a result is not a failure.
 * A screen match (usage, rate, auth) wins over crashed or exited.
 */
export function classifyFailure(input: {
  session: Session;
  screen: string;
  message?: string;
  hasResult: boolean;
  now: Date;
  /** Found by other means than the screen. */
  hit?: LimitHit;
  startFailed?: SessionBlock['start'];
}): ClassifiedFailure {
  const { session } = input;
  if (retirement(input.message, session.errorReason)) return { action: 'ignore', notify: false };
  const status = session.status;
  if (status === 'completed' && input.hasResult) return { action: 'ignore', notify: false };
  if (status !== 'running' && status !== 'error' && status !== 'completed') return { action: 'ignore', notify: false };

  const hit = input.hit ?? detectLimit(session.shellType, input.screen, input.now);
  const ending = status === 'error' || status === 'completed';
  if (status === 'running' && !hit) return { action: 'ignore', notify: false };
  if (!ending && !hit) return { action: 'ignore', notify: false };
  // A shell reaches completed when it is stopped or its command finishes.
  // It never mails a result, so that transition is not a missing report.
  // A limit or auth screen still counts, and status error still counts.
  if (status === 'completed' && session.shellType === 'shell' && !hit) {
    return { action: 'ignore', notify: false };
  }

  const exitUnavailable = Boolean(input.message && /without recording an exit code/i.test(input.message));
  const parsedCode = exitUnavailable ? undefined : parseExitCode(input.message);
  const reason: BlockReason = hit?.reason ?? (status === 'error' ? 'crashed' : 'exited');
  const resetAt = hit?.resetAt;
  const key = transitionKey(reason, resetAt, status);
  const existing = session.block;
  if (existing?.transitionKey === key && existing.notifiedAt) return { action: 'ignore', notify: false };

  const tail = sanitizeAttentionText(screenTail(input.screen), SCREEN_CHARS);
  const storedTail = tail || (input.startFailed ? undefined : existing?.screenTail) || '';
  const lastError = describeLastError({
    reason,
    line: hit?.line,
    message: input.message,
    tail: storedTail,
    exitUnavailable,
  });
  const block: SessionBlock = {
    reason,
    ...(resetAt ? { resetAt } : {}),
    screenTail: storedTail,
    ...(input.startFailed ? { start: input.startFailed } : {}),
    ...(parsedCode !== undefined ? { exitCode: parsedCode } : {}),
    detectedAt: existing?.transitionKey === key ? existing.detectedAt : input.now.toISOString(),
    transitionKey: key,
  };
  return {
    action: 'apply',
    block,
    lastError,
    ...(status === 'error' ? { errorReason: lastError } : {}),
    ...(parsedCode !== undefined ? { exitCode: parsedCode } : {}),
    notify: true,
  };
}

function combineScreen(log: string, pending: string): string {
  if (!pending) return log.slice(-RING_CHARS);
  if (log.endsWith(pending)) return log.slice(-RING_CHARS);
  return (log + pending).slice(-RING_CHARS);
}

/** What Claude's name for a failed turn means here. Other failures (overload, a bad request) are not a limit. */
const TURN_ERRORS: Record<string, LimitReason> = {
  rate_limit: 'rate_limit', billing_error: 'usage_limit', authentication_failed: 'auth', oauth_org_not_allowed: 'auth', account_on_hold: 'auth',
};

export class SessionFailureMonitor {
  private readonly buffers = new Map<string, string>();
  /** What a run begun by Rerun has written so far. The terminal log also holds the words of the runs before it. */
  private readonly ofThisRun = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly silent = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly backoffUntil = new Map<string, number>();
  private readonly observed = new Set<string>();
  /** When each limit without a reset time was last reported, by session and transition key. */
  private readonly reported = new Map<string, Map<string, number>>();
  /** When a turn last failed on a limit. A login block that is met again keeps the time of its first failure. */
  private readonly failedAt = new Map<string, number>();
  private readonly debounceMs: number;

  constructor(private readonly deps: SessionFailureDeps) {
    this.debounceMs = deps.debounceMs ?? 200;
  }

  /** Buffer live output and classify once the screen has been quiet. */
  observe(sessionId: string, chunk: string): void {
    if (!chunk) return;
    this.endSilence(sessionId);
    const next = (this.buffers.get(sessionId) ?? '') + chunk;
    this.buffers.set(sessionId, next.length > RING_CHARS ? next.slice(-RING_CHARS) : next);
    const written = this.ofThisRun.get(sessionId);
    if (written !== undefined) this.ofThisRun.set(sessionId, (written + chunk).slice(-RING_CHARS));
    const pending = this.timers.get(sessionId);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.evaluate(sessionId, { kind: 'output' }).catch((err) => {
        console.error(`[Bridge] Failed to classify session ${sessionId}:`, err instanceof Error ? err.message : err);
      });
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(sessionId, timer);
  }

  /**
   * Somebody started the program again. What the run before it left behind is settled: its last words, what was already reported, and
   * the notice of its end. Called inside the session's write lock, before any output of the new run. The program runs already, so
   * nothing here may fail.
   */
  async newRun(sessionId: string): Promise<void> {
    for (const kept of [this.buffers, this.backoffUntil, this.reported]) kept.delete(sessionId);
    this.ofThisRun.set(sessionId, '');
    try {
      await this.deps.closeBlockNotices?.(sessionId);
    } catch (err) {
      console.error(`[Bridge] Failed to close the notice of the run before, session ${sessionId}:`, err instanceof Error ? err.message : err);
    }
  }

  /** The harness reported that a turn ended on an API error, with the text it showed. */
  async turnFailed(sessionId: string, error: string, message: string): Promise<void> {
    this.endSilence(sessionId);
    await this.deps.withSessionWrite(sessionId, async () => {
      const session = await this.deps.loadSession(sessionId);
      if (session?.status !== 'running') return;
      const reason = TURN_ERRORS[error];
      const line = message.split('\n')[0].trim() || error;
      const hit = detectLimit(session.shellType, message, this.now()) ?? (reason && { reason, line });
      if (hit) this.failedAt.set(sessionId, this.now().getTime());
      if (hit) await this.apply(session, classifyFailure({ session, screen: message, hasResult: false, now: this.now(), hit }));
    });
  }

  /**
   * A hook says that a prompt came, a tool ran, or a turn ended well. New work ends a limit. An expired login is over only when the
   * model answered, which a prompt does not show.
   */
  async agentWorks(sessionId: string, sign: 'prompt' | 'tool' | 'ended'): Promise<void> {
    const over = (session: Session | null): session is Session => limitReason(session?.block?.reason) && session?.status === 'running'
      && (sign !== 'prompt' || session.block!.reason !== 'auth')
      // Hooks of the turn that failed may arrive after its end.
      && this.now().getTime() - Math.max(Date.parse(session.block!.detectedAt), this.failedAt.get(sessionId) ?? 0) >= LATE_HOOK_MS;
    if (sign !== 'ended' && !over(await this.deps.loadSession(sessionId))) return;
    await this.deps.withSessionWrite(sessionId, async () => {
      const session = await this.deps.loadSession(sessionId);
      if (over(session)) await this.clear(session);
      // A block that is still there means that this is a late hook of the turn that failed.
      if (sign !== 'ended' || session?.status !== 'running' || session.block) return;
      this.reported.delete(sessionId);
      // Not already when a prompt lifts the mark: if the turn fails again, that is not reported anew, so the person needs the first notice.
      await this.deps.closeBlockNotices?.(sessionId);
    });
  }

  private endSilence(sessionId: string): void {
    clearTimeout(this.silent.get(sessionId));
    this.silent.delete(sessionId);
  }

  /**
   * Not every harness says that a limit ended its turn. If the session then still waits for its model, its silent screen tells. While
   * a tool runs, silence means nothing.
   */
  private awaitSilence(sessionId: string): void {
    if (!this.deps.loadScreen) return;
    this.endSilence(sessionId);
    const timer = setTimeout(() => {
      this.silent.delete(sessionId);
      void this.checkSilent(sessionId).catch((err) => {
        console.error(`[Bridge] Failed to classify silent session ${sessionId}:`, err instanceof Error ? err.message : err);
      });
    }, SILENT_MS);
    timer.unref?.();
    this.silent.set(sessionId, timer);
  }

  private async checkSilent(sessionId: string): Promise<void> {
    await this.deps.withSessionWrite(sessionId, async () => {
      const session = await this.deps.loadSession(sessionId);
      if (session?.status !== 'running' || session.block) return;
      const activity = await this.deps.loadActivity!(sessionId);
      if (activity.waiting || activity.state !== 'thinking') return;
      const screen = await this.deps.loadScreen!(sessionId);
      const hit = limitAbovePrompt(session.shellType, screen, this.now());
      if (hit) await this.apply(session, classifyFailure({ session, screen, hasResult: false, now: this.now(), hit }));
    });
  }

  /** Run a pending screen classification now. Tests use this. */
  async flush(sessionId: string): Promise<void> {
    const pending = this.timers.get(sessionId);
    if (pending) clearTimeout(pending);
    this.timers.delete(sessionId);
    await this.evaluate(sessionId, { kind: 'output' });
  }

  /** Classify after the terminal status write has been released. */
  async settle(sessionId: string, event: { kind: 'completed' | 'error'; message?: string; startFailed?: SessionBlock['start']; current?: () => boolean }): Promise<void> {
    this.endSilence(sessionId);
    const pending = this.timers.get(sessionId);
    if (pending) clearTimeout(pending);
    this.timers.delete(sessionId);
    await this.evaluate(sessionId, event);
  }

  /** Remove legacy or inactive annotations after their bounded retention. */
  async expire(sessionId: string): Promise<void> {
    await this.deps.withSessionWrite(sessionId, async () => {
      const session = await this.deps.loadSession(sessionId);
      if (!session?.block) return;
      this.observed.add(sessionId);
      const detected = Date.parse(session.block.detectedAt);
      if (Number.isFinite(detected) && this.now().getTime() - detected < BLOCK_RETENTION_MS) return;
      clearSessionBlock(session);
      session.updatedAt = this.now().toISOString();
      await this.deps.saveSession(session);
      await this.deps.publishSession(session);
    });
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private async evaluate(sessionId: string, event: FailureLifecycle): Promise<void> {
    await this.deps.withSessionWrite(sessionId, async () => {
      if (event.current?.() === false) return;
      const session = await this.deps.loadSession(sessionId);
      if (!session) return;
      const written = this.ofThisRun.get(sessionId);
      let log = written ?? '';
      // This runs at every pause of every agent. New output is judged alone, so the log is read only for an end, or when nothing is new.
      const needsLog = event.kind !== 'output' || !(this.observed.has(sessionId) || this.buffers.get(sessionId));
      if (needsLog && written === undefined && this.deps.loadTerminalTail) {
        try { log = await this.deps.loadTerminalTail(sessionId, RING_CHARS); } catch { log = ''; }
      }
      const pending = this.buffers.get(sessionId) ?? '';
      // Once classified, old terminal history cannot classify a recovered or
      // dismissed incident again. Each subsequent output batch is fresh.
      // A program that never began has shown nothing: what is there is of the run before.
      const screen = event.kind !== 'output' && event.startFailed ? '' : event.kind === 'output' && (this.observed.has(sessionId) || pending)
        ? pending : combineScreen(log, pending);
      if (event.kind === 'output' && pending) {
        this.observed.add(sessionId);
        this.buffers.delete(sessionId);
      }
      if (event.kind === 'output' && pending && session.status === 'running' && this.deps.loadActivity) {
        const activity: Activity = await this.deps.loadActivity(sessionId).catch(() => ({ state: 'unknown' }));
        if (working(activity)) {
          this.awaitSilence(sessionId);
          return;
        }
        if (activity.state === 'idle') {
          // The prompt is redrawn under a limit too. Only new work ends it (agentWorks).
          if (limitReason(session.block?.reason)) return;
          // The turn ended as usual, so the agent itself may have written such a line. Claude reports a turn that a limit ended. Of the
          // others only a line marked as an error counts: better to miss a limit than to report one that is not there.
          const hit = detectLimit(session.shellType, screen, this.now());
          if (hit && hit.reason !== 'auth') {
            if (session.shellType === 'claude' || !ERROR_MARK.test(hit.line) || !this.deps.loadScreen) return;
            // A redraw also shows limits of earlier turns. That of the last turn is the last output above the prompt.
            const last = limitAbovePrompt(session.shellType, await this.deps.loadScreen(sessionId), this.now());
            if (!last || !ERROR_MARK.test(last.line)) return;
          }
        }
      }
      if (event.kind === 'output' && pending && session.status === 'running' && session.block && screenTail(screen) && !detectLimit(session.shellType, screen, this.now())) {
        await this.clear(session);
        return;
      }
      const message = event.kind === 'output' ? undefined : event.message ?? session.errorReason;
      const hasResult = session.status === 'completed' || session.status === 'error'
        ? await this.reportedResult(session)
        : false;
      if (session.status === 'completed' && hasResult && session.block) {
        await this.clear(session);
        return;
      }
      await this.apply(session, classifyFailure({ session, screen, message, hasResult, now: this.now(), startFailed: event.startFailed }));
    });
  }

  private async clear(session: Session): Promise<void> {
    clearSessionBlock(session);
    await this.save(session);
  }

  private async save(session: Session): Promise<void> {
    session.updatedAt = this.now().toISOString();
    await this.deps.saveSession(session);
    await this.deps.publishSession(session);
  }

  private async apply(session: Session, decision: ClassifiedFailure): Promise<void> {
    if (decision.action !== 'apply' || !decision.block || !decision.lastError) return;

    session.block = decision.block;
    session.lastError = decision.lastError;
    if (decision.exitCode !== undefined) session.exitCode = decision.exitCode;
    else delete session.exitCode;
    if (session.status === 'error' && decision.errorReason) session.errorReason = decision.errorReason;

    if (decision.notify && !this.backingOff(session.id)) {
      // The transition key is durable before the external write. If the
      // bridge dies after mail append but before the notifiedAt save, retry
      // with the same idempotency key and the inbox will collapse it.
      await this.save(session);
      const sent = await this.notify(session, decision.block);
      if (sent) session.block.notifiedAt = this.now().toISOString();
      else this.backoffUntil.set(session.id, this.now().getTime() + BACKOFF_MS);
    }

    await this.save(session);
  }

  private backingOff(sessionId: string): boolean {
    const until = this.backoffUntil.get(sessionId);
    if (until === undefined) return false;
    if (this.now().getTime() >= until) {
      this.backoffUntil.delete(sessionId);
      return false;
    }
    return true;
  }

  private async reportedResult(session: Session): Promise<boolean> {
    const parentId = session.parentSessionId;
    if (!parentId || !this.deps.listMail) return false;
    try {
      if (session.parentBridgeId && session.parentBridgeId !== session.bridgeId) return !!await this.deps.remoteResultReported?.(session);
      const mail = await this.deps.listMail(parentId);
      return mail.some((message) => message.type === 'result' && message.from === session.id);
    } catch {
      return false;
    }
  }

  private async notify(session: Session, block: SessionBlock): Promise<boolean> {
    if (block.resetAt) return this.report(session, block, block.transitionKey);
    // Each run that crashes is news, once: the time stays with the block when the same end is looked at again.
    if (!limitReason(block.reason)) return this.report(session, block, `${block.transitionKey}|${block.detectedAt}`);
    const reported = this.reported.get(session.id) ?? new Map<string, number>(), now = this.now().getTime();
    if (now - (reported.get(block.transitionKey) ?? -Infinity) < SAME_INCIDENT_MS) return true;
    const sent = await this.report(session, block, `${block.transitionKey}|${block.detectedAt}`);
    if (sent) this.reported.set(session.id, reported.set(block.transitionKey, now));
    return sent;
  }

  /** `incident` tells one report from the next: the same one is delivered once. */
  private async report(session: Session, block: SessionBlock, incident: string): Promise<boolean> {
    const parentId = session.parentSessionId;
    const parent = !parentId ? null : this.deps.loadParent ? await this.deps.loadParent(session) : await this.deps.loadSession(parentId);
    const planItem = parent?.plan?.items.find((item) => item.sessionId === session.id);
    const body = buildBlockedMail({
      id: session.id,
      name: session.name,
      reason: block.reason,
      resetAt: block.resetAt,
      exitCode: block.exitCode,
      start: block.start,
      worktree: session.worktree?.path ?? session.workingDir,
      branch: session.worktree?.branch,
      pullRequest: session.pullRequestUrl,
      planItem: planItem ? `${planItem.id} ${planItem.title}` : undefined,
      screenTail: block.screenTail,
    });
    try {
      if (parent) {
        const accepted = await this.deps.acceptMail(parent, {
          from: session.id,
          fromName: session.name,
          type: 'escalation',
          idempotencyKey: `session-block:${session.id}:${incident}`,
          body,
        });
        // Mail queued for an unreachable manager arrives later, so the human is told as well.
        if (accepted.ok && !accepted.queued) return true;
        if (parent.bridgeId === session.bridgeId) return false;
      }
      const message = sanitizeAttentionText(body, ATTENTION_CHARS);
      return await this.deps.recordAttention(session.id, {
        title: block.start ? 'Could not start' : 'Session blocked',
        message: message || 'Session blocked',
        notificationId: `block:${session.id}:${incident}`.slice(0, 200),
      });
    } catch (err) {
      console.error(`[Bridge] Failed to report blocked session ${session.id}:`, err instanceof Error ? err.message : err);
      return false;
    }
  }
}
