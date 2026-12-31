import { resolveSessionParent } from './session-parent.js';
import { randomUUID } from 'node:crypto';

import { AUTOMATION_REMOVED_CODE, AUTOMATION_REMOVED_MESSAGE, isRetiredAutomationSession } from './retired-automation.js';
import {
  createFtownSession,
  relaunchFtownSession,
  type CreateFtownSessionDeps,
  type CreateFtownSessionInput,
} from './create-ftown-session.js';

import type { RemoveFtownSessionOptions } from './remove-ftown-session.js';
import type { Session, SessionUsage } from './types.js';
import { reviewOf } from './coordination/contract.js';
import type { WorktreeApi } from './coordination/contract-b.js';
import { GitWorktrees } from './worktrees.js';
import { normalizePullRequestUrl } from './pull-request-url.js';
import { lstat } from 'node:fs/promises';
import { currentPreview, preparePreview, preparePreviewAdd, previewAssetPaths, PreviewError, previewChunk, previewStatus, SessionPreviewReader, validFileId, validPreviewId, validRevision } from './session-preview.js';
import type { SessionPreviewChunk, SessionPreviewStatus } from './protocol/session-preview.js';
import type { SessionPreviewSource } from './session-preview-source.js';
import { PREVIEW_CHUNK_BYTES, PREVIEW_MAX_WAIT_MS } from './protocol/session-preview.js';
import { PREVIEW_MAX_WAITERS, PREVIEW_WAIT_CHECK_MS } from './session-preview-source.js';
import { PreviewChatError, PreviewChatStore, validateChatInput } from './preview-chat.js';
import { PREVIEW_CHAT_AGENT_SHELLS } from './protocol/preview-chat.js';
import type { PreviewChatErrorCode, PreviewChatInput, PreviewChatPage, PreviewChatWriteResult } from './protocol/preview-chat.js';
import type { AcceptMailResult } from './mail-delivery.js';
import { clearSessionBlock } from './session-block.js';
import { STARTING, UNREACHABLE } from './program-state.js';
import type { ProgramState } from './tmux.js';
import type { TerminalManager } from './terminal-manager.js';

/**
 * Transport-agnostic session operations, defined ONCE and shared by the two
 * dispatch surfaces (the Centrifugo RPC switch in index.ts and the local HTTP
 * router in local-api-server.ts). Methods take already-parsed typed input and
 * return typed results/errors; the adapters own all wire concerns (command
 * envelopes, HTTP statuses, toWireSession payload shaping).
 *
 * Error-propagation contract (matches the pre-refactor adapters byte for byte):
 * - `create` and `retry` let ProviderAuthMissingError / WorkingDirMissingError /
 *   generic Errors THROW — each adapter already owns a per-error-class mapping
 *   (RPC outer catch with the working-dir data envelope; HTTP 422/400/500).
 * - State/lookup failures return typed `{ ok: false, code, message }` results.
 */

export type SessionErrorCode = 'not_found' | 'invalid' | 'too_large' | 'conflict' | typeof AUTOMATION_REMOVED_CODE;

export interface SessionControllerError {
  ok: false;
  code: SessionErrorCode;
  message: string;
}

export type SessionControllerResult<T> = ({ ok: true } & T) | SessionControllerError;

/** Combined rename/reparent input. `parent` PRESENT means "reparent"; a value
 * of null/undefined/'' clears the parent (both dispatchers treat all three as
 * clear). `value` is unknown so adapters can hand over unvalidated wire input. */
export interface SessionUpdateInput {
  name?: string;
  parent?: { value: unknown; bridgeId?: string };
  pullRequestUrl?: string | null;
  projectName?: unknown;
  /** Stable project ID for a project move; resolved from the board directory when omitted. */
  projectId?: unknown;
}

/** Narrow structural slice of SessionStore so tests can use in-memory fakes. */
export interface SessionStoreLike {
  loadSession(sessionId: string): Promise<Session | null>;
  saveSession(session: Session): Promise<void>;
  listSessions(): Promise<Session[]>;
  clearTerminalLog(sessionId: string): Promise<void>;
}

export interface SessionControllerDeps {
  store: SessionStoreLike;
  runner: { stop(sessionId: string): boolean };
  /** Whether a session that is stored as running has a program. 'gone' only if that is certain. Without it no such session is freed. */
  programState?(sessionId: string): Promise<ProgramState | 'waiting'>;
  previewChat?: PreviewChatStore;
  previewChatBridgeId?: string;
  previewChatRunning?(sessionId: string): boolean;
  enqueuePreviewChat?(session: Session, text: string): Promise<AcceptMailResult>;
  publishSessionUpdate(session: Session): Promise<void>;
  /** removeFtownSession closed over its dep bundle. Returns the removed
   * session, or null when nothing was removed (unknown id, or the
   * onlyIfFinished guard rejected it). */
  removeSession(
    sessionId: string,
    options?: RemoveFtownSessionOptions,
  ): Promise<Session | null>;
  /** Full factory bundle, required by create/retry only. */
  sessionFactory?: CreateFtownSessionDeps;
  /** Optional: extract token/cost usage from harness-native session files.
   * Required only by usage(); omitted in adapters that never call it. */
  collectUsage?(session: Session): Promise<SessionUsage | null>;
  previewReader?: SessionPreviewReader;
  worktrees?: WorktreeApi;
  // ---- Runtime closures still owned by index.ts. They are injected rather
  // than restructured out of index.ts (a later task splits that file); only
  // stop/clearTerminal need them, so the HTTP adapter may omit them.
  publishSyntheticStop?(sessionId: string, reason: 'complete' | 'error' | 'stopped'): void;
  withSessionWrite?(sessionId: string, task: () => Promise<void>): Promise<void>;
  unregisterSession?(sessionId: string): void;
  flushTerminalBuffer?(sessionId: string): void;
  terminals?: Pick<TerminalManager, 'clear'>;
  /** After a retry has started the program, still inside the session's write. */
  onRerun?(sessionId: string): Promise<void>;
  /**
   * Live session, after a successful stop and immediately before archive/remove.
   * Must run before the store record is deleted: the exit handler cannot reload it.
   */
  onSessionEnding?(session: Session): Promise<void>;
}

