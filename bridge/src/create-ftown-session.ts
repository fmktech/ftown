import { couldNotStart, startFaultOf } from './program-state.js';
import { blockOfFailedStart } from './session-block.js';
import { resolveSessionParent, type RemoteParentLookup, type SessionHierarchyWrites } from './session-parent.js';
import { findProject, projectDirectory } from './session-project.js';
import { assertSessionCanLaunch } from './retired-automation.js';
import { v4 as uuidv4 } from 'uuid';
import { existsSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from './home.js';
import { basename, isAbsolute, join, resolve } from 'node:path';

import { buildPiCommand, buildSessionCommand } from './agent-commands.js';
import { ensureAntigravityWorkdirTrust } from './antigravity-trust.js';
import { ensureCodexWorkdirTrust } from './codex-installer.js';
import {
  HARNESSES,
  harnessAcceptsPromptAsCliArg,
  InvalidShellTypeError,
  InvalidEffortError,
  validateEffort,
  validateEffortLevel,
  normalizeShellType,
  opencodeLaunchEnv,
  SHELL_ALIASES,
  type HarnessSpec,
} from './harness-registry.js';
import { staggerSpawn } from './spawn-stagger.js';
import { PROVIDER_AUTH_ENV, PROVIDER_RUNTIME_ENV, loadProviderEnv } from './provider-env-store.js';
import { registerSessionWorkspace } from './session-registry.js';
import { GitWorktrees } from './worktrees.js';
import { WorktreeError, type SessionWorktree, type WorktreeApi } from './coordination/contract-b.js';
import type { PlanItem } from './coordination/contract-c.js';
import { detectWsl2, isUnderWslMnt, wslMntWorkdirWarning, type Wsl2Probe } from './wsl2.js';
import { accountEnv, loadAccounts } from './accounts.js';

import type { CentrifugoClient } from './centrifugo-client.js';
import type { ProcessRunner } from './claude-runner.js';
import type { UpdateAdmission } from './update-admission.js';
import type { SessionStore } from './session-store.js';
import type { CreateSessionPayload, Session, ShellType } from './types.js';

export { WorktreeError, InvalidShellTypeError, InvalidEffortError, normalizeShellType, SHELL_ALIASES };

export type CreateSessionWorktreeInput = true | { branch?: string; base?: string };

/**
 * Raised when `--plan-item` cannot be honoured BEFORE a session record is
 * created: unknown or already-started plan item, missing plan tracking, or a
 * missing parent. The local API server maps this to 400.
 */
export class PlanItemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanItemError';
  }
}

export class AccountSelectionError extends Error {
  constructor(readonly code: 'unknown_account' | 'account_harness_mismatch' | 'account_not_allowed', message: string) { super(message); }
}

/** The slice of the plan store the create path needs (see contract-c.ts). */
export interface CreatePlanStoreDep {
  startForChild(parentId: string, itemId: string, childId: string): Promise<void>;
  get(parentId: string): Promise<{ items: Pick<PlanItem, 'id' | 'state'>[] } | null>;
}

export interface CreateFtownSessionDeps {
  hierarchyWrites?: SessionHierarchyWrites;
  loadRemoteParent?: RemoteParentLookup;
  hasRemoteChildren?: (id: string) => Promise<boolean>;
  store: SessionStore;
  updateAdmission?: UpdateAdmission;
  runner: ProcessRunner;
  centrifugo: CentrifugoClient;
  userId: string;
  bridgeId: string;
  hookPort: number;
  hookToken: string;
  notifyScriptPath: string;
  wireTerminalInput: (sessionId: string) => void;
  getTerminalSize?: (sessionId: string) => { cols: number; rows: number } | undefined;
  /** Shows text in the session's terminal and keeps it in its log. */
  writeTerminal?: (sessionId: string, text: string) => void;
  /** The queue of everything that changes this session. */
  withSession: (id: string, task: () => Promise<void>) => Promise<void>;
  worktrees?: Pick<WorktreeApi, 'create' | 'remove'>;
  /** Optional plan store (contract-c): enables `--plan-item` child creation. */
  planStore?: CreatePlanStoreDep;
  remotePlanStore?: (bridgeId: string) => CreatePlanStoreDep;
  releaseRemotePlan?: (child: Session) => void;
  /** Injectable WSL2 probe; defaults to reading the kernel release files. */
  isWsl2?: Wsl2Probe;
  /** Sink for operator-facing warnings; defaults to console.warn. */
  warn?: (message: string) => void;
  /** Workspace project boards (local and remembered peer homes) used to attach a stable project ID. */
  listProjects?: () => Promise<Array<{ id: string; name: string }>>;
}

function defaultWarn(message: string): void {
  console.warn(message);
}

/** Warn (under WSL2 only) when a session workdir lives on the slow 9p /mnt mount. */
function warnIfWslMntWorkdir(deps: CreateFtownSessionDeps, workingDir: string | undefined): void {
  if (!workingDir) return;
  const isWsl2 = deps.isWsl2 ?? detectWsl2;
  if (isWsl2() && isUnderWslMnt(workingDir)) {
    (deps.warn ?? defaultWarn)(wslMntWorkdirWarning(workingDir));
  }
}

export interface CreateFtownSessionInput {
  command?: string;
  prompt?: string;
  name?: string;
  workingDir?: string;
  shellType?: ShellType;
  model?: string;
  /** Reasoning effort (validated: validateEffort). */
  effort?: string;
  account?: string;
  allowedAccounts?: string[];
  claudeSessionId?: string;
  cursorSessionId?: string;
  codexSessionId?: string;
  piSessionId?: string;
  piSessionFile?: string;
  opencodeSessionId?: string;
  museSessionId?: string;
  grokSessionId?: string;
  antigravitySessionId?: string;
  env?: Record<string, string>;
  projectName?: string;
  /** Stable project ID (board ID); resolved against the project directory when known. */
  projectId?: string;
  parentBridgeId?: string;
  parentSessionId?: string;
  initialInput?: string;
  initialInputDelay?: number;
  /** @deprecated Accepted for compatibility; ignored. */
  orchestrator?: boolean;
  suppressBriefing?: boolean;
  createMissingWorkingDir?: boolean;
  worktree?: CreateSessionWorktreeInput;
  /** Parent-plan item id (`p<n>`) this child starts; requires a parent. */
  planItem?: string;
  /** Require a linked PR with green/merged checks before the card can be set to done. */
  requireGreenPr?: boolean;
}

