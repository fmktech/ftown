import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { homedir } from './home.js';
import { readdir, readFile as readFileAsync, readlink, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import {
  resolveSessionShell,
  sessionShellCommandLine,
  type ResolveSessionShell,
} from './session-shell.js';

const execFileAsync = promisify(execFile);

/** Dedicated tmux server socket so ftown never touches the user's tmux. */
export const TMUX_SOCKET_NAME = 'ftown';

const SESSION_PREFIX = 'ftown-';

// new-session -e requires tmux >= 3.2; older versions fall back to direct spawn.
const MIN_TMUX_VERSION = 3.02;

let tmuxAvailable: boolean | undefined;

/** Test seam: inject a resolved shell so launch tests can pin a specific shell. */
let resolveSessionShellForTest: ResolveSessionShell = resolveSessionShell;

export function __setSessionShellResolverForTest(resolve: ResolveSessionShell): void {
  resolveSessionShellForTest = resolve;
}

export function __resetSessionShellResolverForTest(): void {
  resolveSessionShellForTest = resolveSessionShell;
}

export function isTmuxAvailable(): boolean {
  if (tmuxAvailable === undefined) {
    try {
      const output = execFileSync('tmux', ['-V'], { encoding: 'utf8' });
      const match = /(\d+)\.(\d+)/.exec(output);
      // Unparseable versions (e.g. "tmux next-3.7") are assumed recent enough.
      tmuxAvailable = match
        ? Number(match[1]) + Number(match[2]) / 100 >= MIN_TMUX_VERSION
        : true;
    } catch {
      tmuxAvailable = false;
    }
  }
  return tmuxAvailable;
}

export function tmuxSessionName(sessionId: string): string {
  return `${SESSION_PREFIX}${sessionId}`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function exitFilePath(sessionId: string): string {
  return join(tmpdir(), `ftown-exit-${sessionId}`);
}

/** Read (and remove) the real exit code of the command that ran inside tmux. */
export function readAndClearExitCode(sessionId: string): number | undefined {
  const path = exitFilePath(sessionId);
  try {
    const raw = readFileSync(path, 'utf8').trim();
    rmSync(path, { force: true });
    const code = Number.parseInt(raw, 10);
    return Number.isNaN(code) ? undefined : code;
  } catch {
    return undefined;
  }
}

/** Options of the dedicated ftown tmux server. */
export const TMUX_CONFIG = [
  'set -g status off',
  'set -g prefix None',
  'set -g prefix2 None',
  'unbind-key -a -T prefix',
  'unbind-key -a -T root',
  'set -g mouse off',
  'set -g history-limit 100000',
  'set -g remain-on-exit off',
  'set -g destroy-unattached off',
  'set -g exit-empty on',
  'setw -g window-size latest',
  'setw -g aggressive-resize on',
  'set -s escape-time 0',
  'set -g default-terminal "xterm-256color"',
  // Inline TUIs (Claude Code) ignore PageUp/PageDown, so use them to scroll
  // tmux history via copy-mode (-e exits at the bottom). Alternate-screen
  // apps (less, htop) consume the keys themselves — pass through for them.
  'bind-key -n PPage if-shell -F "#{alternate_on}" "send-keys PPage" "copy-mode -eu"',
].join('\n') + '\n';

function tmuxConfigPath(): string {
  const dir = join(homedir(), '.ftown');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'tmux.conf');
  // Rewritten on every server start so option changes ship with bridge updates.
  // Only applied when the ftown server starts; never touches ~/.tmux.conf.
  writeFileSync(path, TMUX_CONFIG);
  return path;
}

export interface CreateTmuxSessionOptions {
  sessionId: string;
  command: string;
  cwd: string;
  cols: number;
  rows: number;
  /** The name of this run of the program, kept in the tmux session: it is the same one after a restart of the bridge. */
  run?: string;
  /**
   * Full environment for the command. Delivered via a 0600 file sourced
   * inside the session — never via `new-session -e` argv (visible to other
   * local users) and never via the tmux server env (stale after restarts).
   */
  env: Record<string, string>;
}

/** Stands first in the file with the environment, so that the shell knows that it has read it. The program does not get it. */
const ENV_READ = '__ftown_env_read';
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function envFilePath(sessionId: string): string {
  return join(tmpdir(), `ftown-env-${sessionId}`);
}

/** The latest start of each session that is going on. After Stop a new one can begin before tmux has answered the one before. */
const starting = new Map<string, symbol>();

export async function createTmuxSession(options: CreateTmuxSessionOptions): Promise<void> {
  const start = Symbol(options.sessionId);
  starting.set(options.sessionId, start);
  const latest = () => starting.get(options.sessionId) === start;
  try { await create(options); } catch (error) {
    // Under these names a newer start has its own files.
    if (latest()) for (const file of [envFilePath, exitFilePath]) rmSync(file(options.sessionId), { force: true });
    throw error;
  } finally { if (latest()) starting.delete(options.sessionId); }
}

async function create(options: CreateTmuxSessionOptions): Promise<void> {
  const name = tmuxSessionName(options.sessionId);
  // Replace any stale session with the same name (e.g. retry after error).
  await killTmuxSession(options.sessionId);
  rmSync(exitFilePath(options.sessionId), { force: true });

  const envFile = envFilePath(options.sessionId);
  const exports = Object.entries(options.env)
    .filter(([key]) => ENV_KEY_PATTERN.test(key))
    .map(([key, value]) => `export ${key}=${shellQuote(value)}`)
    .join('\n');
  writeFileSync(envFile, `export ${ENV_READ}=1\n${exports}\n`, { mode: 0o600 });

  const shell = resolveSessionShellForTest(), unwanted = 'NO_COLOR FORCE_COLOR FTOWN_BACKGROUND_BRIDGE FTOWN_STARTED_BY_UPDATE';
  // Capture the real exit code so it survives the tmux attach client, whose
  // own exit code is unrelated. An EXIT trap fires even on explicit `exit`.
  // fish has neither this trap nor `unset`; the shell that stays behind says how it ended.
  const inner = [
    // buildEnv strips these, but the tmux server env may still carry them.
    shell.kind === 'fish' ? `set -e ${unwanted} ${ENV_READ}` : `unset ${unwanted} ${ENV_READ}`,
    `. ${shellQuote(envFile)}`,
    // Some shells go on when the file is gone, as after a refused start, and the program would run with the environment of the tmux server.
    // The status of `.` does not tell that: it is not 0 either when bash refuses one of the variables, such as UID.
    `[ -n "$${ENV_READ}" ]${shell.kind === 'fish' ? '; or exit 1' : ' || exit 1'}`,
    shell.kind === 'fish' ? `set -e ${ENV_READ}` : `unset ${ENV_READ}`,
    `command rm -f ${shellQuote(envFile)}`,
    ...(shell.kind === 'fish' ? [] : [
      `__ftown_exit_file=${shellQuote(exitFilePath(options.sessionId))}`,
      `trap 'printf "%s" "$?" > "$__ftown_exit_file"' EXIT`,
    ]),
    options.command,
  ].join('\n');

  const args = [
    '-L', TMUX_SOCKET_NAME,
    '-f', tmuxConfigPath(),
    'new-session', '-d',
    '-s', name,
    '-c', options.cwd,
    '-x', String(options.cols),
    '-y', String(options.rows),
  ];
  // Single-string shell-command keeps compatibility across tmux versions. The
  // outer string is parsed by POSIX sh; the resolved login shell receives the
  // script as one literal `-c` argument. It is an argument of the shell that
  // stays behind too, so that its quotes are not quoted a second time.
  args.push(`exec /bin/sh -c ${shellQuote(stayBehind(name))} ftown ${sessionShellCommandLine(shell, inner)}`);
  if (options.run) args.push(';', 'set-option', '-t', name, RUN_OPTION, options.run);

  for (let tries = 1; ; tries++) {
    try { await execFileAsync('tmux', args, { env: options.env }); break; }
    catch (error) {
      // The server ends with its last session, which may be the one that was replaced above, and this call can still meet it. The next one starts a
      // new server. A session takes its environment away first, so while that is there no program has begun.
      const { stderr } = error as { stderr?: unknown };
      if (tries === START_TRIES || !/^server exited( unexpectedly)?$/m.test(String(stderr)) || !existsSync(envFile)) throw error;
    }
  }
  invalidateTmuxSessionCache(options.sessionId);
}

const START_TRIES = 5;
const RUN_OPTION = '@ftown_run', END_OPTION = '@ftown_end';

/**
 * Runs its arguments and stays when they have ended, however that was: it leaves the status in the tmux session, lets the clients go and holds the
 * screen until takeTmuxEnd has read it. tmux itself can do this too (remain-on-exit, pane-died), but it misses the end of some programs: with
 * utempter, as on Debian and Ubuntu, it does not listen for ended children for a moment just when the terminal of a program closes.
 * INT and QUIT are caught and not ignored, because a program would inherit that. What this shell itself says about a killed program goes nowhere.
 */
const stayBehind = (name: string): string => [
  'trap : INT QUIT',
  'exec 3>&2 2>/dev/null',
  '(exec 2>&3 3>&-; exec "$@")',
  'e=$?',
  // It is an error to let go of clients when there are none. And if tmux cannot be called, nobody would ever end a shell that stays.
  `tmux set-option -t '=${name}:' ${END_OPTION} "$e" ';' if-shell -F -t '=${name}:' '#{session_attached}' 'detach-client -s =${name}' && exec sleep 2147483647`,
  'exit "$e"',
].join('\n');

/** Lines above the last screen that are kept with it, and the most that is kept of both, in bytes. A longer history gives way to the screen alone. */
const LAST_LINES = 1000;
const LAST_BYTES = 256 * 1024;
/** So long a tmux that does not answer may hold up the bridge. */
const END_LIMIT_MS = 2000;

export interface TmuxEnd {
  /** What was on the screen and above it, as output for a terminal of the same size. Undefined: tmux did not say. */
  screen?: string;
  /** As a shell says it: 128 and the number of the signal for a program that was ended by one. */
  status: number;
}

const askForEnd = (sessionId: string): string[] => ['-L', TMUX_SOCKET_NAME, 'display-message', '-p', '-t', `=${tmuxSessionName(sessionId)}:`, `#{${END_OPTION}}`];

/**
 * The session is there, but its program has ended. Never from the cache of hasTmuxSession, which only knows whether there is a session.
 * The clients that are attached at the end are let go; one that attaches later has to ask this.
 */
export async function isTmuxProgramOver(sessionId: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('tmux', askForEnd(sessionId), { timeout: END_LIMIT_MS });
    return String(stdout).trim() !== '';
  } catch { return false; }
}

