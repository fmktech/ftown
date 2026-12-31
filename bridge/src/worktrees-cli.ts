/**
 * `ftown worktrees` — bridge-owned worktree listing and pruning.
 * Thin client over the local worktree API (see coordination/contract-b.ts).
 */
import { resolve } from 'node:path';
import { Command, CommanderError } from 'commander';
import { api as request, loadPointer } from './cli-client.js';
import {
  WORKTREE_ROUTES,
  type SessionWorktree,
  type WorktreeStatus,
} from './coordination/contract-b.js';

/** One local-API call; injectable so tests need no bridge. */
export type WorktreesApiFn = (method: string, path: string, body?: unknown) => Promise<unknown>;

export interface WorktreesCliDeps {
  api: WorktreesApiFn;
  now: () => number;
  env: NodeJS.ProcessEnv;
  log: (text: string) => void;
  errorLog: (text: string) => void;
}

/** Usage problem: message printed, exit code 2. */
export class UsageError extends Error {
  constructor(message: string, readonly usage?: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface WorktreeListEntry {
  sessionId: string;
  sessionName: string;
  archived: boolean;
  worktree: SessionWorktree;
  /** null when the git probe failed for this row; `error` then holds the message */
  status: WorktreeStatus | null;
  error?: string;
}

export interface WorktreeListResponse {
  worktrees: WorktreeListEntry[];
}

export interface WorktreePruneResult {
  removed: string[];
  retained: Array<{ path: string; reason: string }>;
}

const WORKTREES_USAGE = 'Usage: ftown worktrees <list|prune|remove <path>> [--json]';

async function defaultApi(method: string, path: string, body?: unknown): Promise<unknown> {
  return request(loadPointer(), method, path, body);
}

function resolveDeps(partial?: Partial<WorktreesCliDeps>): WorktreesCliDeps {
  return {
    api: partial?.api ?? defaultApi,
    now: partial?.now ?? (() => Date.now()),
    env: partial?.env ?? process.env,
    log: partial?.log ?? ((text: string) => console.log(text)),
    errorLog: partial?.errorLog ?? ((text: string) => console.error(text)),
  };
}

/** Plain `ftown worktrees list` row (single spaces, optional tokens omitted): `<sessionName> <branch> <dirty|clean> ahead:<n> unpushed:<n|-> [merged] [in-no-branch:<n>] [ignored:<n>] [hidden:<n>] [(archived)] <path>`; a failed probe (`status: null`) prints `<sessionName> <branch> error: <message> <path>`. */
export function formatWorktreeRow(entry: WorktreeListEntry): string {
  if (entry.status === null) {
    return `${entry.sessionName} ${entry.worktree.branch} error: ${entry.error ?? 'unknown error'} ${entry.worktree.path}`;
  }
  const branch = entry.status.branch || entry.worktree.branch;
  const path = entry.worktree.path || entry.status.path;
  const parts: string[] = [
    entry.sessionName,
    branch,
    entry.status.dirty ? 'dirty' : 'clean',
    `ahead:${entry.status.ahead}`,
    `unpushed:${entry.status.unpushed === null ? '-' : entry.status.unpushed}`,
  ];
  if (entry.status.mergedIntoBase) parts.push('merged');
  if (entry.status.notInBranch > 0) parts.push(`in-no-branch:${entry.status.notInBranch}`);
  // An ftown that was not started again yet does not know these two.
  if (entry.status.ignored?.count) parts.push(`ignored:${entry.status.ignored.count}`);
  if (entry.status.hidden?.count) parts.push(`hidden:${entry.status.hidden.count}`);
  if (entry.archived) parts.push('(archived)');
  parts.push(path);
  return parts.join(' ');
}

/** For a shell: only names that need it are quoted. */
export function removeCommand(path: string): string {
  return `ftown worktrees remove ${/^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`} --force`;
}
export const canStillBeRemoved = (reason: string | undefined): boolean => reason !== 'worktree missing' && reason !== 'kept by request';

/** Plain `ftown worktrees prune` lines: one `removed <path>` per removal, one `retained <path>: <reason>` per retention, then the way to remove one all the same. */
export function formatPruneLines(result: WorktreePruneResult): string[] {
  const lines: string[] = [];
  for (const path of result.removed) lines.push(`removed ${path}`);
  for (const entry of result.retained) lines.push(`retained ${entry.path}: ${entry.reason}`);
  if (result.retained.some(entry => canStillBeRemoved(entry.reason))) lines.push('To see what one holds: ftown worktrees remove <path>. To remove it all the same, add --force.');
  return lines;
}

function asListResponse(data: unknown): WorktreeListResponse {
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const worktrees = (data as { worktrees?: unknown }).worktrees;
    if (Array.isArray(worktrees)) return { worktrees: worktrees as WorktreeListEntry[] };
  }
  return { worktrees: [] };
}

function asPruneResult(data: unknown): WorktreePruneResult {
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const record = data as { removed?: unknown; retained?: unknown };
    const removed = Array.isArray(record.removed)
      ? record.removed.filter((value): value is string => typeof value === 'string')
      : [];
    const retained: Array<{ path: string; reason: string }> = [];
    if (Array.isArray(record.retained)) {
      for (const entry of record.retained) {
        if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
          const path = (entry as { path?: unknown }).path;
          const reason = (entry as { reason?: unknown }).reason;
          if (typeof path === 'string' && typeof reason === 'string') retained.push({ path, reason });
        }
      }
    }
    return { removed, retained };
  }
  return { removed: [], retained: [] };
}

interface WorktreesOptions {
  json?: boolean;
  plain?: boolean;
}

async function runList(deps: WorktreesCliDeps, opts: WorktreesOptions): Promise<void> {
  const data = await deps.api('GET', WORKTREE_ROUTES.list);
  if (opts.json === true) {
    deps.log(JSON.stringify(data, null, 2));
    return;
  }
  const { worktrees } = asListResponse(data);
  if (worktrees.length === 0) {
    deps.log('no worktrees');
    return;
  }
  for (const entry of worktrees) deps.log(formatWorktreeRow(entry));
}

async function runPrune(deps: WorktreesCliDeps, opts: WorktreesOptions): Promise<void> {
  const data = await deps.api('POST', WORKTREE_ROUTES.prune);
  if (opts.json === true) {
    deps.log(JSON.stringify(data, null, 2));
    return;
  }
  const lines = formatPruneLines(asPruneResult(data));
  if (lines.length === 0) {
    deps.log('nothing to prune');
    return;
  }
  for (const line of lines) deps.log(line);
}

async function runRemove(deps: WorktreesCliDeps, path: string, opts: WorktreesOptions & { force?: boolean }): Promise<void> {
  // `~` and names below this folder; on another computer only a whole path means the same.
  const data = await deps.api('POST', WORKTREE_ROUTES.remove, { path: resolve(path), ...(opts.force && { force: true }) });
  if (opts.json === true) {
    deps.log(JSON.stringify(data, null, 2));
    return;
  }
  const { path: folder, removed, goes } = data as { path: string; removed: boolean; goes: string[] };
  if (removed) deps.log(`removed ${folder}${goes.length ? ` with ${goes.join('; ')}` : ''}`);
  else {
    deps.log(`${folder} is still there. ${goes.length ? `With it would go: ${goes.join('; ')}` : 'Nothing would be lost with it, except the folder'}.`);
    deps.log(`To remove it: ${removeCommand(folder)}`);
  }
}

function worktreesProgram(deps: WorktreesCliDeps): Command {
  const program = new Command()
    .name('ftown worktrees')
    .description('List, prune and remove worktrees that ftown made');
  program.exitOverride();
  program.configureOutput({
    writeOut: (text) => deps.log(text.trimEnd()),
    writeErr: (text) => deps.errorLog(text.trimEnd()),
  });
  program
    .command('list')
    .description('List live and archived bridge-owned worktrees')
    .option('--json', 'Machine-readable JSON output')
    .option('--plain', 'Human-readable output (default)')
    .action(async (opts: WorktreesOptions) => {
      await runList(deps, opts);
    });
  program
    .command('prune')
    .description('Remove retirable archived worktrees')
    .option('--json', 'Machine-readable JSON output')
    .option('--plain', 'Human-readable output (default)')
    .action(async (opts: WorktreesOptions) => {
      await runPrune(deps, opts);
    });
  program
    .command('remove <path>')
    .description('Say what would be lost with one worktree of a removed agent; with --force remove it')
    .option('--force', 'Remove it, with everything in it')
    .option('--json', 'Machine-readable JSON output')
    .option('--plain', 'Human-readable output (default)')
    .action(async (path: string, opts: WorktreesOptions & { force?: boolean }) => {
      await runRemove(deps, path, opts);
    });
  return program;
}

export async function runWorktrees(argv: string[], deps?: Partial<WorktreesCliDeps>): Promise<number> {
  const resolved = resolveDeps(deps);
  if (argv.length === 0) {
    resolved.errorLog('ftown worktrees: a subcommand is required');
    resolved.errorLog(WORKTREES_USAGE);
    return 2;
  }
  try {
    await worktreesProgram(resolved).parseAsync(argv, { from: 'user' });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode === 0 ? 0 : 2;
    if (error instanceof UsageError) {
      resolved.errorLog(`ftown worktrees: ${error.message}`);
      if (error.usage) resolved.errorLog(error.usage);
      return 2;
    }
    resolved.errorLog(`ftown worktrees: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