interface ChildBriefingParams {
  childName: string;
  childId: string;
  parentName: string;
  parentId: string;
  requireGreenPr?: boolean;
}

/** One compact paragraph injected into a child agent's first input. */
export function buildChildBriefing(params: ChildBriefingParams): string {
  const base =
    `[ftown] You are child session '${params.childName}' (${params.childId}), ` +
    `spawned by parent '${params.parentName}' (${params.parentId}). ` +
    `Report completion with ` +
    `ftown harness mail send --parent --type result "<result>" (use --type escalation when blocked).`;
  if (!params.requireGreenPr) return base;
  return (
    `${base} ` +
    `This task is not done until its PR is green: push the branch, open the PR, ` +
    `link it with \`ftown sessions pr <url>\`, fix CI failures yourself (flakes are failures), ` +
    `and only then set the card done.`
  );
}

/**
 * Provider API tokens live on the bridge machine under provider-specific keys
 * (ZAI_API_TOKEN, KIMI_API_TOKEN, DEEPSEEK_API_TOKEN, FIREWORKS_API_TOKEN) so
 * secrets never travel through the browser or the spawn command. A flavor's
 * source token may arrive from three places, resolved last-wins:
 * processEnv (the bridge's own environment), storeEnv (~/.ftown/env.json), and
 * inputEnv (the per-create body). The matching token is mapped onto the
 * Anthropic auth var the CLI expects.
 */
export interface ProviderEnvSources {
  inputEnv?: Record<string, string | undefined>;
  storeEnv?: Record<string, string | undefined>;
  processEnv: Record<string, string | undefined>;
}

/**
 * Raised when a MAPPED provider flavor is requested but its source token is
 * absent from every configured source. The message names the provider, the
 * env-var KEY, and the `ftown env set` remedy — NEVER a token value.
 */
export class ProviderAuthMissingError extends Error {
  readonly provider: string;
  readonly source: string;
  readonly fix: string;

  constructor(provider: string, source: string, fix: string) {
    super(
      `Provider '${provider}' requires a machine token, but ${source} is not set ` +
        `in the bridge env, ~/.ftown/env.json, or the create request. Fix: ${fix}`,
    );
    this.name = 'ProviderAuthMissingError';
    this.provider = provider;
    this.source = source;
    this.fix = fix;
  }
}

export class WorkingDirMissingError extends Error {
  readonly code = 'working_dir_missing';
  readonly workingDir: string;

  constructor(workingDir: string) {
    super(`Working directory does not exist: ${workingDir}`);
    this.name = 'WorkingDirMissingError';
    this.workingDir = workingDir;
  }
}