/**
 * Reads how the program ended and its last screen, and ends the session. Undefined if there is none or its program runs. In one turn: a start,
 * a stop or a removal cannot come in between, and the session is gone before another one with its name can be there.
 */
export function takeTmuxEnd(sessionId: string): TmuxEnd | undefined {
  const target = `=${tmuxSessionName(sessionId)}`;
  const run = (args: string[]) => execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: END_LIMIT_MS, maxBuffer: 64 * 1024 * 1024 });
  const tmux = (...args: string[]) => run(['-L', TMUX_SOCKET_NAME, ...args]);
  // A client has just gone, so what is remembered about the session may be over.
  invalidateTmuxSessionCache(sessionId);
  let said: string;
  try { said = run(askForEnd(sessionId)).trim(); } catch { return undefined; }
  if (!said) return undefined;
  const end: TmuxEnd = { status: Number(said) };
  try {
    // -J: a long line stays one line, also in a wider page.
    const read = (from: number) => tmux('capture-pane', '-p', '-e', '-J', '-S', String(from), '-t', `${target}:`);
    let screen = read(-LAST_LINES);
    if (Buffer.byteLength(screen) > LAST_BYTES) screen = read(0);
    // tmux writes line drawing with the second character set (SO, SI), which a terminal has to be told first.
    end.screen = `\x1b)0${screen.trimEnd().replaceAll('\n', '\r\n')}\x1b[m\x0f\r\n`;
  } catch { /* The end counts without its screen too. */ }
  try { tmux('kill-session', '-t', target); } catch { void killTmuxSession(sessionId); }
  return end;
}

