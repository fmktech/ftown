import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { startedByUpdate } from './update-handoff.js';

export interface Launch { background: boolean; terminal: boolean; pid: number; ppid: number; platform: NodeJS.Platform; cgroup: string; show(user: boolean, unit: string): Promise<string> }

/** The unit of a cgroup, when it is a service: terminals and logins are in a scope. */
export function serviceOf(cgroup: string): { unit: string; user: boolean } | null {
  const path = cgroup.trim().split('\n').map(line => line.split(':').slice(2).join(':')).find(line => /\.(service|scope)(\/|$)/.test(line));
  const unit = path?.split('/').filter(part => /\.(service|scope)$/.test(part)).at(-1);
  return unit?.endsWith('.service') ? { unit, user: /\/user@\d+\.service\//.test(path!) } : null;
}

/**
 * Whether something runs this bridge that ends the helper of an update together with it, or starts a second bridge meanwhile. There are
 * too many of those to know them all, so it is the other way round: a bridge in the background or at a terminal has none. A unit can
 * hold one of these too: then its main process is this one.
 */
export async function isManaged(launch: Launch): Promise<boolean> {
  if (launch.pid === 1 || !(launch.background || (launch.terminal && launch.ppid !== 1))) return true;
  const service = launch.platform === 'linux' ? serviceOf(launch.cgroup) : null;
  if (!service) return false;
  // Nobody answers: that is no proof that there is none.
  const answer = await launch.show(service.user, service.unit).catch(() => null);
  const state: Partial<Record<string, string>> = Object.fromEntries((answer ?? '').trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  // While a unit starts it does not know its main process yet.
  return !state.MainPID || state.ActiveState !== 'active' || Number(state.MainPID) === launch.pid;
}

export function thisLaunch(env: NodeJS.ProcessEnv = process.env, byUpdate = startedByUpdate()): Launch {
  // One that the helper of an update started has no terminal any more, but nobody manages it either: otherwise there was no update.
  return { background: env.FTOWN_BACKGROUND_BRIDGE === '1' || env.FTOWN_STARTED_BY_UPDATE === '1' || byUpdate, terminal: process.stdin.isTTY === true || process.stdout.isTTY === true, pid: process.pid, ppid: process.ppid, platform: process.platform,
    cgroup: (() => { try { return readFileSync('/proc/self/cgroup', 'utf8'); } catch { return ''; } })(),
    show: async (user, unit) => (await promisify(execFile)('systemctl', [...user ? ['--user'] : [], 'show', '-p', 'MainPID', '-p', 'ActiveState', unit],
      { timeout: 5_000, env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}` } })).stdout };
}

/** Asked again before every answer about updates, because a unit can still be starting; until the first answer there is one. */
export class ServiceManager {
  managed = true;
  constructor(private readonly launch: Launch) {}
  async refresh(): Promise<void> { this.managed = await isManaged(this.launch); }
}

/** For the list of computers. */
export const managedNotice = (version: string | null): string | null => version === null ? null
  : `ftown ${version} is available. A service manager runs this bridge, so it does not update itself. Run: npx ftown@${version} setup, then restart the service.`;