export function projectWorkspace(project: string): string {
  const configured = process.env.FTOWN_PROJECT_DIR?.trim() || '~/projects';
  const root = configured === '~' ? homedir() : configured.startsWith('~/') ? join(homedir(), configured.slice(2)) : configured;
  if (!isAbsolute(root)) throw new Error('FTOWN_PROJECT_DIR must be absolute or start with ~/');
  const slug = project.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'project';
  // Reserve the dot separator for disambiguation. Distinct labels may produce the same slug.
  const safe = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(slug) ? 'project-' + slug : slug;
  const name = safe === project ? safe : safe + '.' + createHash('sha256').update(project).digest('hex').slice(0, 12);
  mkdirSync(root, { recursive: true });
  const dir = join(root, name);
  try { mkdirSync(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  if (!lstatSync(dir).isDirectory()) throw new Error('Project workspace must be a directory inside FTOWN_PROJECT_DIR');
  return dir;
}

export function prepareWorkingDir(
  workingDir: string | undefined,
  createMissingWorkingDir: boolean | undefined,
): string | undefined {
  const trimmed = workingDir?.trim();
  if (!trimmed) return undefined;

  const resolved = resolve(trimmed);
  if (!existsSync(resolved)) {
    if (!createMissingWorkingDir) {
      throw new WorkingDirMissingError(resolved);
    }
    mkdirSync(resolved, { recursive: true });
  }

  if (!statSync(resolved).isDirectory()) {
    throw new Error(`Working directory is not a directory: ${resolved}`);
  }

  return resolved;
}

export function nextAvailableGeneratedName(baseName: string, existingNames: Iterable<string>): string {
  const existing = new Set(existingNames);
  if (!existing.has(baseName)) return baseName;

  for (let i = 1; ; i += 1) {
    const candidate = `${baseName}_${i}`;
    if (!existing.has(candidate)) return candidate;
  }
}

/**
 * Last-wins merge of the three sources for SOURCE-token lookup: inputEnv beats
 * storeEnv beats processEnv (object-spread order — later spreads override).
 */
function mergeProviderSources(sources: ProviderEnvSources): Record<string, string | undefined> {
  return { ...sources.processEnv, ...(sources.storeEnv ?? {}), ...(sources.inputEnv ?? {}) };
}

/**
 * TOTAL resolver: returns {} for an unmapped flavor (plain
 * claude/cursor/codex/shell/opencode or undefined) OR when the source token is
 * absent in every source. Otherwise maps the source token onto the flavor's
 * Anthropic auth target.
 */
export function resolveProviderAuthEnv(
  shellType: ShellType | undefined,
  sources: ProviderEnvSources,
): Record<string, string> {
  const mapping = PROVIDER_AUTH_ENV[shellType ?? ''];
  if (!mapping) return {};
  const token = mergeProviderSources(sources)[mapping.source];
  if (!token) return {};
  return { [mapping.target]: token };
}

export function resolveProviderRuntimeEnv(shellType: ShellType | undefined): Record<string, string> {
  return { ...(PROVIDER_RUNTIME_ENV[shellType ?? ''] ?? {}) };
}

/**
 * Non-throwing guard twin: returns the ProviderAuthMissingError a mapped flavor
 * would raise when its source token is absent everywhere, or undefined when the
 * flavor is unmapped or a token is present. Used by resurrection to re-block a
 * dead session whose token has since disappeared.
 */
export function findMissingProviderAuth(
  shellType: ShellType | undefined,
  sources: ProviderEnvSources,
): ProviderAuthMissingError | undefined {
  const mapping = PROVIDER_AUTH_ENV[shellType ?? ''];
  if (!mapping) return undefined;
  const token = mergeProviderSources(sources)[mapping.source];
  if (token) return undefined;
  const provider = shellType ?? '';
  return new ProviderAuthMissingError(provider, mapping.source, `ftown env set ${provider} <token>`);
}

/** Throwing guard: surfaces the missing-token error for a mapped flavor. */
export function assertProviderAuthAvailable(
  shellType: ShellType | undefined,
  sources: ProviderEnvSources,
): void {
  const missing = findMissingProviderAuth(shellType, sources);
  if (missing) throw missing;
}

/**
 * Per-harness spawn stagger, applied immediately before every runner.run
 * (create AND relaunch). Harnesses with spawnStaggerMs set (currently cursor,
 * whose startup token refresh races a macOS Keychain write under concurrent
 * spawns) get their spawns serialized at that gap. NOTE: this delays the
 * create/relaunch response by up to queueDepth × spawnStaggerMs — intended.
 */
async function staggerHarnessSpawn(shellType: ShellType | undefined): Promise<void> {
  if (!shellType) return;
  // Widen: the `as const` registry narrows away optional fields it doesn't set.
  const spec: HarnessSpec | undefined = HARNESSES[shellType];
  const staggerMs = spec?.spawnStaggerMs;
  if (staggerMs) {
    await staggerSpawn(`spawn:${shellType}`, staggerMs);
  }
}

/** The stored-session fields relaunch derivation needs — satisfied by both live records and tombstones. */
export type RelaunchCommandSource = Pick<
  Session,
  | 'command'
  | 'shellType'
  | 'workingDir'
  | 'model'
  | 'effort'
  | 'claudeSessionId'
  | 'cursorSessionId'
  | 'codexSessionId'
  | 'piSessionId'
  | 'opencodeSessionId'
  | 'museSessionId'
  | 'grokSessionId'
  | 'antigravitySessionId'
>;

/**
 * Single home of the custom-vs-default relaunch-command heuristic (previously
 * duplicated by resurrection and the revive route). Sessions created with a
 * custom command must rerun it verbatim: injecting --resume into arbitrary
 * commands could break wrappers, and rebuilding would drop their flags.
 * Builder-generated commands are rebuilt instead, so the recorded agent
 * session id is injected as a resume argument. A stored command that matches
 * either the plain builder output or the resume-bearing builder output counts
 * as builder-generated.
 *
 * Known limitation (preserved, not fixed): claude sessions created before the
 * builder started emitting --model store a command WITHOUT --model. When such
 * a session carries a model, its stored command no longer matches the builder
 * output, so it is misclassified as custom and relaunched verbatim — without
 * --model and without --resume.
 */
export function deriveRelaunchCommand(session: RelaunchCommandSource): {
  command: string;
  isCustom: boolean;
} {
  let shellType = session.shellType;
  try {
    shellType = normalizeShellType(shellType);
  } catch {
    // Keep un-normalized if invalid
  }
  const builderBase = {
    shellType,
    workingDir: session.workingDir,
    model: session.model,
    effort: session.effort,
  };
  const builderDefault = buildSessionCommand(builderBase);
  const resumeFields = {
    claudeSessionId: session.claudeSessionId,
    cursorSessionId: session.cursorSessionId,
    codexSessionId: session.codexSessionId,
    piSessionId: session.piSessionId,
    opencodeSessionId: session.opencodeSessionId,
    museSessionId: session.museSessionId,
    grokSessionId: session.grokSessionId,
    antigravitySessionId: session.antigravitySessionId,
    // Workdir-based resume (Pi/kimi-code `-c`): no id to carry, so signal
    // resume explicitly. Id-based harnesses ignore this and key off their id
    // fields.
    resume: true,
  };
  const builderResume = buildSessionCommand({ ...builderBase, ...resumeFields });
  // Commands an older bridge built, before reviewed approvals were the default, are still builder-generated: they are rebuilt
  // with the current flags (and resumed), not replayed verbatim.
  const legacyApprovalBuilds = [
    buildSessionCommand({ ...builderBase, legacyApprovals: true }),
    buildSessionCommand({ ...builderBase, ...resumeFields, legacyApprovals: true }),
  ];
  const isLegacyPiBuilder = shellType === 'pi' && [
    buildPiCommand({ model: session.model, includeFtownExtension: false }),
    buildPiCommand({ model: session.model, resume: true, includeFtownExtension: false }),
  ].includes(session.command);
  const isCustom =
    Boolean(session.command) &&
    session.command !== builderDefault &&
    session.command !== builderResume &&
    !legacyApprovalBuilds.includes(session.command) &&
    !isLegacyPiBuilder;
  return { command: isCustom ? session.command : builderResume, isCustom };
}

/** Whether a stored session recorded the agent-session id its harness needs to resume. */
export function canResumeStoredSession(
  session: Pick<
    Session,
    | 'shellType'
    | 'claudeSessionId'
    | 'piSessionId'
    | 'cursorSessionId'
    | 'codexSessionId'
    | 'opencodeSessionId'
    | 'museSessionId'
    | 'grokSessionId'
    | 'antigravitySessionId'
  >,
): boolean {
  let shellType = session.shellType ?? 'claude';
  try {
    shellType = normalizeShellType(shellType) ?? 'claude';
  } catch {
    // Keep un-normalized if invalid
  }
  if (shellType === 'omp') return Boolean(session.piSessionId?.trim());
  if (shellType === 'cursor') return Boolean(session.cursorSessionId?.trim());
  if (shellType === 'codex') return Boolean(session.codexSessionId?.trim());
  // opencode resumes by captured session id (`--session`), recorded from the
  // plugin's hook events.
  if (shellType === 'opencode') return Boolean(session.opencodeSessionId?.trim());
  // muse resumes by captured session id (`resume '<ID>'`), recorded from the
  // plugin's hook events.
  if (shellType === 'muse') return Boolean(session.museSessionId?.trim());
  // grok resumes by captured session id (`-r '<ID>'`) and antigravity by
  // captured conversation id (`--conversation '<ID>'`), both recorded from
  // their hook events. A stray claudeSessionId never makes either resumable.
  if (shellType === 'grok') return Boolean(session.grokSessionId?.trim());
  if (shellType === 'antigravity') return Boolean(session.antigravitySessionId?.trim());
  // Pi/kimi-code resume by working directory (`-c`) — neither needs a captured
  // session id, so both are always resumable on restart.
  if (shellType === 'pi' || shellType === 'kimi-code') return true;
  return shellType !== 'shell' && Boolean(session.claudeSessionId?.trim());
}

/**
 * 'retry'  — manual retry of a dead session: rerun its stored command verbatim.
 * 'resume' — resurrection after a bridge restart: derive the command via
 *            deriveRelaunchCommand, refresh the runtime, and clear errorReason.
 */
export type RelaunchMode = 'retry' | 'resume';

/** The session was stored as running already. It must not stay so without a program, or neither Rerun nor Stop would do anything. */
async function noteFailedStart(deps: CreateFtownSessionDeps, session: Session, error: unknown): Promise<void> {
  if (deps.runner.mayHaveProgram?.(session.id)) return;
  const words = couldNotStart(error instanceof Error ? error.message : String(error));
  const at = new Date().toISOString();
  try {
    Object.assign(session, { status: 'error', errorReason: words, lastError: words, block: blockOfFailedStart(startFaultOf(error), at), updatedAt: at });
    await deps.store.saveSession(session);
    await deps.centrifugo.publishSessionUpdate(deps.userId, session);
    // Pages show no reason of an error, but they show the terminal.
    deps.writeTerminal?.(session.id, `\r\n${words}\r\n`);
  } catch (fault) {
    console.error(`[Bridge] Failed to note the failed start of ${session.id}:`, fault instanceof Error ? fault.message : fault);
  }
}

/**
 * Relaunch an EXISTING session record — the one launch path shared by the
 * retry_session RPC and bridge-restart resurrection. Unlike createFtownSession
 * it mints no id, generates no name, injects no briefing, and creates no
 * record: it flips the existing record back to running, respawns the process,
 * and rewires the terminal. Mutates `session` in place and returns the
 * launched command.
 *
 * The publish is deliberately unguarded (matching the pre-refactor call
 * sites): retry surfaces publish failures as a command error response, and
 * resurrection's caller marks the session dead.
 */
async function relaunchFtownSessionImpl(
  deps: CreateFtownSessionDeps,
  session: Session,
  mode: RelaunchMode,
): Promise<string> {
  assertSessionCanLaunch(session);
  if (session.shellType !== undefined) {
    try {
      session.shellType = normalizeShellType(session.shellType);
    } catch {
      // Keep un-normalized if invalid
    }
  }
  const command = mode === 'retry' ? session.command : deriveRelaunchCommand(session).command;
  if (!command) {
    throw new Error('Session has no command to relaunch');
  }

  session.status = 'running';
  session.bridgeId = deps.bridgeId;
  delete session.block;
  delete session.lastError;
  delete session.exitCode;
  delete session.errorReason;
  // tmux may have been installed or removed since the first start.
  session.runtime = deps.runner.getPreferredRuntime();
  session.updatedAt = new Date().toISOString();
  const noStart = deps.runner.expectStart?.(session.id);
  try {
    await deps.store.saveSession(session);
    await deps.centrifugo.publishSessionUpdate(deps.userId, session);

    await staggerHarnessSpawn(session.shellType);

    warnIfWslMntWorkdir(deps, session.workingDir);

    const terminalSize = deps.getTerminalSize?.(session.id);
    deps.runner.run(session.id, command, {
      ...terminalSize,
      workingDir: session.workingDir,
      env: session.env,
      hookPort: deps.hookPort,
      hookToken: deps.hookToken,
      parentSessionId: session.parentSessionId,
    });
  } catch (error) {
    noStart?.();
    // The start of ftown marks what it could not bring back itself.
    if (mode === 'retry') await noteFailedStart(deps, session, error);
    throw error;
  }

  deps.wireTerminalInput(session.id);
  if (mode === 'resume') {
    registerSessionWorkspace(session.id, session.workingDir);
  }

  return command;
}

/**
 * Ancestry wins (name and ID travel together). Otherwise a requested project is
 * canonicalised against the workspace directory: a board ID or a case-insensitive
 * exact name adopts the directory's name and ID, so variants do not split projects.
 * Unknown names stay allowed here (the dashboard creates projects by name); the CLI
 * rejects them unless --new-project is passed.
 */
export async function resolveCreateProject(
  deps: Pick<CreateFtownSessionDeps, 'listProjects' | 'store'>,
  input: Pick<CreateFtownSessionInput, 'projectName' | 'projectId'>,
  ancestry: ReadonlyArray<Pick<Session, 'projectName' | 'projectId'>>,
  hasParent: boolean,
): Promise<{ projectName?: string; projectId?: string }> {
  const inherited = ancestry.find(ancestor => ancestor.projectName);
  if (inherited) return { projectName: inherited.projectName, ...(inherited.projectId ? { projectId: inherited.projectId } : {}) };
  const requestedName = typeof input.projectName === 'string' ? input.projectName.trim() : '';
  const requestedId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
  if (!requestedName && !requestedId) return hasParent ? { projectName: 'Unassigned' } : {};
  let boards: Array<{ id: string; name: string }> = [];
  try { boards = await deps.listProjects?.() ?? []; } catch { /* directory unavailable: keep the request as given */ }
  let sessionNames: Array<string | undefined> = [];
  try { sessionNames = (await deps.store.listSessions()).map(session => session.projectName); } catch { /* ignore */ }
  const directory = projectDirectory(boards, sessionNames);
  if (requestedId) {
    const match = directory.find(project => project.id === requestedId);
    if (match) return { projectName: match.name, projectId: requestedId };
    // A peer may know a board this bridge has not yet remembered: trust the pair.
    if (requestedName) return { projectName: requestedName, projectId: requestedId };
    throw new Error('Unknown project ID: ' + requestedId);
  }
  const match = findProject(directory, requestedName);
  return match ? { projectName: match.name, ...(match.id ? { projectId: match.id } : {}) } : { projectName: requestedName };
}

type AccountChoice = Pick<CreateFtownSessionInput, 'account' | 'allowedAccounts' | 'shellType'>;

/** The account a session starts with, and the limit it hands to its children. Throws when an ancestor's limit or the harness rules it out. */
function selectAccount(input: AccountChoice, ancestry: Awaited<ReturnType<typeof resolveSessionParent>>, bridgeId: string) {
  if (input.account !== undefined && typeof input.account !== 'string') throw new AccountSelectionError('unknown_account', 'account must be a registered account id');
  if (input.allowedAccounts !== undefined && (!Array.isArray(input.allowedAccounts) || !input.allowedAccounts.every(id => typeof id === 'string'))) throw new AccountSelectionError('unknown_account', 'allowedAccounts must be an array of account ids');
  const registeredAccounts = loadAccounts().accounts;
  const registeredIds = new Set(registeredAccounts.map(entry => entry.id));
  if (input.allowedAccounts?.some(id => id !== 'default' && (!/^[a-z0-9-]{1,32}$/.test(id) || !registeredIds.has(id)))) throw new AccountSelectionError('unknown_account', 'allowedAccounts contains an unknown account id');
  const parent = ancestry[0];
  const localParent = parent?.bridgeId === bridgeId ? parent : undefined;
  const shellType = input.shellType !== undefined ? normalizeShellType(input.shellType) : parent?.shellType;
  const harness = shellType === 'codex' ? 'codex' : shellType === 'claude' || shellType === undefined ? 'claude' : undefined;
  // An account belongs to one harness. A child on another harness does not inherit it and uses that harness's default.
  const inherited = localParent?.account;
  const inheritedHarness = registeredAccounts.find(entry => entry.id === inherited)?.harness;
  const foreign = input.account === undefined && inherited !== undefined && (!harness || (inheritedHarness !== undefined && inheritedHarness !== harness));
  const account = input.account ?? (foreign ? undefined : inherited);
  // Accounts are registered independently on each bridge. Preserve every applicable
  // restriction when delegation passes through another bridge and then returns.
  let parentPolicy: string[] | undefined;
  for (const ancestor of ancestry) {
    if (ancestor.bridgeId !== bridgeId || !ancestor.allowedAccounts) continue;
    const policy = ancestor.allowedAccounts;
    parentPolicy = parentPolicy ? parentPolicy.filter(id => policy.includes(id)) : policy;
  }
  if (parentPolicy) {
    const inheritedOrRequestedAccount = account ?? 'default';
    if (foreign && !parentPolicy.includes('default')) throw new AccountSelectionError('account_not_allowed',
      `The parent's account ${inherited}${inheritedHarness ? ` is for ${inheritedHarness} and` : ''} cannot be used with ${shellType ?? 'claude'}, and the parent session does not allow the default account (allowed: ${parentPolicy.join(', ') || 'none'})`);
    if (!parentPolicy.includes(inheritedOrRequestedAccount)) throw new AccountSelectionError('account_not_allowed', `Account ${inheritedOrRequestedAccount} is not allowed by parent session`);
  }
  const allowedAccounts = parentPolicy
    ? input.allowedAccounts ? [...new Set(input.allowedAccounts.filter(id => parentPolicy!.includes(id)))] : parentPolicy
    : input.allowedAccounts;
  if (allowedAccounts && allowedAccounts.some(id => typeof id !== 'string' || !/^(default|[a-z0-9-]{1,32})$/.test(id))) throw new AccountSelectionError('unknown_account', 'allowedAccounts must contain registered account ids');
  let selectedAccountEnv: Record<string, string> = {};
  if (account && account !== 'default') {
    const selected = registeredAccounts.find(entry => entry.id === account);
    if (!selected) throw new AccountSelectionError('unknown_account', `Unknown account: ${account}`);
    if (!harness || selected.harness !== harness) throw new AccountSelectionError('account_harness_mismatch', `Account ${account} is for ${selected.harness}, not ${shellType ?? 'claude'}`);
    selectedAccountEnv = accountEnv(selected);
  }
  if (account === 'default' && !harness) throw new AccountSelectionError('account_harness_mismatch', 'Account default requires a Claude or Codex harness');
  return { shellType, account, allowedAccounts, accountEnv: selectedAccountEnv };
}

/** Refuses what creating the session would refuse about its account, before anything is given up for it. */
export async function checkSessionAccount(deps: CreateFtownSessionDeps, input: CreateFtownSessionInput): Promise<void> {
  const ancestry = input.parentSessionId ? await resolveSessionParent(deps.store, deps.bridgeId, input.parentSessionId, input.parentBridgeId, deps.loadRemoteParent, deps.hierarchyWrites) : [];
  selectAccount(input, ancestry, deps.bridgeId);
}

async function createFtownSessionImpl(
  deps: CreateFtownSessionDeps,
  input: CreateFtownSessionInput,
): Promise<Session> {
  const prompt = input.prompt?.trim() ?? '';

  const requestedParentId = input.parentSessionId;
  const ancestry = requestedParentId ? await resolveSessionParent(deps.store, deps.bridgeId, requestedParentId, input.parentBridgeId, deps.loadRemoteParent, deps.hierarchyWrites) : [];
  const parent = ancestry[0];
  const parentSessionId = parent?.id;
  const parentName = parent?.name;
  const localParent = parent?.bridgeId === deps.bridgeId ? parent : undefined;
  const parentWorkingDir = localParent?.workingDir;
  const { projectName, projectId } = await resolveCreateProject(deps, input, ancestry, !!parent);
  if (!projectName) throw new Error('Project name is required');
  if (projectName.length > 256) throw new Error('Project name exceeds 256 characters');
  const { shellType, account, allowedAccounts, accountEnv: selectedAccountEnv } = selectAccount(input, ancestry, deps.bridgeId);

  // `--plan-item` binds the new child to a todo item on the parent's plan.
  // Validation happens BEFORE any session record is created; failures are 400s.
  const planItem = input.planItem;
  const parentPlan = planItem && parent && parent.bridgeId !== deps.bridgeId
    ? deps.remotePlanStore?.(parent.bridgeId) : deps.planStore;
  if (planItem !== undefined) {
    if (!parentSessionId) {
      throw new PlanItemError('--plan-item requires a parent session');
    }
    if (!parentPlan) {
      throw new PlanItemError('Plan tracking is not available');
    }
    const plan = await parentPlan.get(parentSessionId);
    const item = plan?.items.find((candidate) => candidate.id === planItem);
    if (!item) {
      throw new PlanItemError(`Plan item ${planItem} does not exist on parent ${parentSessionId}`);
    }
    if (item.state !== 'todo') {
      throw new PlanItemError(`Plan item ${planItem} is ${item.state}, not todo`);
    }
  }

  // Checked against the harness actually launched, which may be inherited from the parent.
  const effort = validateEffort(shellType ?? 'claude', input.effort);
  const effectiveBaseInput: CreateFtownSessionInput = {
    ...input,
    effort,
    ...(shellType !== undefined ? { shellType } : {}),
  };
  const isAgent = shellType !== 'shell';
  // Provider API tokens are read from the bridge's environment, the
  // ~/.ftown/env.json store, and the per-create input (last-wins) and mapped
  // onto the Anthropic auth var here — so the UI-supplied env (base URL, model
  // overrides) never carries a secret. Fail loudly BEFORE persisting the
  // session when a mapped flavor has no token anywhere.
  const sources: ProviderEnvSources = {
    processEnv: process.env,
    storeEnv: loadProviderEnv(),
    inputEnv: input.env,
  };
  assertProviderAuthAvailable(shellType, sources);
  const providerRuntime = resolveProviderRuntimeEnv(shellType);
  const providerAuth = resolveProviderAuthEnv(shellType, sources);
  // After input.env so a requested model wins, and a caller PATH stays put.
  // Resume and retry replay session.env, so the model config has to be stored
  // here rather than only on the first spawn.
  const launchEnv = shellType === 'opencode' ? opencodeLaunchEnv(input.model) : undefined;
  const shouldSetSessionEnv =
    Boolean(input.env) || Object.keys(selectedAccountEnv).length > 0
    || Object.keys(providerRuntime).length > 0
    || Object.keys(providerAuth).length > 0
    || launchEnv !== undefined;
  const sessionEnv: Record<string, string> | undefined =
    shouldSetSessionEnv
      ? {
          ...providerRuntime,
          ...(input.env ?? {}),
          ...selectedAccountEnv,
          ...providerAuth,
          ...launchEnv,
        }
      : undefined;

  let workingDir = prepareWorkingDir(input.workingDir, input.createMissingWorkingDir);
  const initialCommand = buildSessionCommand({ ...effectiveBaseInput, workingDir });

  const explicitName = input.name?.trim();
  const shouldSuffixGeneratedName = !explicitName && Boolean(workingDir);
  const generatedBaseName =
    (workingDir ? basename(workingDir) : '') || (prompt || initialCommand).slice(0, 80);
  const sessionName = explicitName
    ?? (shouldSuffixGeneratedName
      ? nextAvailableGeneratedName(
          generatedBaseName,
          (await deps.store.listSessions()).map((session) => session.name),
        )
      : generatedBaseName);

  if (!workingDir && !input.worktree) workingDir = projectWorkspace(projectName);

  let worktree: SessionWorktree | undefined;
  let worktrees: Pick<WorktreeApi, 'create' | 'remove'> | undefined;
  if (input.worktree) {
    const wtOpts = typeof input.worktree === 'object' ? input.worktree : {};
    const fromDir = workingDir ?? parentWorkingDir ?? process.cwd();
    worktrees = deps.worktrees ?? new GitWorktrees();
    worktree = await worktrees.create({
      fromDir,
      name: sessionName,
      ...(wtOpts.branch !== undefined ? { branch: wtOpts.branch } : {}),
      ...(wtOpts.base !== undefined ? { base: wtOpts.base } : {}),
    });
    workingDir = worktree.path;
  }

  let remotePlanChild: Session | undefined;
  let launched = false;
  let stored: Session | undefined;
  let noStart: (() => void) | undefined;
  try {
    const effectiveInput: CreateFtownSessionInput = { ...effectiveBaseInput, workingDir };
    // Base command (no prompt arg) — persisted on the session and used for the
    // default name; the prompt-bearing launch command must not be replayed on revive.
    const command = buildSessionCommand(effectiveInput);

    const sessionId = uuidv4();
    const session: Session = {
      id: sessionId,
      projectName,
      ...(projectId ? { projectId } : {}),
      parentBridgeId: parent?.bridgeId,
      name: sessionName,
      command,
      prompt: prompt || undefined,
      status: 'running',
      bridgeId: deps.bridgeId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      workingDir,
      shellType,
      model: input.model,
      ...(effort ? { effort } : {}),
      ...(account ? { account } : {}),
      ...(allowedAccounts ? { allowedAccounts } : {}),
      claudeSessionId: input.claudeSessionId,
      cursorSessionId: input.cursorSessionId,
      codexSessionId: input.codexSessionId,
      piSessionId: input.piSessionId,
      piSessionFile: input.piSessionFile,
      opencodeSessionId: input.opencodeSessionId,
      museSessionId: input.museSessionId,
      grokSessionId: input.grokSessionId,
      antigravitySessionId: input.antigravitySessionId,
      env: sessionEnv,
      parentSessionId,
      ...(input.requireGreenPr ? { requireGreenPr: true } : {}),
      runtime: deps.runner.getPreferredRuntime(),
      ...(worktree ? { worktree } : {}),
    };

    noStart = deps.runner.expectStart?.(sessionId);
    await deps.store.saveSession(session);
    stored = session;
    // The owning bridge verifies the persisted edge before binding. Bind before
    // launching so a fast child cannot finish ahead of its plan assignment.
    if (planItem && parent && parent.bridgeId !== deps.bridgeId && parentPlan) {
      remotePlanChild = session;
      await parentPlan.startForChild(parent.id, planItem, sessionId);
    }
    try {
      await deps.centrifugo.publishSessionUpdate(deps.userId, session);
    } catch (err) {
      // UI sync failure must not fail session creation — resurrection treats
      // publish errors the same way.
      console.error(`[Bridge] Failed to publish session create for ${sessionId}:`, err);
    }

    registerSessionWorkspace(sessionId, workingDir);
    warnIfWslMntWorkdir(deps, workingDir);

    // Agent sessions (anything but a plain 'shell') spawned by a parent get a
    // one-paragraph briefing prepended to their first input so they know their
    // place in the session tree and how to talk to parent/siblings.
    const childBriefing =
      !input.suppressBriefing && parentSessionId && parentName && isAgent
        ? buildChildBriefing({
            childName: session.name,
            childId: sessionId,
            parentName,
            parentId: parentSessionId,
            requireGreenPr: input.requireGreenPr,
          })
        : undefined;
    const briefing = childBriefing;

    // Composer TUIs need the submit CR sent separately after the paste settles —
    // a CR inside the pasted chunk becomes a newline, and ESC+CR reads as
    // Alt+Enter (newline) on current Claude Code, so plain CR it is.
    const promptSubmitSuffix = '\r';

    let initialInput: string | undefined;
    let initialInputDelay: number | undefined;
    let submitSuffix: string | undefined;
    if (briefing) {
      initialInput = prompt ? `${briefing}\n\nTask: ${prompt}` : briefing;
      initialInputDelay = input.initialInputDelay ?? 2000;
      submitSuffix = promptSubmitSuffix;
    } else if (input.initialInput !== undefined) {
      // Raw passthrough: callers own the submit keystrokes; suppress the default CR.
      initialInput = input.initialInput;
      initialInputDelay = input.initialInputDelay;
      submitSuffix = '';
    } else {
      initialInput = prompt || undefined;
      initialInputDelay = input.initialInputDelay ?? (prompt ? 2000 : undefined);
      submitSuffix = promptSubmitSuffix;
    }

    // Some harnesses accept the initial prompt as a CLI argument — far more
    // reliable than racing the composer TUI with delayed keystrokes. The registry
    // says which (and which resume field suppresses it); typed injection remains
    // for custom commands, resumes, and raw passthrough.
    const shellTypeForPrompt = effectiveInput.shellType ?? 'claude';
    const promptAsCliArg =
      initialInput !== undefined &&
      effectiveInput.initialInput === undefined &&
      !effectiveInput.command?.trim() &&
      harnessAcceptsPromptAsCliArg(shellTypeForPrompt, effectiveInput);

    const launchCommand = promptAsCliArg
      ? buildSessionCommand({ ...effectiveInput, initialPrompt: initialInput })
      : command;
    if (promptAsCliArg) {
      initialInput = undefined;
      initialInputDelay = undefined;
      submitSuffix = undefined;
    }

    if (effectiveInput.shellType === 'codex') {
      // Codex blocks on an interactive "Do you trust this directory?" prompt
      // unless the resolved workdir is trusted in ~/.codex/config.toml.
      ensureCodexWorkdirTrust(workingDir ?? process.cwd());
    }
    if (effectiveInput.shellType === 'antigravity') {
      // agy blocks on a "trust this folder?" prompt unless the resolved workdir
      // is listed in ~/.gemini/antigravity-cli/settings.json trustedWorkspaces.
      ensureAntigravityWorkdirTrust(workingDir ?? process.cwd());
    }

    await staggerHarnessSpawn(effectiveInput.shellType);

    deps.runner.run(sessionId, launchCommand, {
      workingDir,
      env: sessionEnv,
      initialInput,
      initialInputDelay,
      submitSuffix,
      hookPort: deps.hookPort,
      hookToken: deps.hookToken,
      parentSessionId,
    });

    launched = true;
    deps.wireTerminalInput(sessionId);

    // Bind the plan item after the child exists and is launched. A failure here
    // must not roll back the session — the manager still sees it and can start
    // the item manually.
    if (!remotePlanChild && planItem !== undefined && parentSessionId && parentPlan) {
      try {
        await parentPlan.startForChild(parentSessionId, planItem, sessionId);
      } catch (err) {
        console.warn(
          `[Bridge] Failed to start plan item ${planItem} for child ${sessionId}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    return session;
  } catch (err) {
    if (!launched) noStart?.();
    if (remotePlanChild && !launched) {
      // An interrupted response may have committed the binding. Release by the
      // qualified child id, which is harmless if the manager rejected the bind.
      deps.releaseRemotePlan?.(remotePlanChild);
      await deps.store.deleteSession(remotePlanChild.id);
    }
    if (!launched && worktree && worktrees) {
      try {
        await worktrees.remove(worktree, { force: false, deleteBranch: true });
      } catch (cleanupErr) {
        console.warn(`[Bridge] Failed to clean up worktree at ${worktree.path}:`, cleanupErr);
      }
    }
    if (stored && !launched && !remotePlanChild) {
      const id = stored.id, note = async () => {
        const session = await deps.store.loadSession(id);
        if (session) await noteFailedStart(deps, session, err);
      };
      await deps.withSession(id, note)
        .catch(fault => { console.error(`[Bridge] Failed to note the failed start of ${id}:`, fault instanceof Error ? fault.message : fault); });
    }
    throw err;
  }
}

function parseWorktreeInput(raw: unknown): CreateSessionWorktreeInput | undefined {
  if (raw === undefined) return undefined;
  if (raw === true) return true;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorktreeError('bad_branch', 'Invalid worktree option: expected true or { branch?: string; base?: string }');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'branch' && key !== 'base') {
      throw new WorktreeError('bad_branch', `Invalid worktree option: unknown key '${key}'`);
    }
  }
  if (obj.branch !== undefined && typeof obj.branch !== 'string') {
    throw new WorktreeError('bad_branch', 'Invalid worktree option: branch must be a string');
  }
  if (obj.base !== undefined && typeof obj.base !== 'string') {
    throw new WorktreeError('bad_branch', 'Invalid worktree option: base must be a string');
  }
  return {
    ...(obj.branch !== undefined ? { branch: obj.branch } : {}),
    ...(obj.base !== undefined ? { base: obj.base } : {}),
  };
}

/** Map a Local API JSON body into create input. */
export function parseCreateSessionBody(
  body: Record<string, unknown>,
  callerSessionId?: string,
): CreateFtownSessionInput {
  if (Object.prototype.hasOwnProperty.call(body, 'account') && typeof body.account !== 'string') throw new AccountSelectionError('unknown_account', 'account must be a registered account id');
  if (Object.prototype.hasOwnProperty.call(body, 'allowedAccounts') && (!Array.isArray(body.allowedAccounts) || !body.allowedAccounts.every(value => typeof value === 'string'))) throw new AccountSelectionError('unknown_account', 'allowedAccounts must be an array of account ids');
  const shellType = body.shellType !== undefined ? normalizeShellType(body.shellType) : undefined;
  const env = body.env as Record<string, string> | undefined;

  let parentSessionId =
    typeof body.parentSessionId === 'string' ? body.parentSessionId : undefined;
  if (!parentSessionId && callerSessionId) {
    parentSessionId = callerSessionId;
  }

  return {
    command: typeof body.command === 'string' ? body.command : undefined,
    prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
    name: typeof body.name === 'string' ? body.name : undefined,
    workingDir: typeof body.workingDir === 'string' ? body.workingDir : undefined,
    shellType,
    model: typeof body.model === 'string' ? body.model : undefined,
    // The level's form is checked here; whether the harness takes one, once the harness is known (it may be inherited).
    effort: body.effort === undefined ? undefined : validateEffortLevel(body.effort),
    account: typeof body.account === 'string' ? body.account : undefined,
    allowedAccounts: Array.isArray(body.allowedAccounts) && body.allowedAccounts.every(v => typeof v === 'string') ? body.allowedAccounts as string[] : undefined,
    claudeSessionId:
      typeof body.claudeSessionId === 'string' ? body.claudeSessionId : undefined,
    cursorSessionId:
      typeof body.cursorSessionId === 'string' ? body.cursorSessionId : undefined,
    codexSessionId:
      typeof body.codexSessionId === 'string' ? body.codexSessionId : undefined,
    piSessionId:
      typeof body.piSessionId === 'string' ? body.piSessionId : undefined,
    piSessionFile:
      typeof body.piSessionFile === 'string' ? body.piSessionFile : undefined,
    opencodeSessionId:
      typeof body.opencodeSessionId === 'string' ? body.opencodeSessionId : undefined,
    museSessionId:
      typeof body.museSessionId === 'string' ? body.museSessionId : undefined,
    grokSessionId:
      typeof body.grokSessionId === 'string' ? body.grokSessionId : undefined,
    antigravitySessionId:
      typeof body.antigravitySessionId === 'string' ? body.antigravitySessionId : undefined,
    env: env && typeof env === 'object' ? env : undefined,
    projectName: typeof body.projectName === 'string' ? body.projectName : undefined,
    projectId: typeof body.projectId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(body.projectId) ? body.projectId : undefined,
    parentBridgeId: typeof body.parentBridgeId === 'string' ? body.parentBridgeId : undefined,
    parentSessionId,
    initialInput: typeof body.initialInput === 'string' ? body.initialInput : undefined,
    initialInputDelay:
      typeof body.initialInputDelay === 'number' ? body.initialInputDelay : undefined,
    suppressBriefing: body.suppressBriefing === true,
    createMissingWorkingDir: body.createMissingWorkingDir === true,
    worktree: parseWorktreeInput(body.worktree),
    planItem:
      typeof body.planItem === 'string' && /^p\d{1,6}$/.test(body.planItem)
        ? body.planItem
        : undefined,
    requireGreenPr: body.requireGreenPr === true ? true : undefined,
  };
}

/** Hold launch admission across all asynchronous preparation and persistence. */
export async function relaunchFtownSession(deps: CreateFtownSessionDeps, session: Session, mode: RelaunchMode): Promise<string> {
  const release = deps.updateAdmission?.enter();
  try { return await relaunchFtownSessionImpl(deps, session, mode); } finally { release?.(); }
}

export async function createFtownSession(deps: CreateFtownSessionDeps, input: CreateFtownSessionInput): Promise<Session> {
  const release = deps.updateAdmission?.enter();
  const done = input.parentSessionId ? deps.hierarchyWrites?.begin(undefined, { bridgeId: input.parentBridgeId ?? deps.bridgeId, id: input.parentSessionId }) : undefined;
  try { return await createFtownSessionImpl(deps, input); } finally { done?.(); release?.(); }
}
