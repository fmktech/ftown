import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { CLOSE_FOLDER, startedByUpdate } from './update-handoff.js';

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

/**
 * How to restart the unit that runs this bridge, for a person to copy, or null. Only when its main process is this one or has started
 * it: a bridge that something else in a service started, a job of cron for example, is in a unit that has nothing to do with it.
 */
export async function restartCommand(launch: Launch): Promise<string | null> {
  const service = launch.platform === 'linux' ? serviceOf(launch.cgroup) : null;
  // It becomes part of a command: nothing that a shell or systemctl could take for something else.
  const name = /^([A-Za-z0-9][A-Za-z0-9.@_-]{0,199})\.service$/.exec(service?.unit ?? '')?.[1];
  if (!service || !name || name.startsWith('user@')) return null;
  const answer = await launch.show(service.user, service.unit).catch(() => ''), main = Number(/^MainPID=(\d+)$/m.exec(answer)?.[1]);
  if (!/^ActiveState=active$/m.test(answer) || ![launch.pid, launch.ppid].includes(main)) return null;
  return `${service.user ? 'systemctl --user' : 'sudo systemctl'} restart ${name.includes('.') ? service.unit : name}`;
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
  restart: string | null = null;
  constructor(private readonly launch: Launch) {}
  async refresh(): Promise<void> {
    const managed = await isManaged(this.launch), restart = managed ? await restartCommand(this.launch) : null;
    [this.managed, this.restart] = [managed, restart];
  }
}

/** For the list of computers. */
export const openFolderNotice = (version: string | null): string | null => version === null ? null
  : `ftown ${version} is available. It does not update itself here, because other users of this computer can change ~/.ftown. Run: ${CLOSE_FOLDER}`;
export const managedNotice = (version: string | null, restart: string | null = null): string | null => version === null ? null
  : `ftown ${version} is available. It does not update itself here, because a service manager runs it or it has no terminal. Run: npx ftown@${version} setup, then ${restart ?? 'restart ftown or its service'}.`;