export type WorktreeRemoveMode = 'auto' | 'keep' | 'force';

export interface WorktreeRemoveOutcome {
  action: 'removed' | 'retained' | 'none';
  /** Retained: why. Removed by force: what went with it. */
  reason?: string;
  /** Where a retained one is. */
  path?: string;
}

export class SessionController {
  private readonly deps: SessionControllerDeps;
  private hierarchyWrites = Promise.resolve();
  private readonly metadataWrites = new Map<string, Promise<void>>();
  private readonly previewReader: SessionPreviewReader;
  private readonly worktrees: WorktreeApi;

  constructor(deps: SessionControllerDeps) {
    this.deps = deps;
    this.previewReader = deps.previewReader ?? new SessionPreviewReader();
    this.worktrees = deps.worktrees ?? new GitWorktrees();
  }

  private require<T>(dep: T | undefined, name: string): T {
    if (dep === undefined) {
      throw new Error(`SessionController: ${name} dependency not wired`);
    }
    return dep;
  }

  /** Create + launch a session. Throws (see class doc) — adapters map errors. */
  async create(input: CreateFtownSessionInput): Promise<Session> {
    const factory = this.require(this.deps.sessionFactory, 'sessionFactory');
    return createFtownSession(factory, input);
  }

  /** Stop a running session and persist/publish its completed state. */
  async stop(sessionId: string): Promise<{ stopped: boolean; error?: string }> {
    const stopped = this.deps.runner.stop(sessionId);
    if (stopped) {
      this.require(this.deps.publishSyntheticStop, 'publishSyntheticStop')(sessionId, 'stopped');
      let ended: Session | undefined;
      await this.require(this.deps.withSessionWrite, 'withSessionWrite')(sessionId, async () => {
        const session = await this.deps.store.loadSession(sessionId);
        if (session) {
          session.status = 'completed';
          session.updatedAt = new Date().toISOString();
          await this.deps.store.saveSession(session);
          await this.deps.publishSessionUpdate(session);
          ended = session;
        }
      });
      if (ended) await this.noteSessionEnding(ended);
      this.require(this.deps.unregisterSession, 'unregisterSession')(sessionId);
    }
    return stopped ? { stopped } : this.free(sessionId);
  }

  /** There was nothing to stop. If the session is stored as running all the same, it is stopped now, provided its program is certainly gone. */
  private async free(sessionId: string): Promise<{ stopped: boolean; error?: string }> {
    if (!this.deps.programState) return { stopped: false };
    let state: ProgramState | 'waiting' = 'there';
    const freed = await this.withSessionMutation(sessionId, async () => {
      const session = await this.deps.store.loadSession(sessionId);
      if (session?.status !== 'running') return undefined;
      state = await this.deps.programState!(sessionId);
      if (state !== 'gone') return undefined;
      session.status = 'completed';
      session.updatedAt = new Date().toISOString();
      await this.deps.store.saveSession(session);
      await this.deps.publishSessionUpdate(session);
      return session;
    });
    if (!freed) return { stopped: false, ...((state as string) === 'unknown' ? { error: UNREACHABLE } : {}) };
    this.deps.publishSyntheticStop?.(sessionId, 'stopped');
    await this.noteSessionEnding(freed);
    this.deps.unregisterSession?.(sessionId);
    return { stopped: true };
  }

  /** Why nobody can say that its program is stopped. */
  private async outOfReach(session: Session): Promise<string | undefined> {
    if (session.status !== 'running' && session.status !== 'pending') return undefined;
    const state = await this.deps.programState?.(session.id);
    return state === 'unknown' ? UNREACHABLE : state === 'waiting' ? STARTING : undefined;
  }

  /** Before another agent takes over its work. */
  async assertInReach(sessionId: string): Promise<void> {
    const session = await this.deps.store.loadSession(sessionId);
    const error = session && await this.outOfReach(session);
    if (error) throw new Error(error);
  }

