import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from './home.js';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { supportsNode } from './node-version.js';
import { assertSetupStartable, setupHint } from './setup-state.js';

export interface RestartOptions { allowUpdates?: boolean; force?: boolean }
export interface ProcessReply { status: number; body: Record<string, unknown> }

/** The body of POST /api/bridge/process: empty stops the bridge, `action: 'restart'` restarts it, and anything else is undefined. */
export function parseProcessRequest(raw: string): { action: 'stop' } | { action: 'restart' } & RestartOptions | undefined {
  if (!raw) return { action: 'stop' };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return; }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  const { action, allowUpdates, force, ...unknown } = value as Record<string, unknown>;
  const flag = (option: unknown): option is boolean | undefined => option === undefined || typeof option === 'boolean';
  if (action !== 'restart' || Object.keys(unknown).length || !flag(allowUpdates) || !flag(force)) return;
  return { action, allowUpdates, force };
}

/**
 * What the successor's process runs until the bridge that spawned it has exited; then it turns into the new bridge and keeps
 * its PID. Its parent changes only when that bridge is gone, so a reused PID cannot mislead it. The code travels as an
 * argument because the files on disk may already belong to another version.
 */
const WAIT_THEN_START = `
const [old, ...args] = process.argv.slice(1);
const wait = () => process.ppid === Number(old) ? setTimeout(wait, 50) : process.execve(process.execPath, [process.execPath, ...args], process.env);
wait();`;