/** The name of the run in a tmux session. One from before names were kept gets `fresh`. Undefined: tmux does not say. */
export async function tmuxRunName(sessionId: string, fresh: string): Promise<string | undefined> {
  const target = tmuxSessionName(sessionId), tmux = (...args: string[]) => execFileAsync('tmux', ['-L', TMUX_SOCKET_NAME, ...args]);
  try {
    // -o: never over a name that is there.
    await tmux('set-option', '-o', '-q', '-t', target, RUN_OPTION, fresh).catch(() => {});
    const { stdout } = await tmux('show-options', '-v', '-t', target, RUN_OPTION);
    return String(stdout).trim() || undefined;
  } catch { return undefined; }
}

/**
 * Negative + positive cache for the has-session probe. `isKnownSession` runs it
 * on every terminal_watch, and watchers re-send terminal_watch every ~20s: a
 * foreign session (alive on another bridge, or gone) misses both in-memory arms
 * and would otherwise spawn `tmux has-session` — a synchronous, event-loop
 * blocking subprocess — on every heartbeat. Caching both outcomes for a short
 * TTL collapses that to at most one probe per session per window. Create/attach
 * and kill invalidate the entry so liveness transitions are seen immediately;
 * the TTL is the backstop for transitions that bypass those paths.
 */