  /** Best-effort. A failure here must not block stop or archive. */
  private async noteSessionEnding(session: Session): Promise<void> {
    if (!this.deps.onSessionEnding) return;
    try {
      await this.deps.onSessionEnding(session);
    } catch (error) {
      console.warn(
        '[SessionController] Failed to escalate attention before session ended:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  list(): Promise<Session[]> {
    return this.deps.store.listSessions();
  }

  get(sessionId: string): Promise<Session | null> {
    return this.deps.store.loadSession(sessionId);
  }

  async dismissBlock(sessionId: string, bridgeId: string, transitionKey: string, detectedAt: string): Promise<SessionControllerResult<{ session: Session }>> {
    return this.withSessionMutation(sessionId, async () => {
      const session = await this.deps.store.loadSession(sessionId);
      if (!session || session.bridgeId !== bridgeId) return { ok: false, code: 'not_found', message: 'Session not found' };
      if (session.block?.transitionKey === transitionKey && session.block.detectedAt === detectedAt) {
        clearSessionBlock(session);
        session.updatedAt = new Date().toISOString();
        await this.deps.store.saveSession(session);
        await this.deps.publishSessionUpdate(session);
      }
      return { ok: true, session };
    });
  }

  /** Puts one review or question of a card away, or back. For another one than the one named nothing changes. */
  async dismissReview(sessionId: string, bridgeId: string, reviewId: string, dismissed: boolean): Promise<SessionControllerResult<{ session: Session }>> {
    return this.withSessionMutation(sessionId, async () => {
      const session = await this.deps.store.loadSession(sessionId);
      if (!session || session.bridgeId !== bridgeId) return { ok: false, code: 'not_found', message: 'Session not found' };
      if (session.card && reviewOf(session.card) === reviewId && !!session.card.reviewDismissed !== dismissed) {
        const { reviewDismissed: _before, ...card } = session.card;
        session.card = { ...card, reviewId, ...(dismissed && { reviewDismissed: true as const }) };
        session.updatedAt = new Date().toISOString();
        await this.deps.store.saveSession(session);
        await this.deps.publishSessionUpdate(session);
      }
      return { ok: true, session };
    });
  }

  private async chat<T>(sessionId: string, task: (store: PreviewChatStore, session: Session) => Promise<T>): Promise<({ ok: true } & T) | { ok: false; code: PreviewChatErrorCode; message: string }> {
    try {
      return await this.withSessionMutation(sessionId, async () => {
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) throw new PreviewChatError('invalid', 'Invalid session');
        const session = await this.deps.store.loadSession(sessionId);
        if (!session) throw new PreviewChatError('not_found', 'Session not found');
        if (!this.deps.previewChat || !this.deps.previewChatBridgeId) throw new PreviewChatError('unavailable', 'Conversation unavailable');
        if (session.bridgeId !== this.deps.previewChatBridgeId) throw new PreviewChatError('not_found', 'Session not found');
        return { ok: true as const, ...await task(this.deps.previewChat, session) };
      });
    } catch (error) {
      return { ok: false, code: error instanceof PreviewChatError ? error.code : 'unavailable', message: error instanceof PreviewChatError ? error.message : 'Conversation unavailable' };
    }
  }
  listPreviewChat(sessionId: string, cursor?: string): Promise<({ ok: true; page: PreviewChatPage }) | { ok: false; code: PreviewChatErrorCode; message: string }> {
    return this.chat(sessionId, async store => ({ page: await store.list(sessionId, cursor) }));
  }
  sendPreviewChat(sessionId: string, input: PreviewChatInput): Promise<({ ok: true; result: PreviewChatWriteResult }) | { ok: false; code: PreviewChatErrorCode; message: string }> {
    return this.chat(sessionId, async (store, session) => {
      validateChatInput(input);
      const existing = await store.find(sessionId, input, 'user');
      if (existing) return { result: { sessionId, turn: existing } };
      if (!session.shellType || !PREVIEW_CHAT_AGENT_SHELLS.some(type => type === session.shellType)) throw new PreviewChatError('unsupported', 'Conversation is unavailable for this session');
      if (session.status !== 'running' || !this.deps.previewChatRunning?.(sessionId)) throw new PreviewChatError('not_running', 'Session is not running');
      if (!this.deps.enqueuePreviewChat) throw new PreviewChatError('unavailable', 'Conversation unavailable');
      const turn = await store.reserve(sessionId, input, 'user');
      try {
        const mail = await this.deps.enqueuePreviewChat(session, `${input.text}\n\nReply to the preview conversation with: ftown sessions preview-reply --message <your reply>`);
        if (mail.ok) return { result: { sessionId, turn: await store.markQueued(sessionId, input.id) } };
      } catch { /* Reservation prevents unsafe retry after uncertain delivery. */ }
      return { result: { sessionId, turn } };
    });
  }
  replyPreviewChat(sessionId: string, input: PreviewChatInput): Promise<({ ok: true; result: PreviewChatWriteResult }) | { ok: false; code: PreviewChatErrorCode; message: string }> {
    return this.chat(sessionId, async store => ({ result: { sessionId, turn: await store.reserve(sessionId, input, 'agent') } }));
  }

  /**
   * Per-session token/cost usage. Returns the persisted snapshot for terminal
   * sessions; live sessions are always recollected because their totals are
   * still moving (including a retried session with an older snapshot). An on-demand result is
   * persisted + published only when the session is terminal — a live
   * session's numbers are still moving, so caching them would go stale.
   */
  async usage(
    sessionId: string,
  ): Promise<SessionControllerResult<{ usage: SessionUsage | null }>> {
    const session = await this.deps.store.loadSession(sessionId);
    if (!session) {
      return { ok: false, code: 'not_found', message: 'Session not found' };
    }
    const isTerminal = session.status === 'completed' || session.status === 'error';
    if (session.usage && isTerminal) {
      return { ok: true, usage: session.usage };
    }
    const collect = this.deps.collectUsage;
    if (!collect) {
      return { ok: true, usage: session.usage ?? null };
    }
    const usage = await collect(session);
    if (usage && isTerminal) await this.withSessionMutation(sessionId, async () => {
      const fresh = await this.deps.store.loadSession(sessionId);
      if (!fresh || (fresh.status !== 'completed' && fresh.status !== 'error')) return;
      fresh.usage = usage;
      fresh.updatedAt = new Date().toISOString();
      await this.deps.store.saveSession(fresh);
      await this.deps.publishSessionUpdate(fresh);
    });
    return { ok: true, usage: usage ?? session.usage ?? null };
  }

  /** Collect several sessions behind one transport request. Missing sessions are omitted. */
  async usages(sessionIds: string[]): Promise<Record<string, SessionUsage | null>> {
    const entries = await Promise.all(
      Array.from(new Set(sessionIds)).map(async (sessionId) => {
        const result = await this.usage(sessionId);
        return result.ok ? ([sessionId, result.usage] as const) : null;
      }),
    );
    return Object.fromEntries(entries.filter((entry) => entry !== null));
  }

  /** Re-run a finished/dead session's stored command verbatim. */
  async retry(sessionId: string): Promise<SessionControllerResult<{ session: Session }>> {
    return this.withSessionMutation(sessionId, async () => {
    const existingSession = await this.deps.store.loadSession(sessionId);
    if (!existingSession) {
      return { ok: false, code: 'not_found', message: 'Session not found' };
    }
    if (isRetiredAutomationSession(existingSession)) {
      return { ok: false, code: AUTOMATION_REMOVED_CODE, message: AUTOMATION_REMOVED_MESSAGE };
    }
    if (existingSession.status === 'running') {
      const state = await this.deps.programState?.(sessionId) ?? 'there';
      if (state === 'unknown') return { ok: false, code: 'conflict', message: UNREACHABLE };
      if (state !== 'gone') return { ok: false, code: 'conflict', message: 'Session is already running' };
    }
    if (!existingSession.command) {
      return { ok: false, code: 'invalid', message: 'Session has no command (created before v0.2.0)' };
    }

    const factory = this.require(this.deps.sessionFactory, 'sessionFactory');
    await relaunchFtownSession(factory, existingSession, 'retry');
    await this.deps.onRerun?.(sessionId);
    return { ok: true, session: existingSession };
    });
  }

  /**
   * Update metadata in one load-mutate-save-publish pass.
   * Only leaves can be moved beneath existing roots. Deeper edges are formed
   * when creating a new child, which cannot already be an ancestor.
   */
  async update(
    sessionId: string,
    input: SessionUpdateInput,
  ): Promise<SessionControllerResult<{ session: Session }>> {
    const update = () => this.withSessionMutation(sessionId, () => this.updateMetadata(sessionId, input));
    if (!input.parent) return update();
    const { value, bridgeId } = input.parent;
    const factory = this.deps.sessionFactory;
    const next = this.hierarchyWrites.then(async () => {
      const target = typeof value === 'string' && value && factory ? { bridgeId: bridgeId ?? factory.bridgeId, id: value } : undefined;
      const done = factory?.hierarchyWrites?.begin(sessionId, target);
      try { return await update(); } finally { done?.(); }
    });
    this.hierarchyWrites = next.then(() => undefined, () => undefined);
    return next;
  }

  private async withSessionMutation<T>(sessionId: string, update: () => Promise<T>): Promise<T> {
    if (this.deps.withSessionWrite) {
      let result!: T;
      await this.deps.withSessionWrite(sessionId, async () => { result = await update(); });
      return result;
    }
    const previous = this.metadataWrites.get(sessionId) ?? Promise.resolve();
    const next = previous.then(update, update);
    const settled = next.then(() => undefined, () => undefined);
    this.metadataWrites.set(sessionId, settled);
    try { return await next; }
    finally { if (this.metadataWrites.get(sessionId) === settled) this.metadataWrites.delete(sessionId); }
  }

  private async updateMetadata(
    sessionId: string,
    input: SessionUpdateInput,
  ): Promise<SessionControllerResult<{ session: Session }>> {
    const session = await this.deps.store.loadSession(sessionId);
    if (!session) {
      return { ok: false, code: 'not_found', message: 'Session not found' };
    }

    if (input.name !== undefined) {
      if (typeof input.name !== 'string' || !input.name) {
        return { ok: false, code: 'invalid', message: 'Invalid name' };
      }
    }

    let projectName: string | undefined;
    if (input.projectName !== undefined) {
      projectName = typeof input.projectName === 'string' ? input.projectName.trim() : '';
      if ((input.projectName !== null && !projectName) || projectName.length > 256 || (input.parent && input.parent.value !== null)) {
        return { ok: false, code: 'invalid', message: 'Invalid project move' };
      }
    }
    let projectId: string | undefined;
    if (projectName) {
      if (input.projectId !== undefined && input.projectId !== null && (typeof input.projectId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.projectId))) {
        return { ok: false, code: 'invalid', message: 'Invalid projectId' };
      }
      if (typeof input.projectId === 'string') projectId = input.projectId;
      else {
        try { projectId = (await this.deps.sessionFactory?.listProjects?.())?.find(project => project.name === projectName)?.id; }
        catch { projectId = undefined; }
      }
    }

    let pullRequestUrl: string | undefined;
    if (input.pullRequestUrl !== undefined && input.pullRequestUrl !== null) {
      try { pullRequestUrl = normalizePullRequestUrl(input.pullRequestUrl); }
      catch { return { ok: false, code: 'invalid', message: 'Invalid pullRequestUrl' }; }
    }
    let parentBridgeId: string | undefined;
    let parentProject: string | undefined;
    let parentProjectId: string | undefined;
    let parentSessionId: string | undefined;
    if (input.parent) {
      const raw = input.parent.value;
      if (raw === null || raw === undefined || raw === '') {
        parentSessionId = undefined;
      } else if (typeof raw !== 'string') {
        return { ok: false, code: 'invalid', message: 'Invalid parentSessionId' };
      } else if (raw === session.id && (!input.parent.bridgeId || input.parent.bridgeId === session.bridgeId)) {
        return { ok: false, code: 'invalid', message: 'Session cannot be its own parent' };
      } else {
        try {
          const ancestry = await resolveSessionParent(this.deps.store, session.bridgeId, raw, input.parent.bridgeId, this.deps.sessionFactory?.loadRemoteParent, this.deps.sessionFactory?.hierarchyWrites);
          if (ancestry.some(p => p.id === session.id && p.bridgeId === session.bridgeId)) {
            return { ok: false, code: 'invalid', message: 'Session cannot be parented under its own descendant' };
          }
          if (ancestry.length !== 1) return { ok: false, code: 'invalid', message: 'Existing sessions can only move under a root session' };
          const parent = ancestry[0];
          parentProject = parent.projectName || 'Unassigned';
          parentProjectId = parent.projectName ? parent.projectId : undefined;
          parentBridgeId = parent.bridgeId;
          parentSessionId = parent.id;
        } catch (error) {
          return { ok: false, code: 'invalid', message: error instanceof Error ? error.message : 'Parent session unavailable' };
        }
      }
      if (session.parentSessionId !== parentSessionId || (session.parentBridgeId ?? session.bridgeId) !== (parentBridgeId ?? session.bridgeId)) {
        const pending = this.deps.sessionFactory?.hierarchyWrites?.pendingParents() ?? [];
        const sessions = await this.deps.store.listSessions();
        let hasChildren = pending.some(p => p.id === session.id && p.bridgeId === session.bridgeId) || sessions.some(candidate => candidate.parentSessionId === session.id && (candidate.parentBridgeId ?? candidate.bridgeId) === session.bridgeId);
        if (!hasChildren && this.deps.sessionFactory?.hasRemoteChildren) {
          try { hasChildren = await this.deps.sessionFactory.hasRemoteChildren(session.id); }
          catch { return { ok: false, code: 'conflict', message: 'Reconnect peer bridges to verify this session has no children' }; }
        }
        if (hasChildren) {
          return {
            ok: false,
            code: 'invalid',
            message: 'Session with children cannot be reparented',
          };
        }
      }
    }

    // Validate the entire update before touching the loaded object: some store
    // implementations return shared references rather than detached snapshots.
    if (input.name !== undefined) session.name = input.name;
    if (projectName) {
      session.projectName = projectName;
      if (projectId) session.projectId = projectId; else delete session.projectId;
    } else if (input.projectName === null) { delete session.projectName; delete session.projectId; }
    if (input.parent) {
      if (parentProject) {
        session.projectName = parentProject;
        if (parentProjectId) session.projectId = parentProjectId; else delete session.projectId;
      }
      session.parentSessionId = parentSessionId;
      session.parentBridgeId = parentBridgeId;
    }
    if (input.pullRequestUrl === null) { delete session.pullRequestUrl; delete session.pullRequestLinkId; }
    else if (pullRequestUrl !== undefined) {
      if (session.pullRequestUrl?.toLowerCase() !== pullRequestUrl.toLowerCase() || !session.pullRequestLinkId) session.pullRequestLinkId = randomUUID();
      session.pullRequestUrl = pullRequestUrl;
    }
    session.updatedAt = new Date().toISOString();
    await this.deps.store.saveSession(session);
    await this.deps.publishSessionUpdate(session);

    return { ok: true, session };
  }

