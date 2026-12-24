import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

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

export interface BridgeRestartDeps {
  /** Started by `ftown start` in the background, so this process may replace itself. */
  background: boolean;
  /** The command line without node: the entry file, then its arguments. */
  argv: readonly string[];
  /** The environment this bridge was started with. */
  env: NodeJS.ProcessEnv;
  dataDir: string;
  /** Why the bridge cannot restart now, even with `force`. */
  blocked(): string | undefined;
  /** Sessions that end with this process, and whether every other session can be detached safely. */
  sessions(): Promise<{ direct: number; settled: boolean }>;
  /** Starts the graceful shutdown. */
  stop(): void;
  platform?: NodeJS.Platform;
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
    const [entry, command, ...given] = this.deps.argv;
    if (!this.deps.background || command !== 'start') return refuse('This bridge runs in the foreground. Restart it from its terminal or service manager.');
    this.running = true;
    let accepted = false;
    try {
      if (!force) {
        const { direct, settled } = await this.deps.sessions();
        if (direct) return refuse(`${direct === 1 ? '1 direct session is' : `${direct} direct sessions are`} running and would end. ` +
          'Sessions in tmux keep running. To restart anyway, add --force.');
        if (!settled) return refuse('A session is being restored, started or stopped. Try again in a moment. To restart anyway, add --force.');
      }
      const blocked = this.deps.blocked();
      if (blocked) return refuse(blocked);
      if (!existsSync(entry)) return refuse(`${entry} is missing. Run ftown setup --repair, then restart. The bridge keeps running.`);
      const args = [entry, 'start', '--foreground', ...given.filter(arg => arg !== '--foreground' && arg !== '--background')];
      if (allowUpdates !== undefined) args.push(allowUpdates ? '--allow-updates' : '--no-allow-updates');
      let cwd = process.cwd();
      if (!existsSync(cwd)) { cwd = homedir(); args.push('--data-dir', this.deps.dataDir); }
      let pid: number;
      try { pid = await (this.deps.successor ?? spawnSuccessor)(args, this.deps.env, cwd); }
      catch (error) {
        console.error('[Bridge] Could not start the next bridge:', error);
        return { status: 500, body: { error: 'The next bridge could not be started. This bridge keeps running.' } };
      }
      accepted = true;
      console.log(`[Bridge] Restarting; the next bridge has PID ${pid}`);
      this.deps.stop();
      return { status: 202, body: { pid } };
    } finally { this.running = accepted; }
  }
}