const HAS_SESSION_CACHE_TTL_MS = 2000;

interface HasSessionCacheEntry {
  value: boolean;
  expiresAt: number;
}

const hasSessionCache = new Map<string, HasSessionCacheEntry>();

// Test seams (production uses the defaults). `probe` performs the real tmux
// subprocess; `now` is the clock the TTL is measured against.
let hasSessionProbe: (sessionId: string) => boolean = probeTmuxSession;
let hasSessionNow: () => number = () => Date.now();

function probeTmuxSession(sessionId: string): boolean {
  try {
    execFileSync(
      'tmux',
      ['-L', TMUX_SOCKET_NAME, 'has-session', '-t', `=${tmuxSessionName(sessionId)}`],
      { stdio: 'ignore' },
    );
    return true;
  } catch {
    return false;
  }
}

export function hasTmuxSession(sessionId: string): boolean {
  const now = hasSessionNow();
  const cached = hasSessionCache.get(sessionId);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  const value = hasSessionProbe(sessionId);
  hasSessionCache.set(sessionId, { value, expiresAt: now + HAS_SESSION_CACHE_TTL_MS });
  return value;
}

/** Drop the cached liveness for a session (call on create/attach/kill). */
export function invalidateTmuxSessionCache(sessionId: string): void {
  hasSessionCache.delete(sessionId);
}

/** Test-only: override the probe/clock and clear the cache. */
export function __setTmuxProbeForTest(
  hooks: { probe?: (sessionId: string) => boolean; now?: () => number } = {},
): void {
  if (hooks.probe) hasSessionProbe = hooks.probe;
  if (hooks.now) hasSessionNow = hooks.now;
  hasSessionCache.clear();
}

/** Test-only: restore production probe/clock and clear the cache. */
export function __resetTmuxProbeForTest(): void {
  hasSessionProbe = probeTmuxSession;
  hasSessionNow = () => Date.now();
  hasSessionCache.clear();
}

export type ProgramState = 'there' | 'gone' | 'unknown';

/** What tmux says when no server answers. Everything else, such as no answer in time, says nothing. */
const NO_SERVER = /^(no server running on |error connecting to .* \(No such file or directory\)$)/m;

/**
 * The servers of ftown among the lines of `ps -o pid=,uid=,args=`. A server keeps the arguments of the call that started it, which was one for a
 * new session. Clients attach, or are gone at once.
 */
