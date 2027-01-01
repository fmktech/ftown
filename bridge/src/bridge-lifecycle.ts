import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from './home.js';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { pendingRestart } from './bridge-restart.js';
import { resolveFtownHome, startupDataDir } from './ftown-home.js';
import { assertUpdateReservationAllowed } from './update-handoff.js';

function locations(args: string[]) {
  const dataDir = startupDataDir(args);
  const home = resolveFtownHome(dataDir);
  return { dataDir, home, pointerPath: join(home, 'bridge.json'), logPath: join(home, 'logs', 'bridge.log') };
}

type Locations = ReturnType<typeof locations>;

function pointer({ dataDir, pointerPath }: Locations) {
  try {
    const stat = lstatSync(pointerPath);
    if (!stat.isFile() || stat.size > 64_000 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) return;
    const value = JSON.parse(readFileSync(pointerPath, 'utf8'));
    if (value.dataDir === dataDir && typeof value.token === 'string' && /^[a-f0-9]{64}$/.test(value.token) &&
        Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 && Number.isSafeInteger(value.pid) && value.pid > 0)
      return value as { port: number; token: string; pid: number };
  } catch { /* Missing or incomplete pointer. */ }
}

/** For a request that is not repeated: a healthy bridge on a busy computer can need more than a second to answer. */
const ANSWER_MS = 10_000;
const STARTING_MS = 5_000;

async function lifecycle(target: NonNullable<ReturnType<typeof pointer>>, method: 'GET' | 'POST', body?: object, timeout = 1_000) {
  return fetch(`http://127.0.0.1:${target.port}/api/bridge/process`, {
    method, redirect: 'error', headers: { Authorization: `Bearer ${target.token}` }, signal: AbortSignal.timeout(timeout),
    ...(body && { body: JSON.stringify(body) }),
  }).catch(() => undefined);
}

/** The state of the bridge, asked patiently: a bridge that is still starting answers 426, like one that is too old to know this address. */
async function askState(target: NonNullable<ReturnType<typeof pointer>>, startingMs: number) {
  const ask = () => lifecycle(target, 'GET', undefined, ANSWER_MS);
  let response = await ask();
  for (const until = Date.now() + startingMs; response?.status === 426 && Date.now() < until; response = await ask()) await delay(100);
  return response;
}

async function running(target: NonNullable<ReturnType<typeof pointer>>, given?: Promise<Response | undefined>) {
  const response = await (given ?? lifecycle(target, 'GET'));
  if (!response?.ok) return;
  const state = await response.json().catch(() => undefined);
  if (state?.pid === target.pid && typeof state.ready === 'boolean') return state as { pid: number; ready: boolean; version?: string; restart?: boolean };
}

/** A bridge whose workspace lease is over runs, but no other computer can reach it. Says so, or nothing when that is not known. */
async function expiredAccess(dataDir: string): Promise<string | undefined> {
  try {
    const roster = (await import('./workspace/authority.js')).readWorkspace(dataDir);
    if (roster && roster.leaseUntil <= Date.now())
      return `Other computers cannot reach it: its workspace access ended on ${new Date(roster.leaseUntil).toLocaleString()} while it was away. ` +
        'It renews this by itself as soon as one of your other computers answers.';
  } catch { /* The bridge itself reports a workspace that cannot be read. */ }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

/** When this process was started, as the system writes it. `null`: it has ended, even if its parent has not asked for it yet. */
function startOf(pid: number): string | null | undefined {
  if (!alive(pid)) return null;
  try {
    if (process.platform === 'linux') {
      const [state, ...fields] = readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ');
      return state === 'Z' || state === 'X' ? null : fields[18];
    }
    const [state, ...start] = execFileSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)],
      { env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/);
    return state!.startsWith('Z') ? null : start.join(' ');
  } catch { return alive(pid) ? undefined : null; }
}

/** The process with this start is gone: ended, or its number belongs to another program now. */
export function hasEnded(start: string | null | undefined, now: string | null | undefined): boolean {
  return now === null || (!!now && !!start && now !== start);
}

function assertNoRestart(paths: Locations): void {
  const pid = pendingRestart(paths.home);
  if (pid) throw new Error(`A restart is in progress; the next bridge has PID ${pid}. Try again when it is ready. ` +
    `If it never is, run kill ${pid}, then ftown start with your usual options. See ${paths.logPath}`);
}