  /** Remove (archive + delete + publish removed). removed=false when nothing
   * was removed — unknown id, or the onlyIfFinished guard rejected it. */
  async remove(
    sessionId: string,
    options?: RemoveFtownSessionOptions,
    worktreeMode: WorktreeRemoveMode = 'auto',
    /** The caller has stopped the program and seen it end. */
    stopped = false,
  ): Promise<{
    removed: boolean;
    /** Why it was refused. */
    error?: string;
    worktreeOutcome?: WorktreeRemoveOutcome;
  }> {
    return this.withSessionMutation(sessionId, async () => {
      const session = await this.deps.store.loadSession(sessionId);
      if (
        !session ||
        (options?.onlyIfFinished &&
          session.status !== 'completed' &&
          session.status !== 'error')
      ) {
        const removed = await this.deps.removeSession(sessionId, options);
        return { removed: removed !== null };
      }

      // Its folder must not go while it may still work there.
      const error = stopped ? undefined : await this.outOfReach(session);
      if (error) return { removed: false, error };

      let worktreeOutcome: WorktreeRemoveOutcome | undefined;

      if (session.worktree?.createdByBridge) {
        this.deps.runner.stop(sessionId);
        const wt = session.worktree;
        if (worktreeMode === 'keep') {
          worktreeOutcome = { action: 'retained', reason: 'kept by request' };
        } else {
          try {
            if (worktreeMode === 'force') {
              let deleteBranch = false;
              try {
                const st = await this.worktrees.status(wt);
                deleteBranch = st.mergedIntoBase;
              } catch {
                deleteBranch = false;
              }
              const goes = await this.worktrees.whatGoes(wt);
              await this.worktrees.remove(wt, {
                force: true,
                deleteBranch,
              });
              worktreeOutcome = { action: 'removed', ...(goes.length && { reason: goes.join('; ') }) };
            } else {
              const st = await this.worktrees.status(wt);
              const decision = this.worktrees.decide(st);
              if (decision.action === 'remove') {
                await this.worktrees.remove(wt, {
                  force: false,
                  deleteBranch: decision.deleteBranch,
                });
                worktreeOutcome = { action: 'removed' };
              } else {
                worktreeOutcome = { action: 'retained', reason: decision.reason };
              }
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            worktreeOutcome = { action: 'retained', reason };
          }
        }

        if (worktreeOutcome.action === 'removed') {
          // list/prune read the archived tombstone. A removed worktree left on
          // that record shows up as "retained: worktree missing".
          delete session.worktree;
          await this.deps.store.saveSession(session);
        } else if (worktreeOutcome.action === 'retained' && worktreeOutcome.reason !== undefined) {
          session.worktree = {
            ...wt,
            retained: {
              reason: worktreeOutcome.reason,
              at: new Date().toISOString(),
            },
          };
          worktreeOutcome.path = wt.path;
          await this.deps.store.saveSession(session);
        }
      }

      await this.noteSessionEnding(session);
      const removed = await this.deps.removeSession(sessionId, options);
      if (!removed) {
        return { removed: false };
      }
      return worktreeOutcome ? { removed: true, worktreeOutcome } : { removed: true };
    });
  }

  async setPreview(sessionId: string, paths: unknown): Promise<SessionControllerResult<{ session: Session; note?: string }>> {
    return this.withSessionMutation(sessionId, async () => {
      const session = await this.deps.store.loadSession(sessionId);
      if (!session) return { ok: false, code: 'not_found', message: 'Session not found' };
      try {
        const prepared = await preparePreview(session, paths);
        session.preview = prepared.preview; session.previewSource = prepared.previewSource;
        session.updatedAt = new Date().toISOString();
        await this.deps.store.saveSession(session);
        await this.deps.publishSessionUpdate(session);
        return { ok: true, session, ...(prepared.note && { note: prepared.note }) };
      } catch (error) {
        if (error instanceof PreviewError) return { ok: false, code: error.reason === 'too_large' ? 'too_large' : 'invalid', message: error.message && error.message !== 'Preview unavailable' ? error.message : 'Invalid preview file' };
        throw error;
      }
    });
  }

  async addPreview(sessionId: string, paths: unknown): Promise<SessionControllerResult<{ session: Session; note?: string }>> {
    return this.withSessionMutation(sessionId, async () => {
      const session = await this.deps.store.loadSession(sessionId);
      if (!session) return { ok: false, code: 'not_found', message: 'Session not found' };
      if (!Array.isArray(paths) || paths.length < 1) {
        return { ok: false, code: 'invalid', message: 'Invalid preview file' };
      }
      for (const entry of paths) {
        if (typeof entry !== 'string') {
          return { ok: false, code: 'invalid', message: 'Invalid preview file' };
        }
      }
      const added = paths as string[];
      const existing =
        session.preview && session.previewSource
          ? currentPreview(session, session.preview.id)
          : null;
      if (!existing || !session.preview || !session.workingDir) {
        try {
          const prepared = await preparePreview(session, added);
          session.preview = prepared.preview; session.previewSource = prepared.previewSource;
          session.updatedAt = new Date().toISOString();
          await this.deps.store.saveSession(session);
          await this.deps.publishSessionUpdate(session);
          return { ok: true, session, ...(prepared.note && { note: prepared.note }) };
        } catch (error) {
          if (error instanceof PreviewError) return { ok: false, code: error.reason === 'too_large' ? 'too_large' : 'invalid', message: error.message && error.message !== 'Preview unavailable' ? error.message : 'Invalid preview file' };
          throw error;
        }
      }
      // Merge path: preparePreviewAdd validates ONLY the incoming command-line
      // paths and carries existing entries over verbatim without re-validation.
      // Within-batch duplicates and the resulting-set cap are enforced there.
      try {
        const prepared = await preparePreviewAdd(session, { preview: session.preview, previewSource: existing }, added);
        session.preview = prepared.preview; session.previewSource = prepared.previewSource;
        session.updatedAt = new Date().toISOString();
        await this.deps.store.saveSession(session);
        await this.deps.publishSessionUpdate(session);
        return { ok: true, session, ...(prepared.note && { note: prepared.note }) };
      } catch (error) {
        if (error instanceof PreviewError) return { ok: false, code: error.reason === 'too_large' ? 'too_large' : 'invalid', message: error.message && error.message !== 'Preview unavailable' ? error.message : 'Invalid preview file' };
        throw error;
      }
    });
  }

  async removePreview(sessionId: string, names: unknown): Promise<SessionControllerResult<{ session: Session }>> {
    return this.withSessionMutation(sessionId, async () => {
      const session = await this.deps.store.loadSession(sessionId);
      if (!session) return { ok: false, code: 'not_found', message: 'Session not found' };
      if (!Array.isArray(names) || names.length < 1) {
        return { ok: false, code: 'invalid', message: 'Invalid preview file' };
      }
      for (const entry of names) {
        if (typeof entry !== 'string' || entry.length === 0) {
          return { ok: false, code: 'invalid', message: 'Invalid preview file' };
        }
      }
      const requested = names as string[];
      const existing =
        session.preview && session.previewSource
          ? currentPreview(session, session.preview.id)
          : null;
      if (!existing || !session.preview) {
        return { ok: false, code: 'invalid', message: `Preview file not found: ${requested[0]}` };
      }
      const descriptor = session.preview;
      const source: SessionPreviewSource = existing;
      const present = new Set(descriptor.files.map((file) => file.fileName));
      for (const name of requested) {
        if (!present.has(name)) {
          return { ok: false, code: 'invalid', message: `Preview file not found: ${name}` };
        }
      }
      const removeSet = new Set(requested);
      const remainingFiles = descriptor.files.filter((file) => !removeSet.has(file.fileName));
      if (remainingFiles.length === 0) {
        delete session.preview; delete session.previewSource;
        session.updatedAt = new Date().toISOString();
        await this.deps.store.saveSession(session);
        await this.deps.publishSessionUpdate(session);
        return { ok: true, session };
      }
      const remainingIds = new Set(remainingFiles.map((file) => file.id));
      const nextId = randomUUID();
      session.preview = { id: nextId, files: remainingFiles };
      session.previewSource = { version: 2, id: nextId, root: source.root, files: source.files.filter((file) => remainingIds.has(file.id)) };
      session.updatedAt = new Date().toISOString();
      await this.deps.store.saveSession(session);
      await this.deps.publishSessionUpdate(session);
      return { ok: true, session };
    });
  }

  async clearPreview(sessionId: string): Promise<SessionControllerResult<{ session: Session }>> {
    return this.withSessionMutation(sessionId, async () => {
      const session = await this.deps.store.loadSession(sessionId);
      if (!session) return { ok: false, code: 'not_found', message: 'Session not found' };
      delete session.preview; delete session.previewSource;
      session.updatedAt = new Date().toISOString();
      await this.deps.store.saveSession(session); await this.deps.publishSessionUpdate(session);
      return { ok: true, session };
    });
  }

  private async previewSnapshot(sessionId: string, previewId: string): Promise<{ session: Session; source: SessionPreviewSource | null } | null> {
    return this.withSessionMutation(sessionId, async () => {
      const session = await this.deps.store.loadSession(sessionId);
      if (!session) return null;
      const source = currentPreview(session, previewId);
      return { session, source };
    });
  }

  /** Whether status requests may be held open. Closed while the bridge prepares an update, so held requests end within one check. */
  private previewWaitGate: () => boolean = () => true;
  private previewWaiters = 0;
  protected previewWaitCheckMs = PREVIEW_WAIT_CHECK_MS;
  setPreviewWaitGate(open: () => boolean): void { this.previewWaitGate = open; }

  /**
   * The status of one preview file. With `knownRevision` and `waitMs`, an unchanged file holds the answer until the file changes on
   * disk or the wait ends, so an open preview costs one request per wait instead of one per second.
   */
  async getPreviewStatus(sessionId: string, previewId: string, fileId: string, knownRevision?: string, waitMs = 0): Promise<SessionControllerResult<{ preview: SessionPreviewStatus }>> {
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > PREVIEW_MAX_WAIT_MS) return { ok: false, code: 'invalid', message: 'Invalid preview request' };
    const deadline = Date.now() + waitMs;
    let holding = false;
    try {
      for (;;) {
        const read = await this.readPreviewStatus(sessionId, previewId, fileId, knownRevision);
        const result = read.result;
        if (!result.ok || result.preview.state !== 'unchanged' || read.signature === null || Date.now() >= deadline || !this.previewWaitGate()) return result;
        if (!holding) {
          if (this.previewWaiters >= PREVIEW_MAX_WAITERS) return result;
          this.previewWaiters++; holding = true;
        }
        if (!await this.previewFileChanged(read.paths, read.signature, deadline)) return result;
      }
    } finally { if (holding) this.previewWaiters--; }
  }