export function serversInPs(text: string, uid: number): string[] {
  const server = new RegExp(`^\\s*(\\d+)\\s+${uid}\\s+(?:\\S*/)?tmux -L ${TMUX_SOCKET_NAME} (?:-f .*? )?new-session `);
  return text.split('\n').flatMap(line => server.exec(line)?.[1] ?? []);
}

/**
 * The processes of a container are in the list too, with numbers and a /tmp of their own inside. None of them runs a program of this ftown.
 * If this cannot be read, the process counts.
 */
export async function inContainer(pid: string, space = (of: string): Promise<string> => readlink(`/proc/${of}/ns/pid`)): Promise<boolean> {
  try { return await space(pid) !== await space('self'); } catch { return false; }
}

/** The process numbers of this user's ftown servers, also of one that tmux cannot reach. Throws if they cannot be read. */
export async function ftownTmuxServers(): Promise<string[]> {
  const uid = process.getuid!();
  if (process.platform !== 'linux') {
    return serversInPs(String((await execFileAsync('ps', ['-axww', '-o', 'pid=,uid=,args='], { timeout: END_LIMIT_MS, maxBuffer: 64 * 1024 * 1024 })).stdout), uid);
  }
  // Small systems have no ps.
  const numbers = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
  if (!numbers.includes(String(process.pid))) throw new Error('/proc does not show the processes');
  const found = await Promise.all(numbers.map(async pid => {
    try {
      if ((await stat(`/proc/${pid}`)).uid !== uid) return [];
      const args = (await readFileAsync(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
      return basename(args[0]) === 'tmux' && args[1] === '-L' && args[2] === TMUX_SOCKET_NAME && args[args[3] === '-f' ? 5 : 3] === 'new-session' && !await inContainer(pid) ? [pid] : [];
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes(String((error as NodeJS.ErrnoException).code))) return []; // It has just ended.
      throw error;
    }
  }));
  return found.flat();
}

/** The folder in which a server has its socket, as far as this can be known. */
async function placeOf(pid: string): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  const set = (await readFileAsync(`/proc/${pid}/environ`, 'utf8')).split('\0').find(entry => entry.startsWith('TMUX_TMPDIR='));
  return join(set?.slice('TMUX_TMPDIR='.length) || '/tmp', `tmux-${process.getuid!()}`);
}

export interface TmuxLook {
  /** The sessions of the server that ftown reaches. */
  here: ReadonlySet<string>;
  /** Those of other servers of this user, such as that of a second home. */
  elsewhere: ReadonlySet<string>;
  /** Why there may be more programs than these. Undefined: there are none. */
  unsure?: string;
}

/**
 * All programs that tmux may still run for ftown. tmux only speaks with the server at its socket. If /tmp was cleaned, an older server lives on
 * with its programs, unseen, also beside a new one. So the processes are looked at too, and each other server is asked at its own place.
 */
export async function lookForTmuxPrograms(ask: { list?: (where: string[]) => Promise<string>; servers?: () => Promise<string[]>; place?: typeof placeOf } = {}): Promise<TmuxLook> {
  const here = new Set<string>(), elsewhere = new Set<string>();
  if (process.platform === 'win32') return { here, elsewhere };
  const list = ask.list ?? (async where => String((await execFileAsync('tmux', [...where, 'list-sessions', '-F', '#{pid} #{session_name}'],
    { timeout: END_LIMIT_MS, env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024 })).stdout));
  /** The number of the server that answered. */
  const read = async (where: string[], into: Set<string>): Promise<string | undefined> => {
    const rows = (await list(where)).split('\n').map(line => /^(\d+) (.*)$/.exec(line)).filter(row => row !== null);
    for (const [, , name] of rows) if (name.startsWith(SESSION_PREFIX)) into.add(name.slice(SESSION_PREFIX.length));
    return rows[0]?.[1];
  };
  try {
    let answered: string | undefined;
    try { answered = await read(['-L', TMUX_SOCKET_NAME], here); if (!answered) throw new Error('tmux names no server'); } catch (error) {
      const { code, stderr } = error as { code?: unknown; stderr?: unknown };
      if (code !== 'ENOENT' && !NO_SERVER.test(String(stderr ?? ''))) return { here, elsewhere, unsure: 'tmux does not answer' };
    }
    const servers = await (ask.servers ?? ftownTmuxServers)();
    // Otherwise the list does not show servers as expected.
    if (answered && !servers.includes(answered)) return { here, elsewhere, unsure: `tmux server ${answered} is not among the processes` };
    for (const pid of servers.filter(one => one !== answered)) {
      const folder = await (ask.place ?? placeOf)(pid).catch(() => undefined);
      const theirs = new Set<string>();
      if (!folder || await read(['-S', join(folder, TMUX_SOCKET_NAME)], theirs).catch(() => undefined) !== pid) return { here, elsewhere, unsure: `tmux server ${pid} cannot be reached` };
      for (const id of theirs) elsewhere.add(id);
    }
    return { here, elsewhere };
  } catch (error) { return { here, elsewhere, unsure: `the processes cannot be read: ${error instanceof Error ? error.message : String(error)}` }; }
}

