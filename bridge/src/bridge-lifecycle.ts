import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveFtownHome, startupDataDir } from './ftown-home.js';
import { assertUpdateReservationAllowed } from './update-handoff.js';

function locations(args: string[]) {
  const dataDir = startupDataDir(args);
  const home = resolveFtownHome(dataDir);
  return { dataDir, pointerPath: join(home, 'bridge.json'), logPath: join(home, 'logs', 'bridge.log') };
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

async function lifecycle(target: NonNullable<ReturnType<typeof pointer>>, method: 'GET' | 'POST') {
  return fetch(`http://127.0.0.1:${target.port}/api/bridge/process`, {
    method, redirect: 'error', headers: { Authorization: `Bearer ${target.token}` }, signal: AbortSignal.timeout(1_000),
  }).catch(() => undefined);
}

async function running(target: NonNullable<ReturnType<typeof pointer>>) {
  const response = await lifecycle(target, 'GET');
  if (!response?.ok) return;
  const state = await response.json().catch(() => undefined);
  if (state?.pid === target.pid && typeof state.ready === 'boolean') return state as { pid: number; ready: boolean };
}

function openLog(file: string) {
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
  const existing = pointer(paths);
  if (existing && await running(existing)) {
    console.log(`Bridge already running (PID ${existing.pid}).`);
    const option = args.filter(arg => arg === '--allow-updates' || arg === '--no-allow-updates').at(-1);
    if (option) console.log(`${option} was not applied. Run ftown stop first, then start the bridge with it.`);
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

export async function stopBridge(args: string[]): Promise<number> {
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
  const target = pointer(paths);
  if (!target) {
    console.log('Bridge is not running.');
    return 0;
  }
  const response = await lifecycle(target, 'POST');
  if (!response) {
    try { process.kill(target.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        console.log('Bridge is not running.');
        return 0;
      }
    }
    throw new Error('Bridge is not responding to the local stop request.');
  }
  if (!response.ok) {
    if (response?.status === 409) throw new Error('A bridge upgrade is in progress. Stop again after the upgrade finishes.');
    throw new Error('This bridge does not support ftown stop. Stop it from its original terminal or service manager.');
  }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (pointer(paths)?.token !== target.token) {
      console.log('Bridge stopped.');
      return 0;
    }
    await delay(100);
  }
  throw new Error('Bridge has not finished stopping.');
}