  /** What `lstat` says about a file, as one comparable string: a different string means the file was replaced or rewritten. */
  private async previewFileSignature(paths: string[]): Promise<string> {
    const parts = await Promise.all(paths.map(async path => {
      try { const info = await lstat(path, { bigint: true }); return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`; }
      catch { return 'missing'; }
    }));
    return parts.join(';');
  }

  /** Resolves true once the file no longer matches `signature`, false when the deadline passes or waiting is closed first. */
  private async previewFileChanged(paths: string[], signature: string, deadline: number): Promise<boolean> {
    for (;;) {
      await new Promise<void>(resolve => { setTimeout(resolve, Math.max(1, Math.min(this.previewWaitCheckMs, deadline - Date.now()))).unref(); });
      if (await this.previewFileSignature(paths) !== signature) return true;
      if (Date.now() >= deadline || !this.previewWaitGate()) return false;
    }
  }

  /** One read of the status. `signature` is the file's state taken before the read, so a change during or after it is never missed. */
  private async readPreviewStatus(sessionId: string, previewId: string, fileId: string, knownRevision?: string): Promise<{ result: SessionControllerResult<{ preview: SessionPreviewStatus }>; signature: string | null; paths: string[] }> {
    const outcome = (result: SessionControllerResult<{ preview: SessionPreviewStatus }>, signature: string | null = null, paths: string[] = []) => ({ result, signature, paths });
    if (!validPreviewId(previewId) || !validFileId(fileId) || (knownRevision !== undefined && !validRevision(knownRevision))) return outcome({ ok: false, code: 'invalid', message: 'Invalid preview request' });
    const selected = await this.previewSnapshot(sessionId, previewId);
    if (!selected) return outcome({ ok: false, code: 'not_found', message: 'Session not found' });
    const entry = selected.source?.files.find((file) => file.id === fileId);
    if (!selected.source || !entry) return outcome({ ok: true, preview: { state: 'unregistered' } });
    try {
      const paths = [entry.filePath, ...previewAssetPaths(selected.source, entry)];
      const signature = await this.previewFileSignature(paths);
      const data = await this.previewReader.readStatus(selected.session, selected.source, fileId);
      const current = await this.previewSnapshot(sessionId, previewId);
      if (!current?.source || current.session.workingDir !== selected.session.workingDir || JSON.stringify(current.source) !== JSON.stringify(selected.source) || !current.source.files.some((file) => file.id === fileId)) return outcome({ ok: true, preview: { state: 'unregistered' } });
      return outcome({ ok: true, preview: previewStatus(previewId, fileId, data, knownRevision) }, signature, paths);
    } catch (error) {
      const current = await this.previewSnapshot(sessionId, previewId);
      if (!current?.source || current.session.workingDir !== selected.session.workingDir || JSON.stringify(current.source) !== JSON.stringify(selected.source) || !current.source.files.some((file) => file.id === fileId)) return outcome({ ok: true, preview: { state: 'unregistered' } });
      return outcome({ ok: true, preview: { state: 'unavailable', previewId, fileId, reason: error instanceof PreviewError ? error.reason : 'unavailable' } });
    }
  }

  async getPreviewChunk(sessionId: string, previewId: string, fileId: string, revision: string, offset: number, encoding?: 'gzip'): Promise<SessionControllerResult<{ preview: SessionPreviewChunk }>> {
    if (!validPreviewId(previewId) || !validFileId(fileId) || !validRevision(revision) || !Number.isSafeInteger(offset) || offset < 0 || offset % PREVIEW_CHUNK_BYTES !== 0) return { ok: false, code: 'invalid', message: 'Invalid preview request' };
    const selected = await this.previewSnapshot(sessionId, previewId);
    if (!selected) return { ok: false, code: 'not_found', message: 'Session not found' };
    if (!selected.source || !selected.source.files.some((file) => file.id === fileId)) return { ok: true, preview: { state: 'stale_revision' } };
    try {
      const data = await this.previewReader.read(selected.session, selected.source, fileId);
      const current = await this.previewSnapshot(sessionId, previewId);
      if (!current?.source || current.session.workingDir !== selected.session.workingDir || JSON.stringify(current.source) !== JSON.stringify(selected.source) || !current.source.files.some((file) => file.id === fileId)) return { ok: true, preview: { state: 'stale_revision' } };
      const bytes = encoding === 'gzip' ? data.compressed : data.bytes;
      if (data.revision === revision && (!bytes || (bytes.length === 0 ? offset !== 0 : offset >= bytes.length))) return { ok: false, code: 'invalid', message: 'Invalid preview request' };
      return { ok: true, preview: previewChunk(previewId, fileId, data, revision, offset, encoding) };
    } catch (error) {
      const current = await this.previewSnapshot(sessionId, previewId);
      if (!current?.source || current.session.workingDir !== selected.session.workingDir || JSON.stringify(current.source) !== JSON.stringify(selected.source) || !current.source.files.some((file) => file.id === fileId)) return { ok: true, preview: { state: 'stale_revision' } };
      return { ok: true, preview: { state: 'unavailable', previewId, fileId, reason: error instanceof PreviewError ? error.reason : 'unavailable' } };
    }
  }

  /** Flush pending output, wipe the persisted log, drop the live buffer. */
  async clearTerminal(sessionId: string): Promise<{ cleared: true }> {
    this.require(this.deps.flushTerminalBuffer, 'flushTerminalBuffer')(sessionId);
    await this.deps.store.clearTerminalLog(sessionId);
    this.require(this.deps.terminals, 'terminals').clear(sessionId);
    return { cleared: true };
  }
}