export function openLog(file: string) {
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('Unsafe bridge log directory');
  const fd = openSync(file, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const stat = fstatSync(fd);
  if (stat.isFile() && (!process.getuid || (stat.uid === process.getuid() && !(stat.mode & 0o077)))) return fd;
  closeSync(fd);
  throw new Error('Bridge log must be a private regular file');
}

export async function runBridgeStart(argv: string[], launch: (args: string[]) => Promise<number>, explicit: boolean, start = spawn): Promise<number> {
  const args = argv.filter(arg => arg !== '--foreground' && arg !== '--background');
  const foreground = argv.includes('--foreground');
  const background = argv.includes('--background');
  if (foreground && background) throw new Error('Use either --foreground or --background');
  if (args.includes('--help') || args.includes('-h')) {
    const result = await launch(args);
    console.log('  --foreground   Keep the bridge attached to this terminal\n  --background   Write bridge output to its logs/bridge.log');
    return result;
  }
  if (foreground || args.includes('--rotate-key') || process.env.FTOWN_UPDATE_CONTEXT ||
      (!background && (!explicit || args.includes('--local') || args.includes('--solo')))) return launch(args);
  if (process.platform === 'win32') throw new Error('Use ftown start --foreground on Windows');

  const paths = locations(args);
  assertNoRestart(paths);
  const existing = pointer(paths);
  if (existing && await running(existing, askState(existing, STARTING_MS))) {
    console.log(`Bridge already running (PID ${existing.pid}).`);
    const expired = await expiredAccess(paths.dataDir);
    if (expired) console.log(expired);
    const option = args.filter(arg => arg === '--allow-updates' || arg === '--no-allow-updates').at(-1);
    if (option) console.log(`${option} was not applied. To apply it, run ftown restart ${option}.`);
    return 0;
  }
  const fd = openLog(paths.logPath);
  let startupError: unknown;
  const entry = fileURLToPath(new URL('./ftown-cli.js', import.meta.url));
  const child = (() => {
    try {
      return start(process.execPath, [entry, 'start', '--foreground', ...args], {
        detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, FTOWN_BACKGROUND_BRIDGE: '1' },
      });
    } finally { closeSync(fd); }
  })();
  child.once('error', error => { startupError = error; });
  const deadline = Date.now() + 60_000;
  while (!startupError && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    const current = pointer(paths);
    if (current && current.pid === child.pid && (await running(current))?.ready) {
      child.unref();
      console.log(`Bridge running (PID ${child.pid}). Logs: ${paths.logPath}`);
      return 0;
    }
    await delay(100);
  }
  if (!startupError && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  child.unref();
  throw new Error(`Bridge did not become ready. See ${paths.logPath}`);
}

export async function stopBridge(args: string[], waitMs = 30_000): Promise<number> {
  if (args.some(arg => arg === '--help' || arg === '-h')) {
    console.log('Usage: ftown stop [--data-dir <path>]');
    return 0;
  }
  if (!(args.length === 0 || (args.length === 2 && args[0] === '--data-dir' && args[1] && !args[1].startsWith('--')) ||
      (args.length === 1 && args[0].startsWith('--data-dir=') && args[0].length > '--data-dir='.length))) {
    throw new Error('Usage: ftown stop [--data-dir <path>]');
  }
  assertUpdateReservationAllowed(homedir());
  const paths = locations(args);
  assertNoRestart(paths);
  const target = pointer(paths);
  if (!target) {
    console.log('Bridge is not running.');
    return 0;
  }
  const start = startOf(target.pid);
  const response = await lifecycle(target, 'POST', undefined, ANSWER_MS);
  if (!response) {
    if (!alive(target.pid)) {
      console.log('Bridge is not running.');
      return 0;
    }
    throw new Error('Bridge is not responding to the local stop request.');
  }
  if (!response.ok) {
    if (response?.status === 409) throw new Error('A bridge upgrade or restart is in progress. Stop again after it finishes.');
    throw new Error('This bridge does not support ftown stop. Stop it from its original terminal or service manager.');
  }
  const deadline = Date.now() + waitMs;
  // The bridge removes its entry before it has quite ended. An entry with another token is of a bridge that runs already.
  while (Date.now() < deadline) {
    const now = pointer(paths);
    if (now ? now.token !== target.token : hasEnded(start, startOf(target.pid))) {
      console.log('Bridge stopped.');
      return 0;
    }
    await delay(100);
  }
  if (!pointer(paths)) throw new Error(`The bridge has stopped its work, but its process (PID ${target.pid}) has not ended yet. See ${paths.logPath}`);
  throw new Error('Bridge has not finished stopping.');
}

const RESTART_USAGE = 'Usage: ftown restart [--allow-updates | --no-allow-updates] [--force] [--data-dir <path>]';

function restartOptions(args: string[]) {
  const start: string[] = [];
  let allowUpdates: boolean | undefined;
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--force') { force = true; continue; }
    if (arg === '--allow-updates' || arg === '--no-allow-updates') allowUpdates = arg === '--allow-updates';
    else if (arg === '--data-dir' && args[i + 1] && !args[i + 1].startsWith('--')) start.push(arg, args[++i]);
    else if (arg.startsWith('--data-dir=') && arg.length > '--data-dir='.length) start.push(arg);
    else throw new Error(`ftown restart does not accept ${arg}. To change other options, run ftown stop, then ftown start with the new options.\n${RESTART_USAGE}`);
  }
  const update = allowUpdates === undefined ? [] : [allowUpdates ? '--allow-updates' : '--no-allow-updates'];
  return { allowUpdates, force, start: [...start, ...update] };
}

