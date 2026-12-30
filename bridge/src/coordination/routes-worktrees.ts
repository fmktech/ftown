import { realpath } from 'node:fs/promises';
import {
  RouteError,
  WORKTREE_ROUTES,
  WorktreeError,
  type RouteContext,
  type RouteModule,
  type SessionWorktree,
  type WorktreeApi,
  type WorktreeStatus,
} from './contract-b.js';
import type { Session } from '../types.js';
import { isInside, programsIn } from '../folder-users.js';

export interface WorktreeRoutesDeps {
  listLive(): Promise<Session[]>;
  listArchived(): Promise<Session[]>;
  worktrees: WorktreeApi;
  markRetained(sessionId: string, reason: string): Promise<void>;
  /** The programs of this person that work in the folder or below it; throws when that cannot be told. */
  programsIn?(folder: string): Promise<number[]>;
}

export interface WorktreeRouteEntry {
  sessionId: string;
  sessionName: string;
  archived: boolean;
  worktree: SessionWorktree;
  status: WorktreeStatus | null;
  error?: string;
}

export interface WorktreePruneResponse {
  removed: string[];
  retained: Array<{ path: string; reason: string }>;
}

export interface WorktreeRemoveResponse {
  path: string;
  removed: boolean;
  /** What went with it or, without force, would go. */
  goes: string[];
}

/** Exactly one worktree that ftown made and whose agent is gone. Force is about its files, never about somebody who works there. */
async function removeOne(deps: WorktreeRoutesDeps, body: Record<string, unknown>): Promise<WorktreeRemoveResponse> {
  const { path, force } = body;
  if (typeof path !== 'string' || !path || Object.keys(body).some(key => key !== 'path' && key !== 'force') || (force !== undefined && typeof force !== 'boolean')) {
    throw new RouteError(400, 'Expected { path, force? }');
  }
  const real = await realpath(path).catch(() => path);
  const inUse = async (): Promise<void> => {
    for (const session of await deps.listLive()) for (const folder of [session.worktree?.path, session.workingDir]) {
      // By its real name too: the way there can lead over a link.
      if (folder && (isInside(folder, path) || isInside(await realpath(folder).catch(() => folder), real))) throw new RouteError(409, `The agent "${session.name}" uses it. Remove the agent first.`);
    }
  };
  await inUse();
  const wt = (await deps.listArchived()).filter(hasBridgeWorktree).map(session => session.worktree).filter(worktree => worktree.path === path).pop();
  if (!wt) throw new RouteError(404, 'No worktree of a removed agent has this path. "ftown worktrees list" names them.');
  if (isInside(wt.repoRoot, wt.path)) throw new RouteError(409, 'That is the project itself, not a worktree');
  let deleteBranch = false;
  try {
    const status = await deps.worktrees.status(wt);
    if (!status.exists) throw new RouteError(404, 'The folder is gone already');
    deleteBranch = status.mergedIntoBase;
  } catch (error) {
    // A base that is gone, for example. The names of the files come from a look of their own.
    if (error instanceof RouteError) throw error;
  }
  const goes = await deps.worktrees.whatGoes(wt);
  if (!force) return { path, removed: false, goes };
  let programs: number[];
  try { programs = await (deps.programsIn ?? programsIn)(real); }
  catch (error) { throw new RouteError(409, `ftown cannot tell whether a program works there, so it stays: ${error instanceof Error ? error.message : String(error)}`); }
  if (programs.length) throw new RouteError(409, `A program works there (process ${programs.slice(0, 3).join(', ')}). End it first.`);
  // Asked again: the looks above take time.
  await inUse();
  await deps.worktrees.remove(wt, { force: true, deleteBranch });
  return { path, removed: true, goes };
}

