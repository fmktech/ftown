import { AUTOMATION_REMOVED_MESSAGE, isRetiredAutomationSession } from './retired-automation.js';
import type { Session, SessionBlock } from './types.js';
import type { SessionStore } from './session-store.js';
import type { ProcessRunner } from './claude-runner.js';
import {
  canResumeStoredSession,
  findMissingProviderAuth,
  relaunchFtownSession,
  type CreateFtownSessionDeps,
} from './create-ftown-session.js';
import { loadProviderEnv } from './provider-env-store.js';
import { registerSessionWorkspace } from './session-registry.js';
import { couldNotStart, startFaultOf, UNREACHABLE } from './program-state.js';
import { isTmuxAvailable, killTmuxSession, listFtownTmuxSessions, lookUntilSure, type TmuxLook } from './tmux.js';

export const RESURRECTION_SESSION_TIMEOUT_MS = 60_000;

class ResurrectionTimeoutError extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ResurrectionTimeoutError(`Timed out after ${ms}ms: ${label}`)), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function shouldResurrectStoredSession(session: Session): boolean {
  if (session.status !== 'running' && session.status !== 'pending') return false;
  return !isRetiredAutomationSession(session);
}

export interface SessionResurrectionDeps {
  store: Pick<SessionStore, 'listSessions' | 'listArchived' | 'loadSession' | 'saveSession'>;
  runner: ProcessRunner;
  bridgeId: string;
  sessionFactoryDeps: CreateFtownSessionDeps;
  publishSessionUpdate: (session: Session) => Promise<void>;
  wireTerminalInput: (sessionId: string) => void;
  /**
   * Runs the live exit path's parent-children escalation for a session just
   * marked dead (its children's parent-routed attention items go to the human).
   * Best-effort: a failure is logged and never undoes the dead marking.
   */
  /** `startFailed`: ftown could not start its program again. Without it the program ended while ftown was away, or nobody knows. */
  onSessionDead?: (session: Session, startFailed?: SessionBlock['start']) => Promise<void>;
  withSessionWrite?: (sessionId: string, task: () => Promise<void>) => Promise<void>;
  /** Upper bound on one session's resurrection; a stuck session cannot block the rest. */
  sessionTimeoutMs?: number;
  /** Which programs tmux may still run. Asked once, and only if a session cannot be attached. */
  look?: () => Promise<TmuxLook>;
  /** Writes to the terminal of a session without a program. */
  writeTerminal?: (sessionId: string, text: string) => void;
  /** Exact dedicated-socket operations; injectable without touching a live tmux server. */
  tmux?: {
    available(): boolean;
    list(): string[];
    kill(sessionId: string): Promise<boolean>;
  };
}

/**
 * Resurrection engine: on bridge start, sessions left in a live state by a
 * previous bridge are reattached (tmux), respawned (resume), or marked as
 * error. Historical loop-owned sessions are retired before ordinary resurrection.
 */
export class SessionResurrection {
  private started = false;
  private seen: TmuxLook | undefined;
  /** Sessions whose program may still run although ftown cannot reach it. They are neither started a second time nor taken for ended. */
  readonly unreachable = new Set<string>();
  /**
   * Sessions marked dead inside a per-session write whose onSessionDead hook
   * has not run yet. The hook (failure-monitor settle) takes the SAME
   * non-reentrant per-session write lock, so it must run only after the
   * marking write is released — awaiting it inside the lock deadlocked the
   * whole resurrection loop on the first dead session.
   */
  private pendingDead: { session: Session; startFailed?: SessionBlock['start'] }[] = [];
  /** Sessions whose start itself failed, with the fault. */
  private readonly notStarted = new Map<string, unknown>();

  constructor(private readonly deps: SessionResurrectionDeps) {}

  private async markSessionDead(session: Session, reason?: string, startFailed?: SessionBlock['start']): Promise<void> {
    session.status = 'error';
    session.errorReason = reason;
    session.updatedAt = new Date().toISOString();
    await this.deps.store.saveSession(session);
    await this.deps.publishSessionUpdate(session);
    console.log(`[Bridge] Marked stale session ${session.id} as error`);
    // The parent is gone: its children's parent-routed questions must reach
    // the human now, exactly as the live exit path escalates them. Saved first
    // so the escalation reads the dead status; deferred until the write lock
    // is released (see pendingDead).
    if (this.deps.onSessionDead) this.pendingDead.push({ session, startFailed });
  }