/** The running bridge prepares its successor itself, so its options and environment never pass through this command. */
export async function restartBridge(argv: string[], launch: (args: string[]) => Promise<number>, deps = {
  start: spawn, startingMs: STARTING_MS, exitMs: 30_000, readyMs: 60_000,
}): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`${RESTART_USAGE}\n\nRestarts the background bridge with the options and environment it was started with.\n` +
      '  --allow-updates, --no-allow-updates   Change whether the bridge updates itself\n' +
      '  --force                               Restart even if that ends direct sessions (sessions in tmux keep running)');
    return 0;
  }
  const { allowUpdates, force, start } = restartOptions(argv);
  if (process.platform === 'win32') throw new Error('ftown restart does not support Windows. Restart the bridge from its terminal or service manager.');
  assertUpdateReservationAllowed(homedir());
  const paths = locations(start);
  assertNoRestart(paths);
  const target = pointer(paths);
  if (!target || !alive(target.pid)) return runBridgeStart(start, launch, true, deps.start);
  const probe = await askState(target, deps.startingMs);
  if (!probe) throw new Error(`The bridge (PID ${target.pid}) does not respond. If it is no longer running, use ftown start. See ${paths.logPath}`);
  if (!(await running(target, Promise.resolve(probe)))?.restart)
    throw new Error('The running bridge is older and cannot restart itself. This one time, run ftown stop and then ftown start. ' +
      'Give your start options again, and run it in a shell that has your settings. If the bridge has only just started, try again in a moment.');
  const response = await lifecycle(target, 'POST', { action: 'restart', allowUpdates, force: force || undefined }, 90_000);
  if (!response) throw new Error(`The bridge did not answer the restart request. See ${paths.logPath}`);
  const reply = await response.json().catch(() => undefined) as { pid?: unknown; error?: unknown } | undefined;
  if (response.status !== 202) throw new Error(typeof reply?.error === 'string' ? reply.error : 'The bridge refused the restart request.');
  const next = reply?.pid as number;

  let deadline = Date.now() + deps.exitMs;
  while (pointer(paths)?.token === target.token && alive(target.pid)) {
    if (Date.now() >= deadline) throw new Error(`The old bridge (PID ${target.pid}) has not stopped yet. The new one starts when it has. See ${paths.logPath}`);
    await delay(100);
  }
  deadline = Date.now() + deps.readyMs;
  while (alive(next)) {
    const current = pointer(paths);
    const state = current?.pid === next ? await running(current) : undefined;
    if (state?.ready) {
      console.log(`Bridge restarted (PID ${next}, version ${state.version ?? 'unknown'}). Logs: ${paths.logPath}`);
      return 0;
    }
    if (Date.now() >= deadline) throw new Error(`The new bridge (PID ${next}) is not ready yet. See ${paths.logPath}`);
    await delay(100);
  }
  throw new Error(`The new bridge stopped before it was ready, so no bridge is running now. Run ftown start with your usual options. See ${paths.logPath}`);
}