/** Resolves with the PID of the next bridge once its process exists; it starts when this process has exited. */
export async function spawnSuccessor(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<number> {
  const child = spawn(process.execPath, ['--no-warnings', '-e', WAIT_THEN_START, '--', String(process.pid), ...args],
    { cwd, env, detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
  return child.pid!;
}

const KEEPS_RUNNING = 'This bridge keeps running.';

/**
 * The installed CLI, which the next bridge runs whatever this one was started from. Everything that can stop it from starting
 * is checked here, with the same Node, because afterwards no bridge would be left. Throws an error that tells the user what to do.
 */
export async function installedEntry(env: NodeJS.ProcessEnv, node = process.execPath): Promise<string> {
  const root = join(homedir(), '.ftown', 'cli'), entry = join(root, 'dist', 'ftown-cli.js');
  let version: unknown, engine: unknown;
  try { ({ version, engines: { node: engine } } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: unknown; engines: { node: unknown } }); }
  catch { /* Reported below. */ }
  if (typeof version !== 'string' || typeof engine !== 'string') throw new Error(`No usable ftown is installed in ${root}. Run: npx ftown setup --repair. ${KEEPS_RUNNING}`);
  try { assertSetupStartable(version); }
  catch (error) { throw new Error(`${(error as Error).message}. ${KEEPS_RUNNING}`); }
  const run = (...args: string[]) => promisify(execFile)(node, args, { env, timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
  const otherNode = `Run ftown stop, then ftown start with your usual options, in a shell with Node.js ${engine}. ${KEEPS_RUNNING}`;
  // Asked again because an upgrade can replace or remove the file that this bridge was started from.
  const current = await run('--version').then(({ stdout }) => stdout.trim(), () => undefined);
  if (!current) throw new Error(`The Node.js that runs this bridge is gone (${node}). ${otherNode}`);
  if (!supportsNode(engine, current)) throw new Error(`The installed ftown ${version} needs Node.js ${engine}, and this bridge runs on ${current}. ${otherNode}`);
  try { await run(entry, 'start', '--help'); }
  catch (error) {
    console.error('[Bridge] The installed ftown does not load:', error instanceof Error ? error.message.slice(0, 4_000) : error);
    throw new Error(`The installed ftown ${version} does not load; the bridge log has the error. Run: ${setupHint(version)} --repair. ${KEEPS_RUNNING}`);
  }
  return entry;
}

const RESTART_FILE = 'bridge-restart.json';

/** Tells `ftown start`, `stop` and `restart` about the next bridge while none answers. Holds no option and no secret. */
export function recordRestart(home: string, pid: number): void {
  const path = join(home, RESTART_FILE);
  try {
    rmSync(path, { force: true });
    writeFileSync(path, JSON.stringify({ pid, startedAt: Date.now() }), { mode: 0o600, flag: 'wx' });
  } catch (error) { console.error('[Bridge] Could not record the restart:', error); }
}

export function clearRestart(home: string): void { rmSync(join(home, RESTART_FILE), { force: true }); }

/** The PID of a bridge that is about to run. A file left behind never counts: its process must still be the one that was recorded. */
export function pendingRestart(home: string): number | undefined {
  const path = join(home, RESTART_FILE);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1_000 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) return;
    const { pid, startedAt } = JSON.parse(readFileSync(path, 'utf8')) as { pid: number; startedAt: number };
    if (!Number.isSafeInteger(pid) || pid < 2) return;
    const found = /^(\S+)\s+(.+)$/.exec(execFileSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)],
      { env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    // Another process with this PID started at another time, for example after a reboot. A zombie has ended.
    if (found && !found[1].startsWith('Z') && Math.abs(Date.parse(`${found[2]} UTC`) - startedAt) <= 5_000) return pid;
  } catch { /* No restart, or no way to tell: never hold up a start. */ }
}

export interface BridgeRestartDeps {
  /** Started by `ftown start` in the background, so this process may replace itself. */
  background: boolean;
  /** The arguments after the entry file. */
  argv: readonly string[];
  /** The environment this bridge was started with. */
  env: NodeJS.ProcessEnv;
  dataDir: string;
  /** Why the bridge cannot restart now, even with `force`. */
  blocked(): string | undefined;
  /** Sessions that end with this process, and whether every other session can be detached safely. */
  sessions(): Promise<{ direct: number; settled: boolean }>;
  /** Notes the PID of the next bridge for the time when none answers. */
  record(pid: number): void;
  /** Starts the graceful shutdown. */
  stop(): void;
  platform?: NodeJS.Platform;
  entry?: typeof installedEntry;
  successor?: typeof spawnSuccessor;
}

/** Restarts a background bridge with its own options and environment, which never leave this process and its successor. */
export class BridgeRestart {
  private running = false;
  constructor(private readonly deps: BridgeRestartDeps) {}

  /** A restart was accepted or is being checked. */
  get pending(): boolean { return this.running; }

  async request({ allowUpdates, force }: RestartOptions): Promise<ProcessReply> {
    const refuse = (error: string): ProcessReply => ({ status: 409, body: { error } });
    if (this.running) return refuse('A restart is already in progress.');
    if ((this.deps.platform ?? process.platform) === 'win32') return refuse('ftown restart does not support Windows. Restart the bridge from its terminal or service manager.');
    const [command, ...given] = this.deps.argv;
    if (!this.deps.background || command !== 'start') return refuse('This bridge runs in the foreground. Restart it from its terminal or service manager.');
    let blocked = this.deps.blocked();
    if (blocked) return refuse(blocked);
    this.running = true;
    let accepted = false;
    try {
      let entry: string;
      try { entry = await (this.deps.entry ?? installedEntry)(this.deps.env); }
      catch (error) { return refuse((error as Error).message); }
      if (!force) {
        const { direct, settled } = await this.deps.sessions();
        if (direct) return refuse(`${direct === 1 ? '1 direct session is' : `${direct} direct sessions are`} running and would end. ` +
          'Sessions in tmux keep running. To restart anyway, add --force.');
        if (!settled) return refuse('A session is being restored, started or stopped. Try again in a moment. To restart anyway, add --force.');
      }
      blocked = this.deps.blocked();
      if (blocked) return refuse(blocked);
      const args = [entry, 'start', '--foreground', ...given.filter(arg => arg !== '--foreground' && arg !== '--background')];
      if (allowUpdates !== undefined) args.push(allowUpdates ? '--allow-updates' : '--no-allow-updates');
      let cwd = process.cwd();
      if (!existsSync(cwd)) { cwd = homedir(); args.push('--data-dir', this.deps.dataDir); }
      let pid: number;
      try { pid = await (this.deps.successor ?? spawnSuccessor)(args, this.deps.env, cwd); }
      catch (error) {
        console.error('[Bridge] Could not start the next bridge:', error);
        return { status: 500, body: { error: `The next bridge could not be started. ${KEEPS_RUNNING}` } };
      }
      accepted = true;
      console.log(`[Bridge] Restarting; the next bridge has PID ${pid}`);
      this.deps.record(pid);
      this.deps.stop();
      return { status: 202, body: { pid } };
    } finally { this.running = accepted; }
  }
}
