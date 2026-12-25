import { randomBytes, randomUUID } from 'node:crypto';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PreparedHandoff, PreparedRelease, RestartDescriptor, UpdateReceipt, UpdateReservation, UpdateRestartContext } from './update-runtime-contract.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN = /^[a-f0-9]{64}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PROOF_MS = 15_000;
export class UpdateHandoffUncertainError extends Error {
  readonly code = 'handoff_uncertain' as const;
  constructor() { super('Cannot prove update helper exited'); }
}
interface Lock { schema: 1; operationId: string; ownerPid: number; token: string }
interface Context extends UpdateRestartContext { token: string; helperPid: number; home: string; jobDir: string }
function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const s = lstatSync(path);
  if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077) || (process.getuid && s.uid !== process.getuid()) || realpathSync(path) !== resolve(path)) throw new Error('Unsafe update directory');
}
/** What a start and a setup ask of ~/.ftown: a real folder of this user. The home may be reached through a link. */
function assertOwnDir(path: string): void {
  const s = lstatSync(path);
  if (!s.isDirectory() || s.isSymbolicLink() || (process.getuid && s.uid !== process.getuid())) throw new Error('Unsafe update directory');
}
/** The one command that corrects it; nobody but the user changes the rights. */
export const CLOSE_FOLDER = 'chmod 700 ~/.ftown';
const OPEN_FOLDER = `Other users of this computer can change ~/.ftown. Run: ${CLOSE_FOLDER}`;
/** Whether others may write to ~/.ftown, where the program lies. That they may read it is fine: what is private there has rights of its own. */
export function isFolderOpen(home: string): boolean {
  try { return process.platform !== 'win32' && (lstatSync(join(realpathSync(home), '.ftown')).mode & 0o022) !== 0; } catch { return false; }
}
/** What an update asks of ~/.ftown. */
function assertUpdateDir(path: string): void {
  assertOwnDir(path);
  if (isFolderOpen(dirname(path))) throw new Error(OPEN_FOLDER);
}
function privateRead(path: string): unknown {
  const s = lstatSync(path);
  if (!s.isFile() || s.isSymbolicLink() || (s.mode & 0o077) || (process.getuid && s.uid !== process.getuid()) || s.size > 65_536) throw new Error('Unsafe update file');
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}
function atomic(path: string, value: unknown, assertDir = privateDir): void {
  const dir = dirname(path); assertDir(dir);
  if (existsSync(path)) privateRead(path);
  const tmp = join(dir, `.update-${randomUUID()}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); closeSync(fd); renameSync(tmp, path); }
  catch (e) { try { closeSync(fd); } catch {} try { unlinkSync(tmp); } catch {} throw e; }
}
function parseLock(value: unknown): Lock {
  const v = value as Partial<Lock> | null;
  if (!v || v.schema !== 1 || typeof v.operationId !== 'string' || !UUID.test(v.operationId) || !Number.isSafeInteger(v.ownerPid) || v.ownerPid! < 1 || typeof v.token !== 'string' || !TOKEN.test(v.token)) throw new Error('Invalid update reservation');
  return v as Lock;
}
function lockPath(home: string): string { return join(home, '.ftown', 'update-reservation.json'); }
function checkHome(home: string): void {
  if (!home || resolve(home) !== home || realpathSync(home) !== home) throw new Error('Invalid update home');
  mkdirSync(join(home, '.ftown'), { recursive: true, mode: 0o700 }); assertUpdateDir(join(home, '.ftown'));
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false; throw new Error('Cannot verify update owner'); }
}
function withLockGuard<T>(home: string, action: () => T): T {
  const parent = join(home, '.ftown'); const guard = join(parent, 'update-reservation.guard');
  const token = randomBytes(16).toString('hex'); const marker = `owner-${process.pid}-${token}.json`;
  const candidate = join(parent, `.update-guard-${process.pid}-${token}`);
  mkdirSync(candidate, { mode: 0o700 });
  writeFileSync(join(candidate, marker), JSON.stringify({ pid: process.pid, token }), { mode: 0o600, flag: 'wx' });
  let acquired = false;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        try { lstatSync(guard); const exists = new Error('guard exists') as NodeJS.ErrnoException; exists.code = 'EEXIST'; throw exists; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        renameSync(candidate, guard); acquired = true; break;
      }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        const stat = lstatSync(guard);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unknown update guard owner');
        const entries = readdirSync(guard);
        const match = entries.length === 1 ? /^owner-(\d+)-([a-f0-9]{32})\.json$/.exec(entries[0]) : null;
        if (!match) throw new Error('Unknown update guard owner');
        const item = privateRead(join(guard, entries[0])) as { pid?: number; token?: string };
        const pid = Number(match[1]);
        if (!Number.isSafeInteger(pid) || pid < 1 || item.pid !== pid || item.token !== match[2]) throw new Error('Unknown update guard owner');
        if (alive(pid)) throw new Error('Update reservation changing');
        try { unlinkSync(join(guard, entries[0])); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
        try { rmdirSync(guard); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; }
      }
    }
    if (!acquired) throw new Error('Update guard changed');
    return action();
  } finally {
    if (acquired) {
      try { unlinkSync(join(guard, marker)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      try { rmdirSync(guard); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; }
    } else rmSync(candidate, { recursive: true, force: true });
  }
}
function readLock(home: string): Lock | null {
  const p = lockPath(home); try { return parseLock(privateRead(p)); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}
function parseContext(value: unknown): Context {
  const c = value as Partial<Context> | null;
  if (!c || c.protocol !== 1 || typeof c.operationId !== 'string' || !UUID.test(c.operationId)
    || typeof c.targetVersion !== 'string' || !VERSION.test(c.targetVersion) || typeof c.token !== 'string' || !TOKEN.test(c.token)
    || !Number.isSafeInteger(c.helperPid) || c.helperPid! < 1 || typeof c.home !== 'string' || typeof c.jobDir !== 'string'
    || ![c.bridgeId,c.ownerId,c.endpointId].every(x => typeof x === 'string' && x.length > 0 && x.length <= 256)) throw new Error('Invalid update context');
  if (resolve(c.home) !== c.home || c.jobDir !== join(c.home, '.ftown', 'updates', c.operationId)) throw new Error('Invalid update context');
  return c as Context;
}
/**
 * The version that an update is installing, from before the old bridge ends until the new one is ready: so also one that failed. A file
 * of its own, because the receipt is the one of the last attempt, whatever came of it.
 */
export interface UpdateAttempt { schema: 1; version: string; from: string; at: string; /** With nobody at a terminal. */ starts?: number }
const attemptPath = (home: string) => join(home, '.ftown', 'update-attempt.json');
export function readAttempt(home: string): UpdateAttempt | null | 'unreadable' {
  try {
    const value = privateRead(attemptPath(home)) as Partial<UpdateAttempt> | null;
    return value?.schema === 1 && typeof value.version === 'string' && typeof value.from === 'string' ? value as UpdateAttempt : 'unreadable';
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'unreadable'; }
}
/** It holds no secret, and every home that can be started from needs it. */
export function writeAttempt(home: string, attempt: UpdateAttempt): void { atomic(attemptPath(realpathSync(home)), attempt, assertOwnDir); }
export function clearAttempt(home: string): void { rmSync(attemptPath(home), { force: true }); }

let processContext: Context | null = null;
/** Whether the helper of an update started this process, also one of an older version, which gives no other mark. The variable is gone once it was read. */
export const startedByUpdate = (): boolean => processContext !== null || !!process.env.FTOWN_UPDATE_CONTEXT;
function authorizedContext(): Context | null {
  let c = processContext;
  if (!c) {
    const path = process.env.FTOWN_UPDATE_CONTEXT; const capability = process.env.FTOWN_UPDATE_CAPABILITY;
    if (!path && !capability) return null;
    if (!path || !capability || !TOKEN.test(capability) || resolve(path) !== path) throw new Error('Invalid update context');
    c = parseContext(privateRead(path));
    if (path !== join(c.jobDir, 'context.json') || c.token !== capability || c.helperPid !== process.ppid) throw new Error('Invalid update context');
    delete process.env.FTOWN_UPDATE_CONTEXT;
    delete process.env.FTOWN_UPDATE_CAPABILITY;
    processContext = c;
  }
  checkHome(c.home); privateDir(c.jobDir);
  const lock = readLock(c.home);
  if (!lock || lock.ownerPid !== c.helperPid || lock.operationId !== c.operationId || lock.token !== c.token) throw new Error('Invalid update reservation');
  return c;
}
export async function reserveUpdate(home: string, operationId: string): Promise<UpdateReservation> {
  if (!UUID.test(operationId)) throw new Error('Invalid update operation');
  checkHome(home); const path = lockPath(home);
  const lock: Lock = { schema: 1, operationId, ownerPid: process.pid, token: randomBytes(32).toString('hex') };
  withLockGuard(home, () => {
    const previous = readLock(home);
    if (previous) {
      if (alive(previous.ownerPid)) throw new Error('Update already reserved');
      unlinkSync(path);
    }
    const fd = openSync(path, 'wx', 0o600); try { writeFileSync(fd, JSON.stringify(lock)); } finally { closeSync(fd); }
    if (existsSync(join(home, '.ftown', 'setup.lock'))) { unlinkSync(path); throw new Error('Setup is in progress'); }
  });
  return { async release() {
    withLockGuard(home, () => {
      const current = readLock(home);
      if (!current || current.operationId !== operationId || current.token !== lock.token) throw new Error('Update reservation ownership lost');
      if (current.ownerPid !== process.pid && alive(current.ownerPid)) throw new Error('Update helper still running');
      unlinkSync(path);
    });
  } };
}
export function assertUpdateReservationAllowed(home: string): void {
  const actualHome = realpathSync(resolve(home));
  const ftown = join(actualHome, '.ftown');
  if (!existsSync(ftown)) {
    if (process.env.FTOWN_UPDATE_CONTEXT || process.env.FTOWN_UPDATE_CAPABILITY) throw new Error('Invalid update context');
    return;
  }
  assertOwnDir(ftown);
  try { lstatSync(join(ftown, 'update-reservation.guard')); withLockGuard(actualHome, () => undefined); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const lock = readLock(actualHome); const context = authorizedContext();
  if (lock && (!context || context.home !== actualHome || context.operationId !== lock.operationId)) {
    if (alive(lock.ownerPid)) throw new Error('Update in progress');
    withLockGuard(actualHome, () => {
      const current = readLock(actualHome);
      if (!current || current.ownerPid !== lock.ownerPid || current.operationId !== lock.operationId || current.token !== lock.token || alive(current.ownerPid)) throw new Error('Update reservation changed');
      unlinkSync(lockPath(actualHome));
    });
  }
}
export function readUpdateRestartContext(): UpdateRestartContext | null {
  const c = authorizedContext();
  return c ? { protocol: 1, operationId: c.operationId, targetVersion: c.targetVersion, bridgeId: c.bridgeId, ownerId: c.ownerId, endpointId: c.endpointId } : null;
}
export async function reportUpdateReady(identity: { version: string; bridgeId: string; ownerId: string; endpointId: string }): Promise<void> {
  const c = authorizedContext(); if (!c || !process.send || identity.version !== c.targetVersion || identity.bridgeId !== c.bridgeId || identity.ownerId !== c.ownerId || identity.endpointId !== c.endpointId) throw new Error('Update readiness identity mismatch');
  await new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => { process.off('message', onMessage); reject(new Error('Update readiness acknowledgement failed')); }, PROOF_MS);
    const onMessage = (m: unknown) => { const v = m as Record<string, unknown> | null; if (v?.type === 'ready-ack' && v.operationId === c.operationId && v.token === c.token) { clearTimeout(timer); process.off('message', onMessage); resolvePromise(); } };
    process.on('message', onMessage); process.send!({ type: 'ready', operationId: c.operationId, token: c.token, ...identity }, error => { if (error) { clearTimeout(timer); process.off('message', onMessage); reject(new Error('Update readiness acknowledgement failed')); } });
  });
  processContext = null;
}
export async function readUpdateReceipt(stagingRoot: string): Promise<UpdateReceipt | null> {
  const p = join(stagingRoot, 'operation.json');
  try { const value = privateRead(p) as UpdateReceipt; if (value.schema !== 1 || typeof value.bridgeId !== 'string' || !value.operation || !UUID.test(value.operation.id) || !VERSION.test(value.operation.targetVersion) || !['staging','prepared','restarting','succeeded','failed'].includes(value.operation.phase)) throw new Error('Invalid update receipt'); return value; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}
export async function writeUpdateReceipt(stagingRoot: string, receipt: UpdateReceipt): Promise<void> {
  if (resolve(stagingRoot) !== stagingRoot || basenameSafe(stagingRoot) !== 'updates' || receipt.schema !== 1 || !UUID.test(receipt.operation.id) || !VERSION.test(receipt.operation.targetVersion)) throw new Error('Invalid update receipt');
  privateDir(stagingRoot); atomic(join(stagingRoot, 'operation.json'), receipt);
}
function basenameSafe(path: string): string { return path.split('/').at(-1) ?? ''; }
function waitChildExit(child: ChildProcess, timeout: number): Promise<void> {
  return new Promise((res, rej) => {
    if (child.exitCode !== null || child.signalCode !== null) { res(); return; }
    const t = setTimeout(() => { child.off('exit', onExit); rej(new Error('Cannot prove update helper exited')); }, timeout);
    const onExit = () => { clearTimeout(t); res(); }; child.once('exit', onExit);
  });
}
function awaitMessage(child: ChildProcess, type: string, op: string, token: string, signal: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    const timer = setTimeout(() => done(new Error('Update helper acknowledgement timed out')), PROOF_MS);
    const done = (error?: Error) => { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); child.off('error', onError); signal.removeEventListener('abort', onAbort); error ? rej(error) : res(); };
    const onMessage = (m: unknown) => { const v = m as Record<string, unknown> | null; if (v?.type === type && v.operationId === op && v.token === token) done(); };
    const onExit = () => done(new Error('Update helper exited')); const onError = () => done(new Error('Update helper failed')); const onAbort = () => done(new Error('Update cancelled'));
    child.on('message', onMessage); child.once('exit', onExit); child.once('error', onError); signal.addEventListener('abort', onAbort, { once: true }); if (signal.aborted) onAbort();
  });
}
/**
 * What an updated bridge keeps: every setting a user can give the bridge, where the agents keep their files, how to reach the network and the
 * SSH agent, and the explicit trusted-LAN opt-in. A new FTOWN_ setting belongs here. Provider keys and what belongs to one process do not. A proxy URL can hold a
 * password: pass this environment from process to process only, never through a file.
 */
const restartEnvironment = new Set([
  'FTOWN_DIRECT_ADDRESS', 'FTOWN_DISABLE_BRIDGE_EXEC', 'FTOWN_MAX_TERMINAL_LOG_BYTES', 'FTOWN_NO_AUTO_UPDATE', 'FTOWN_NO_COLOR',
  'FTOWN_PEER_FORWARD', 'FTOWN_PEER_HYBRID_TLS', 'FTOWN_PEER_LAN_ADDRESSES', 'FTOWN_PEER_LAN_PORT', 'FTOWN_PORT_FORWARD', 'FTOWN_PROJECT_DIR',
  'FTOWN_QUOTA_GROK_NO_REFRESH', 'FTOWN_QUOTA_OPENCODE_PROVIDERS', 'FTOWN_SKIP_PATH_SETUP', 'FTOWN_WORKSPACE_BROWSER_BIND', 'FTOWN_WORKSPACE_BROWSER_CERT',
  'FTOWN_WORKSPACE_BROWSER_KEY', 'FTOWN_WORKSPACE_BROWSER_ORIGIN', 'FTOWN_WORKSPACE_ENROLLMENT_PORT',
  'FTOWN_WORKSPACE_NATIVE_PORT', 'FTOWN_WORKSPACE_PRESENCE',
  // Without it the next bridge would not find the sessions.
  'TMUX_TMPDIR',
  'SSH_AUTH_SOCK', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
]);

export function selectUpdateLaunchEnvironment(source: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (typeof value !== 'string') continue;
    if (/^(PATH|SHELL|TERM|LANG|LC_[A-Z_]+|TZ|TMPDIR)$/.test(name)
      || restartEnvironment.has(name) || (name === 'FTOWN_ALLOW_INSECURE_API' && value === '1')) result[name] = value;
  }
  return result;
}
function sendMessage(child: ChildProcess, message: object): Promise<void> {
  return new Promise((ok, fail) => {
    try { child.send(message, error => error ? fail(new Error('Update helper communication failed')) : ok()); }
    catch { fail(new Error('Update helper communication failed')); }
  });
}
/** How long the helper waits: for the old bridge to end by itself and after it was told to, for the setup, for the new bridge, and before it starts the old one again. */
export const HELPER_TIMES = { end: 120_000, stop: 10_000, setup: 300_000, ready: 60_000, again: 30_000 };
export async function prepareHandoff(prepared: PreparedRelease, restart: RestartDescriptor, signal: AbortSignal, times = HELPER_TIMES): Promise<PreparedHandoff> {
  checkHome(restart.home);
  if (prepared.protocol !== 1 || !UUID.test(prepared.operationId) || !VERSION.test(prepared.targetVersion)
    || prepared.jobDir !== join(restart.home, '.ftown', 'updates', prepared.operationId)
    || prepared.packageRoot !== join(prepared.jobDir, 'install', 'node_modules', 'ftown')
    || prepared.packageEntry !== join(prepared.packageRoot, 'dist', 'ftown-cli.js')
    || restart.dataDir !== join(restart.home, '.ftown', 'data') || !['local','cloud','workspace'].includes(restart.mode)
    || ![restart.bridgeId,restart.ownerId,restart.endpointId].every(x => typeof x === 'string' && x.length > 0 && x.length <= 256)) throw new Error('Invalid update handoff');
  privateDir(prepared.jobDir);
  const lock = readLock(restart.home); if (!lock || lock.operationId !== prepared.operationId || lock.ownerPid !== process.pid) throw new Error('Update reservation ownership lost');
  const owner = privateRead(join(prepared.jobDir, 'owner.json')) as { operationId?: string; version?: string };
  if (owner.operationId !== prepared.operationId || owner.version !== prepared.targetVersion) throw new Error('Invalid update stage');
  const helperPath = join(prepared.jobDir, 'helper.mjs');
  const source = fileURLToPath(import.meta.url); const bytes = readFileSync(source);
  if (!source.endsWith('.js')) throw new Error('Update helper requires installed runtime');
  const fd = openSync(helperPath, 'wx', 0o500); try { writeFileSync(fd, bytes); } finally { closeSync(fd); } chmodSync(helperPath, 0o500);
  // A bridge in the background writes to its log already. One at a terminal gives the update and its successor that log: nobody reads them elsewhere.
  let log: number | undefined;
  if (!restart.background) try { log = (await import('./bridge-lifecycle.js')).openLog(join(restart.home, '.ftown', 'logs', 'bridge.log')); }
  catch (error) { console.warn(`[Update] There is no log: ${error instanceof Error ? error.message : String(error)}`); }
  const output = restart.background ? 'inherit' as const : log ?? 'ignore' as const;
  const helper = fork(helperPath, ['--ftown-update-helper'], { detached: true, cwd: prepared.jobDir, env: { HOME: restart.home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }, stdio: ['ignore', output, output, 'ipc'] });
  if (log !== undefined) closeSync(log);
  helper.on('error', () => undefined);
  if (!helper.pid) throw new Error('Update helper failed to start');
  try {
    withLockGuard(restart.home, () => {
      const current = readLock(restart.home);
      if (!current || current.ownerPid !== process.pid || current.operationId !== lock.operationId || current.token !== lock.token) throw new Error('Update reservation ownership lost');
      atomic(lockPath(restart.home), { ...lock, ownerPid: helper.pid! }, assertUpdateDir);
    });
    const context: Context = { protocol: 1, operationId: prepared.operationId, targetVersion: prepared.targetVersion, bridgeId: restart.bridgeId,
      ownerId: restart.ownerId, endpointId: restart.endpointId, token: lock.token, helperPid: helper.pid, home: restart.home, jobDir: prepared.jobDir };
    atomic(join(prepared.jobDir, 'context.json'), context);
    const pending = awaitMessage(helper, 'prepared', prepared.operationId, lock.token, signal);
    const launchEnv = selectUpdateLaunchEnvironment(process.env);
    await Promise.all([pending, sendMessage(helper, { type: 'prepare', prepared, restart, oldPid: process.pid, token: lock.token, launchEnv, userHome: process.env.HOME, times, logged: output !== 'ignore' })]);
    let cancelled = false;
    return {
      async commit() {
        if (cancelled) throw new Error('Update helper cancelled');
        const pendingCommit = awaitMessage(helper, 'committed', prepared.operationId, lock.token, signal);
        await Promise.all([pendingCommit, sendMessage(helper, { type: 'commit', operationId: prepared.operationId, token: lock.token })]);
      },
      async cancel() {
        cancelled = true; if (helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL');
        await waitChildExit(helper, PROOF_MS);
        // This bridge goes on, so the version was not tried.
        clearAttempt(restart.home);
      },
    };
  } catch (error) {
    try {
      if (helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL');
      await waitChildExit(helper, PROOF_MS);
    } catch { throw new UpdateHandoffUncertainError(); }
    throw error;
  }
}
function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }
export class UpdateProcessUncertainError extends Error {
  readonly code = 'update_process_uncertain' as const;
  constructor() { super('Cannot prove update child exited'); }
}
/** Bounded termination proof for helper-owned setup processes. */
export function waitForUpdateChild(child: ChildProcess, stop: () => void, timeoutMs: number, proofMs: number): Promise<void> {
  return new Promise((ok, fail) => {
    let stopped = false; let spawnError = false; let finished = false;
    let proof: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (finished) return; finished = true; clearTimeout(timer); if (proof) clearTimeout(proof);
      child.off('close', onClose); child.off('error', onError); error ? fail(error) : ok();
    };
    const onStop = () => {
      if (stopped || finished) return; stopped = true;
      proof = setTimeout(() => finish(new UpdateProcessUncertainError()), proofMs);
      try { stop(); } catch { /* Failure to prove exit must retain ownership. */ }
    };
    const onError = () => { spawnError = true; };
    const onClose = (code: number | null) => finish(!stopped && !spawnError && code === 0 ? undefined : new Error('Setup failed'));
    const timer = setTimeout(onStop, timeoutMs);
    child.once('error', onError); child.once('close', onClose);
  });
}
const gone = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;
async function endsWithin(child: ChildProcess, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; !gone(child) && Date.now() < until; await sleep(50));
  return gone(child);
}
/** Ends a child and what it started, and returns when it is gone, however long that takes: two versions never work here at once. */
async function endChild(child: ChildProcess, stop: number): Promise<void> {
  const signal = (name: NodeJS.Signals) => { try { process.kill(-child.pid!, name); } catch { /* No process of its group is left. */ } };
  if (!child.pid) return;
  signal('SIGTERM');
  await endsWithin(child, stop);
  signal('SIGKILL');
  while (!await endsWithin(child, 60_000)) signal('SIGKILL');
}
const sameFolder = (path: unknown, real: string): path is string => { try { return typeof path === 'string' && realpathSync(path) === real; } catch { return false; } };
interface WayBack { goBack(version: string, home: string): { version: string } | 'data' | 'nothing' }
async function quietly(what: string, action: () => unknown): Promise<void> {
  try { await action(); } catch (error) { console.error(`[Update] ${what}: ${error instanceof Error ? error.message : String(error)}`); }
}
/** Ended by `ftown stop`, or by a signal with which people and programs stop one, whether it listened already (130 and 143 are its answer to a second one) or not. */
const wasStopped = ({ exitCode, signalCode }: ChildProcess): boolean => [0, 130, 143].includes(exitCode ?? -1) || ['SIGINT', 'SIGTERM', 'SIGHUP'].includes(signalCode ?? '');
/** The same bridge again, like any start by hand: it has no part in this update, so nobody waits for it or ends it for being slow. */
async function startPlain(start: () => ChildProcess, again: number): Promise<ChildProcess> {
  const child = start();
  child.once('error', () => undefined);
  if (!await endsWithin(child, again) || wasStopped(child)) return child;
  console.error('[Update] The bridge ended at once; it is started one more time.');
  return start();
}
async function helperMain(): Promise<void> {
  const initial = await new Promise<Record<string, unknown>>((ok, fail) => {
    const t = setTimeout(() => fail(new Error('Preparation timeout')), PROOF_MS);
    process.once('message', m => { clearTimeout(t); ok(m as Record<string, unknown>); });
  });
  const p = initial.prepared as PreparedRelease; const restart = initial.restart as RestartDescriptor; const token = initial.token as string; const oldPid = initial.oldPid as number;
  const times = initial.times as typeof HELPER_TIMES;
  if (initial.type !== 'prepare' || !p || !restart || !TOKEN.test(token) || !Number.isSafeInteger(oldPid) || oldPid < 1) throw new Error('Invalid helper preparation');
  const c = parseContext(privateRead(join(p.jobDir, 'context.json'))); const lock = readLock(restart.home);
  if (c.token !== token || c.helperPid !== process.pid || c.operationId !== p.operationId || c.targetVersion !== p.targetVersion || !lock || lock.ownerPid !== process.pid || lock.token !== token || lock.operationId !== p.operationId) throw new Error('Invalid helper ownership');
  // The code of the version to go back to, loaded as a whole while nothing has changed yet.
  const cli = join(restart.home, '.ftown', 'cli'), installed = join(cli, 'dist', 'ftown-cli.js');
  const { goBack } = await import(pathToFileURL(join(cli, 'dist', 'way-back.js')).href) as WayBack;
  const installedVersion = () => (JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8')) as { version: string }).version;
  const from = installedVersion();
  process.send?.({ type: 'prepared', operationId: p.operationId, token });
  await new Promise<void>((ok, fail) => {
    const t = setTimeout(() => fail(new Error('Commit timeout')), PROOF_MS);
    process.once('message', m => { const v = m as Record<string, unknown> | null; clearTimeout(t); v?.type === 'commit' && v.operationId === p.operationId && v.token === token ? ok() : fail(new Error('Invalid commit')); });
  });
  // Before anything ends: whatever happens from here on, this version was tried.
  writeAttempt(restart.home, { schema: 1, version: p.targetVersion, from, at: new Date().toISOString() });
  process.send?.({ type: 'committed', operationId: p.operationId, token });

  // The old bridge is the parent of this process until it has ended. Its number alone could belong to another program by then.
  const since = Date.now(), sent = new Set<string>();
  while (process.ppid === oldPid) {
    const waited = Date.now() - since, signal = waited > times.end + times.stop ? 'SIGKILL' : waited > times.end ? 'SIGTERM' : null;
    if (signal && !sent.has(signal)) { sent.add(signal); console.error(`[Update] The old bridge has not ended yet: ${signal}`); try { process.kill(oldPid, signal); } catch { /* It has just ended. */ } }
    await sleep(50);
  }
  const supplied = initial.launchEnv as Record<string, unknown> | undefined;
  const plain: NodeJS.ProcessEnv = supplied && typeof supplied === 'object' ? selectUpdateLaunchEnvironment(supplied) : {};
  // As the user has it, also when it is a link: `ftown stop` looks for the bridge of that path, and ftown knows its own links by it.
  plain.HOME = sameFolder(initial.userHome, restart.home) ? initial.userHome : restart.home; plain.PATH ??= `${dirname(process.execPath)}:/usr/bin:/bin`;
  const env: NodeJS.ProcessEnv = { ...plain, FTOWN_UPDATE_CONTEXT: join(p.jobDir, 'context.json'), FTOWN_UPDATE_CAPABILITY: token };
  const mark = restart.background ? { FTOWN_BACKGROUND_BRIDGE: '1' } : { FTOWN_STARTED_BY_UPDATE: '1' };
  const output = 'inherit' as const, log = initial.logged ? ' The log is on the selected computer: ~/.ftown/logs/bridge.log' : '';
  // The folder the bridge was started in can be gone, for example a worktree.
  const cwd = () => existsSync(restart.cwd) ? restart.cwd : restart.home;
  const args = ['start', '--allow-updates', '--data-dir', join(plain.HOME, '.ftown', 'data'), '--api-url', restart.apiUrl, ...restart.mode !== 'workspace' ? ['--bridge-id', restart.bridgeId] : [], ...restart.mode === 'local' ? ['--local'] : []];
  const setup = async (...more: string[]) => {
    const child = spawn(process.execPath, [p.packageEntry, 'setup', ...more], { cwd: cwd(), env, stdio: ['ignore', output, output], shell: false, detached: true });
    try { await waitForUpdateChild(child, () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, times.setup, 5_000); }
    finally { await endChild(child, 0); }
  };
  const release = () => quietly('The reservation could not be released', () => {
    const own = () => { const current = readLock(restart.home); if (current?.ownerPid === process.pid && current.token === token) unlinkSync(lockPath(restart.home)); };
    // The guard is a new folder, which a full disk refuses; and a reservation that stays would refuse every start while this process lives.
    try { withLockGuard(restart.home, own); } catch { own(); }
  });
  const outcome = (phase: 'succeeded' | 'failed', error: string | null) => quietly('The outcome could not be written', async () => {
    const receipt = await readUpdateReceipt(dirname(p.jobDir));
    if (receipt?.bridgeId !== restart.bridgeId || receipt.operation.id !== p.operationId || receipt.operation.targetVersion !== p.targetVersion) return;
    await writeUpdateReceipt(dirname(p.jobDir), { ...receipt, operation: { ...receipt.operation, phase, updatedAt: new Date().toISOString(), error: error && error.slice(0, 500) } });
  });

  let child: ChildProcess | undefined, what = 'could not be set up';
  try {
    await setup();
    const info = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8')) as { version?: string; ftownUpdateProtocol?: number };
    if (info.version !== p.targetVersion || info.ftownUpdateProtocol !== 1) throw new Error('Installed update mismatch');
    what = 'did not get ready';
    child = fork(installed, args, { cwd: cwd(), env: { ...env, ...mark }, detached: true, stdio: ['ignore', output, output, 'ipc'] });
    const bridge = child;
    const ready = await new Promise<boolean>((ok) => {
      const t = setTimeout(() => ok(false), times.ready);
      bridge.on('message', m => { const v = m as Record<string, unknown> | null;
        if (v?.type === 'ready' && v.operationId === p.operationId && v.token === token && v.version === p.targetVersion && v.bridgeId === restart.bridgeId && v.ownerId === restart.ownerId && v.endpointId === restart.endpointId) { clearTimeout(t); ok(true); } });
      bridge.once('exit', () => { clearTimeout(t); ok(false); }); bridge.once('error', () => { clearTimeout(t); ok(false); });
    });
    if (!ready) throw new Error('Replacement did not become ready');
    await outcome('succeeded', null);
    // It may have the answer even when sending it fails. So from here on it is never ended; only when it ends by itself there is none.
    const told = await sendMessage(bridge, { type: 'ready-ack', operationId: p.operationId, token }).then(() => true, () => false);
    if (!told && await endsWithin(bridge, PROOF_MS + 5_000)) throw new Error('Replacement ended');
    await release();
    await quietly('The mark of the attempt could not be removed', () => clearAttempt(restart.home));
    await quietly('The download could not be removed', () => removeOwnJob(p));
    try { if (bridge.connected) bridge.disconnect(); } catch { /* The child may already have disconnected. */ }
    try { bridge.unref(); } catch { /* It runs. */ }
    return;
  } catch (error) { console.error(`[Update] ${p.targetVersion} ${what}: ${error instanceof Error ? error.message : String(error)}`); }

  // A running bridge comes first: end the new one, exchange the folders, start. Only then write what happened.
  if (child) await endChild(child, times.stop);
  let back = 'nothing' as ReturnType<WayBack['goBack']>;
  await quietly('The version before could not be put back', () => { back = goBack(from, restart.home); });
  if (back === 'data') await quietly('The repair failed', () => setup('--repair'));
  await release();
  const start = () => spawn(process.execPath, [installed, args[0], '--foreground', '--no-update', ...args.slice(1)],
    { cwd: cwd(), env: { ...plain, ...mark }, detached: true, stdio: ['ignore', output, output] });
  const running = startPlain(start, times.again);
  await outcome('failed', (back === 'data'
    ? `${p.targetVersion} ${what}. It had already changed data that ${from} cannot read, so ftown repaired it instead of going back. If ftown does not run: npx ftown@${p.targetVersion} setup --repair, then ftown start.`
    : `${p.targetVersion} ${what}. ${typeof back === 'object' ? back.version : 'The installed version'} is running again.${child ? ' Going back deleted nothing. If something looks wrong, wait for a newer version and update.' : ''}`) + log);
  (await running).unref();
}
/** The download of this very update, never another folder and never through a link. */
function removeOwnJob(p: PreparedRelease): void {
  privateDir(p.jobDir);
  const owner = privateRead(join(p.jobDir, 'owner.json')) as { operationId?: string; version?: string };
  if (basenameSafe(p.jobDir) !== p.operationId || owner.operationId !== p.operationId || owner.version !== p.targetVersion) throw new Error('Not the folder of this update');
  rmSync(p.jobDir, { recursive: true, force: true });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === '--ftown-update-helper') {
  void helperMain().then(() => process.exit(0), () => process.exit(1));
}