  private async withWrite(sessionId: string, task: () => Promise<void>): Promise<void> {
    try {
      await (this.deps.withSessionWrite ?? (async (_id, run) => run()))(sessionId, task);
    } finally {
      await this.flushDead();
    }
  }

  private async flushDead(): Promise<void> {
    const dead = this.pendingDead.splice(0);
    for (const { session, startFailed } of dead) {
      try {
        await withTimeout(this.deps.onSessionDead!(session, startFailed), this.timeoutMs(), `escalation for ${session.id}`);
      } catch (error) {
        console.error(`[Bridge] Failed to escalate children of dead session ${session.id}:`, error);
      }
    }
  }

  private timeoutMs(): number {
    return this.deps.sessionTimeoutMs ?? RESURRECTION_SESSION_TIMEOUT_MS;
  }

  private async resurrectSession(sessionId: string): Promise<void> {
    const { store, runner, bridgeId, sessionFactoryDeps } = this.deps;
    // Commands run concurrently with the resurrection loop; act on fresh
    // state so a session stopped or removed mid-loop is not respawned.
    const session = await store.loadSession(sessionId);
    if (!session || !shouldResurrectStoredSession(session)) return;
    if (runner.isRunning(session.id)) return;

    if (runner.reattach(session.id, {
      workingDir: session.workingDir,
      parentSessionId: session.parentSessionId,
    })) {
      session.status = 'running';
      session.bridgeId = bridgeId;
      session.errorReason = undefined;
      session.updatedAt = new Date().toISOString();
      await store.saveSession(session);
      await this.deps.publishSessionUpdate(session);
      this.deps.wireTerminalInput(session.id);
      registerSessionWorkspace(session.id, session.workingDir);
      console.log(`[Bridge] Resurrected session ${session.id} via tmux reattach`);
      return;
    }

    // A direct one was never in tmux, and ended with the ftown before.
    if (session.runtime !== 'direct' && this.seen && (this.seen.unsure || this.seen.here.has(session.id) || this.seen.elsewhere.has(session.id))) {
      this.unreachable.add(session.id);
      if (session.status !== 'running') {
        session.status = 'running';
        await store.saveSession(session);
        await this.deps.publishSessionUpdate(session);
      }
      this.deps.writeTerminal?.(session.id, `\r\n${UNREACHABLE}\r\n`);
      console.error(`[Bridge] Session ${session.id} is not started again, its program may still run: ${this.seen.unsure ?? 'it is in another tmux server'}`);
      return;
    }

    if (canResumeStoredSession(session)) {
      const miss = findMissingProviderAuth(session.shellType, {
        processEnv: process.env,
        storeEnv: loadProviderEnv(),
      });
      if (miss) {
        await this.markSessionDead(session, miss.message);
        return;
      }
      // The custom-vs-rebuilt resume-command decision lives in
      // deriveRelaunchCommand, inside relaunchFtownSession.
      const resumeCommand = await relaunchFtownSession(sessionFactoryDeps, session, 'resume')
        .catch((error: unknown) => { this.notStarted.set(session.id, error); throw error; });
      console.log(`[Bridge] Resurrected session ${session.id} via resume respawn: ${resumeCommand}`);
      return;
    }

    await this.markSessionDead(session);
  }