async function safeMarkRetained(
  deps: WorktreeRoutesDeps,
  sessionId: string,
  reason: string,
): Promise<void> {
  try {
    await deps.markRetained(sessionId, reason);
  } catch (error) {
    console.warn(
      '[WorktreeRoutes] Failed to mark worktree retained:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

function hasBridgeWorktree(
  session: Session,
): session is Session & { worktree: SessionWorktree } {
  return Boolean(session.worktree && session.worktree.createdByBridge);
}

/**
 * Deduplicate archived tombstones (newest wins per session id) and exclude
 * sessions or worktree paths that are currently live.
 */
function selectArchivedWithWorktree(
  archived: Session[],
  liveIds: Set<string>,
  livePaths: Set<string>,
): Array<Session & { worktree: SessionWorktree }> {
  const lastIndexById = new Map<string, number>();
  for (let i = 0; i < archived.length; i++) {
    lastIndexById.set(archived[i].id, i);
  }
  const selected: Array<Session & { worktree: SessionWorktree }> = [];
  for (let i = 0; i < archived.length; i++) {
    const session = archived[i];
    if (lastIndexById.get(session.id) !== i) continue;
    if (liveIds.has(session.id)) continue;
    if (!hasBridgeWorktree(session)) continue;
    if (livePaths.has(session.worktree.path)) continue;
    selected.push(session);
  }
  return selected;
}

function requireNoQuery(ctx: RouteContext): void {
  for (const key of ctx.query.keys()) {
    throw new RouteError(400, `Unknown query parameter: ${key}`);
  }
}

/**
 * Factory for WORKTREE_ROUTES:
 *   GET  /api/worktrees       → { worktrees: WorktreeRouteEntry[] }
 *   POST /api/worktrees/prune → { removed: string[]; retained: Array<{ path: string; reason: string }> }
 *   POST /api/worktrees/remove → WorktreeRemoveResponse
 */
export function createWorktreeRoutes(deps: WorktreeRoutesDeps): RouteModule {
  return async function routeWorktrees(ctx: RouteContext): Promise<boolean> {
    if (ctx.path === WORKTREE_ROUTES.list) {
      if (ctx.method !== 'GET') {
        throw new RouteError(405, 'Method not allowed');
      }
      requireNoQuery(ctx);

      const [live, archived] = await Promise.all([
        deps.listLive(),
        deps.listArchived(),
      ]);

      const liveWithWorktree = live.filter(hasBridgeWorktree);
      const liveIds = new Set(live.map((s) => s.id));
      const livePaths = new Set(liveWithWorktree.map((s) => s.worktree.path));
      const archivedWithWorktree = selectArchivedWithWorktree(
        archived,
        liveIds,
        livePaths,
      );

      const candidates: Array<{
        session: Session & { worktree: SessionWorktree };
        archived: boolean;
      }> = [
        ...liveWithWorktree.map((session) => ({ session, archived: false })),
        ...archivedWithWorktree.map((session) => ({ session, archived: true })),
      ];

      const worktrees: WorktreeRouteEntry[] = [];
      for (const { session, archived: isArchived } of candidates) {
        try {
          const status = await deps.worktrees.status(session.worktree);
          worktrees.push({
            sessionId: session.id,
            sessionName: session.name,
            archived: isArchived,
            worktree: session.worktree,
            status,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          worktrees.push({
            sessionId: session.id,
            sessionName: session.name,
            archived: isArchived,
            worktree: session.worktree,
            status: null,
            error: message,
          });
        }
      }

      ctx.json(200, { worktrees });
      return true;
    }

    if (ctx.path === WORKTREE_ROUTES.prune) {
      if (ctx.method !== 'POST') {
        throw new RouteError(405, 'Method not allowed');
      }
      requireNoQuery(ctx);

      const [live, archived] = await Promise.all([
        deps.listLive(),
        deps.listArchived(),
      ]);

      const liveWithWorktree = live.filter(hasBridgeWorktree);
      const liveIds = new Set(live.map((s) => s.id));
      const livePaths = new Set(liveWithWorktree.map((s) => s.worktree.path));
      const archivedWithWorktree = selectArchivedWithWorktree(
        archived,
        liveIds,
        livePaths,
      );

      const removed: string[] = [];
      const retained: Array<{ path: string; reason: string }> = [];

      for (const session of archivedWithWorktree) {
        const wt = session.worktree;
        try {
          const status = await deps.worktrees.status(wt);
          const decision = deps.worktrees.decide(status);
          if (decision.action === 'remove') {
            await deps.worktrees.remove(wt, {
              force: false,
              deleteBranch: decision.deleteBranch,
            });
            removed.push(wt.path);
          } else {
            await safeMarkRetained(deps, session.id, decision.reason);
            retained.push({ path: wt.path, reason: decision.reason });
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          await safeMarkRetained(deps, session.id, reason);
          retained.push({ path: wt.path, reason });
        }
      }

      const result: WorktreePruneResponse = { removed, retained };
      ctx.json(200, result);
      return true;
    }

    if (ctx.path === WORKTREE_ROUTES.remove) {
      if (ctx.method !== 'POST') {
        throw new RouteError(405, 'Method not allowed');
      }
      requireNoQuery(ctx);
      try {
        ctx.json(200, await removeOne(deps, await ctx.parseBody()));
      } catch (error) {
        if (error instanceof WorktreeError) throw new RouteError(409, error.message);
        throw error;
      }
      return true;
    }

    return false;
  };
}