/** A start that is just going on, or a busy tmux, makes a look unsure for a moment only. */
export async function lookUntilSure(tries: number, look: () => Promise<TmuxLook> = lookForTmuxPrograms, wait = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms)), pause = 1000): Promise<TmuxLook> {
  for (let left = tries; ; left--) {
    const seen = await look();
    if (!seen.unsure || left <= 1) return seen;
    await wait(pause);
  }
}

/** Whether tmux may still run a program for this session. 'gone' only if that is certain. */
export async function tmuxProgramState(sessionId: string, look: () => Promise<TmuxLook> = () => lookUntilSure(3, lookForTmuxPrograms, undefined, 500)): Promise<ProgramState> {
  const seen = await look();
  return seen.here.has(sessionId) ? 'there' : seen.unsure || seen.elsewhere.has(sessionId) ? 'unknown' : 'gone';
}

/** Session ids of all live ftown-* sessions on the dedicated socket. */
export function listFtownTmuxSessions(): string[] {
  try {
    const output = execFileSync(
      'tmux',
      ['-L', TMUX_SOCKET_NAME, 'list-sessions', '-F', '#{session_name}'],
      { encoding: 'utf8' },
    );
    return output
      .split('\n')
      .filter((name) => name.startsWith(SESSION_PREFIX))
      .map((name) => name.slice(SESSION_PREFIX.length));
  } catch {
    return [];
  }
}

/** The call of tmux itself failed, as without the program or the right to run it. Then nothing was started, and there is nobody to ask. */
export const tmuxNotRun = (error: unknown): boolean => /^spawn\b/.test(String((error as { syscall?: unknown } | null)?.syscall ?? ''));

/** What tmux itself said, or its code. If tmux was not called at all, as without space for the files of the start, the fault speaks for itself. */
export function tmuxRefusal(error: unknown): string {
  const { stderr, code, cmd } = (error ?? {}) as { stderr?: unknown; code?: unknown; cmd?: unknown };
  if (cmd === undefined) return error instanceof Error ? error.message : String(error);
  if (tmuxNotRun(error) && (code === 'ENOENT' || code === 'EACCES')) return code === 'ENOENT' ? 'tmux is missing' : 'no permission to run tmux';
  return String(stderr ?? '').trim() || `tmux gave no reason${code === undefined || code === null ? '' : ` (${String(code)})`}`;
}

/**
 * After a start that tmux has refused. It can have refused only a part of it, and the program runs. So whatever is there is ended. True only if
 * it is certain that there is no program.
 */
export async function endRefusedStart(sessionId: string, state: (sessionId: string) => Promise<ProgramState> = tmuxProgramState): Promise<boolean> {
  await killTmuxSession(sessionId);
  return await state(sessionId) === 'gone';
}

export async function killTmuxSession(sessionId: string): Promise<boolean> {
  invalidateTmuxSessionCache(sessionId);
  try {
    await execFileAsync('tmux', [
      '-L', TMUX_SOCKET_NAME,
      'kill-session',
      '-t', `=${tmuxSessionName(sessionId)}`,
    ]);
    return true;
  } catch {
    return false;
  }
}