  async resurrectSessions(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const { store } = this.deps;
    const sessions = await store.listSessions();

    const tmux = this.deps.tmux ?? {
      available: isTmuxAvailable, list: listFtownTmuxSessions, kill: killTmuxSession,
    };
    const liveTmuxIds = new Set(tmux.available() ? tmux.list() : []);
    const retiredIds = new Set(sessions.filter(isRetiredAutomationSession).map((session) => session.id));
    // Only explicit historical provenance proves ownership. Do not inspect loop
    // definitions, prompts, names, or project data. Retry cleanup on later starts
    // even if an earlier start already marked this record error.
    for (const snapshot of sessions) {
      if (!retiredIds.has(snapshot.id)) continue;
      try {
        await this.withWrite(snapshot.id, async () => {
        const current = await store.loadSession(snapshot.id);
        if (!current || !isRetiredAutomationSession(current)) return;
        let cleanupFailed = false;
        if (liveTmuxIds.has(current.id)) {
          try { cleanupFailed = !await tmux.kill(current.id); }
          catch { cleanupFailed = true; }
        }
        const reason = cleanupFailed
          ? `${AUTOMATION_REMOVED_MESSAGE}; failed to stop retired tmux session ${current.id}; cleanup will retry on bridge restart`
          : AUTOMATION_REMOVED_MESSAGE;
        if (cleanupFailed) console.error(`[Bridge] ${reason}`);
        if (current.status === 'running' || current.status === 'pending' || cleanupFailed
          || current.errorReason?.startsWith(`${AUTOMATION_REMOVED_MESSAGE}; failed to stop`)) {
          await this.markSessionDead(current, reason);
        }
        });
      } catch (error) {
        console.error(`[Bridge] Failed to retire automation session ${snapshot.id}:`, error);
      }
    }

    // Reap tmux sessions for OUR dead store records (removed records, failed
    // kills) before resurrection re-creates any. Archived tombstones count as
    // dead too: remove_session deletes the store record, so a failed tmux
    // kill would otherwise leave a permanently invisible live agent. Tmux
    // sessions with ids we have no record of are left alone — they may
    // belong to another bridge running on this machine.
    if (liveTmuxIds.size > 0) {
      const archived = await store.listArchived();
      const currentIds = new Set(sessions.map((session) => session.id));
      const retiredArchiveIds = new Set(archived
        .filter((record) => isRetiredAutomationSession(record) && !currentIds.has(record.id))
        .map((record) => record.id));
      const deadIds = new Set([
        ...sessions
          .filter((s) => s.status !== 'running' && s.status !== 'pending')
          .map((s) => s.id),
        ...archived.map((a) => a.id),
      ]);
      // A live store record outranks any tombstone for the same id (crash
      // between archive and delete leaves both): never reap resurrectables.
      for (const s of sessions) {
        if (s.status === 'running' || s.status === 'pending') {
          deadIds.delete(s.id);
        }
      }
      for (const tmuxId of liveTmuxIds) {
        if (deadIds.has(tmuxId) && !retiredIds.has(tmuxId)) {
          console.log(`[Bridge] Killing tmux session for dead session ${tmuxId}`);
          const stopped = await tmux.kill(tmuxId);
          if (!stopped && retiredArchiveIds.has(tmuxId)) {
            console.error(`[Bridge] ${AUTOMATION_REMOVED_MESSAGE}; failed to stop archived retired tmux session ${tmuxId}; cleanup will retry on bridge restart`);
          }
        }
      }
    }

    const candidates = sessions.filter(shouldResurrectStoredSession);
    console.log(`[Bridge] Resurrecting ${candidates.length} session(s)`);
    // Before the first start: the start of one would look like another server to the next.
    const look = this.deps.look ?? (this.deps.tmux ? undefined : () => lookUntilSure(5));
    if (look && candidates.some(session => !liveTmuxIds.has(session.id))) this.seen = await look();
    let failed = 0;
    for (const session of candidates) {
      try {
        // The timeout bounds the wait, not the work: a stuck relaunch keeps
        // its write lock, but the loop moves on to the next session.
        await withTimeout(this.withWrite(session.id, () => this.resurrectSession(session.id)),
          this.timeoutMs(), `resurrect ${session.id}`);
      } catch (err) {
        failed++;
        console.error(`[Bridge] Failed to resurrect session ${session.id}:`, err);
        // After a timeout the write lock is still held by the stuck task;
        // mark directly rather than queueing behind it forever.
        const mark = async () => {
          const current = await store.loadSession(session.id);
          if (!current) return;
          // A timed-out relaunch may still finish; never mark a live process dead.
          if (err instanceof ResurrectionTimeoutError
            && (!shouldResurrectStoredSession(current) || this.deps.runner.isRunning(session.id))) return;
          {
            // It can also have failed after the start, while the session was saved or published.
            const fault = this.notStarted.get(session.id);
            if (err !== fault || this.deps.runner.mayHaveProgram(session.id)) {
              await this.markSessionDead(current, err instanceof ResurrectionTimeoutError ? err.message : undefined);
              return;
            }
            const words = couldNotStart(err instanceof Error ? err.message : String(err)), why = startFaultOf(err);
            this.deps.writeTerminal?.(session.id, `\r\n${words}\r\n`);
            await this.markSessionDead(current, words, { failed: true, ...(why && { why }) });
          }
        };
        try {
          if (err instanceof ResurrectionTimeoutError) { try { await mark(); } finally { await this.flushDead(); } }
          else await withTimeout(this.withWrite(session.id, mark), this.timeoutMs(), `mark ${session.id}`);
        } catch (markErr) {
          console.error(`[Bridge] Failed to mark session ${session.id} as error:`, markErr);
        }
      }
    }
    console.log(`[Bridge] Session resurrection finished: ${candidates.length - failed} ok, ${failed} failed of ${candidates.length}`);
  }
}
