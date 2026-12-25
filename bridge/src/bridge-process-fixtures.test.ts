import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isTmuxAvailable } from './tmux.js';
import { endsWithTest } from '../../scripts/test-env/with-test.mjs';

// Real bridges in a temporary home with their own tmux socket. They run the built package, like an installed ftown.
export const built = fileURLToPath(new URL('../dist/ftown-cli.js', import.meta.url));
export const skip = process.platform === 'win32' ? 'POSIX only'
  : process.env.CI !== 'true' && !(existsSync(built) && isTmuxAvailable()) ? 'needs npm run build and tmux' : false;
export const SECRET = 'restart-test-provider-key', PROXY = 'http://user:restart-test-password@127.0.0.1:9';
export const LOCAL = ['--local', '--no-update', '--api-url', 'http://127.0.0.1'];

export interface Pointer { pid: number; port: number; token: string; dataDir: string; endpoint: { id: string } }
export interface Result { code: number; output: string }

export function executable(name: string): string | undefined {
  return (process.env.PATH ?? '').split(delimiter).map(directory => join(directory, name)).find(path => existsSync(path));
}

export async function installation(t: TestContext, owner = process.pid) {
  // A short path: tmux sockets have a length limit.
  const root = realpathSync(mkdtempSync('/tmp/ftown-restart-')), home = join(root, 'home'), bin = join(root, 'bin'), ftown = join(home, '.ftown');
  for (const directory of [home, bin, join(root, 'tmux')]) mkdirSync(directory);
  symlinkSync(process.execPath, join(bin, 'node'));
  for (const name of ['sh', 'bash', 'ps', 'systemctl']) { const path = executable(name); if (path) symlinkSync(path, join(bin, name)); }
  // Every bridge process notes its options and a digest of its settings, so that the test itself writes no secret.
  const starts = join(root, 'starts');
  writeFileSync(join(root, 'note.mjs'), `
    import { appendFileSync, readFileSync } from 'node:fs'; import { createHash } from 'node:crypto';
    const recorded = () => { try { const record = JSON.parse(readFileSync(${JSON.stringify(join(ftown, 'bridge-restart.json'))}, 'utf8')); return record.pid === process.pid && Object.keys(record); } catch { return false; } };
    if (process.argv[2] === 'start' && process.argv[3] === '--foreground') appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ pid: process.pid, entry: process.argv[1], recorded: recorded(), args: process.argv.slice(3),
      settings: createHash('sha256').update([process.env.ZAI_API_KEY, process.env.HTTPS_PROXY, process.env.FTOWN_PEER_FORWARD, process.env.FTOWN_PORT_FORWARD].join()).digest('hex') }) + '\\n');`);
  const env = { HOME: home, USERPROFILE: home, PATH: bin, SHELL: '/bin/sh', TERM: 'xterm-256color', TMUX_TMPDIR: join(root, 'tmux'), FTOWN_NO_AUTO_UPDATE: '1', NODE_OPTIONS: endsWithTest(owner) };
  const settings = { ZAI_API_KEY: SECRET, HTTPS_PROXY: PROXY, FTOWN_PEER_FORWARD: '0', FTOWN_PORT_FORWARD: '0', NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${join(root, 'note.mjs')}` };
  const installed = join(ftown, 'cli', 'dist', 'ftown-cli.js');
  const cli = (args: string[], more: NodeJS.ProcessEnv = {}, entry = args[0] === 'start' ? installed : built) => new Promise<Result>(resolve => {
    execFile(process.execPath, [entry, ...args], { cwd: root, env: { ...env, ...more }, timeout: 90_000 },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, output: stdout + stderr }));
  });
  const pointer = (): Pointer | undefined => { try { return JSON.parse(readFileSync(join(ftown, 'bridge.json'), 'utf8')); } catch { return undefined; } };
  const log = () => readFileSync(join(ftown, 'logs', 'bridge.log'), 'utf8');
  const process_ = (current: Pointer, init: RequestInit = {}) => fetch(`http://127.0.0.1:${current.port}/api/bridge/process`,
    { ...init, headers: { Authorization: `Bearer ${current.token}` } });
  const until = async <T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> => {
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await delay(50)) { const result = await check(); if (result) return result; }
    throw new Error(`${what}\n${existsSync(join(ftown, 'logs', 'bridge.log')) ? log().slice(-4_000) : ''}`);
  };
  /** The sessions of the running bridge are attached again, so a restart is allowed. */
  const settled = () => until('sessions restored', () => (log().match(/Session resurrection finished/g)?.length ?? 0) >= (log().match(/Listening on port/g)?.length ?? 0));
  /** The bridges of this home that still run. Their command line names this home's own files, or, for one started from the built package, bridge.json its PID. */
  const bridges = () => execFileSync('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\n').flatMap(line => {
    const pid = Number.parseInt(line, 10);
    return line.includes(installed) || (line.includes(built) && pid === pointer()?.pid) ? [pid] : [];
  });
  t.after(async () => {
    const running = bridges();
    // A failed test can end in the middle of a restart, when `ftown stop` refuses, or before the bridge has written bridge.json.
    if (!pointer() || (await cli(['stop'])).code !== 0) await until('bridge killed', () => {
      const left = bridges();
      for (const pid of left) { running.push(pid); try { process.kill(pid, 'SIGKILL'); } catch { /* It has just ended. */ } }
      return !left.length;
    });
    await until('bridge ended', () => !running.some(alive));
    try { execFileSync('tmux', ['-L', 'ftown', 'kill-server'], { env: { ...process.env, TMUX_TMPDIR: env.TMUX_TMPDIR }, stdio: 'ignore' }); } catch { /* No tmux session. */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const setup = await cli(['setup']);
  assert.equal(setup.code, 0, setup.output);
  return { root, bin, ftown, installed, env, settings, cli, pointer, log, until, settled, request: process_, bridges,
    starts: () => readFileSync(starts, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { pid: number; entry: string; recorded: string[] | false; args: string[]; settings: string }) };
}

export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
