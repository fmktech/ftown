import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { homedir } from './home.js';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { BridgeRestart, clearRestart, parseProcessRequest, pendingRestart, recordRestart, type BridgeRestartDeps } from './bridge-restart.js';
import { LocalApiServer } from './local-api-server.js';
import type { VerifiedApplication } from './security/protocol.js';

const posix = { skip: process.platform === 'win32' };
const entry = '/home/user/.ftown/cli/dist/ftown-cli.js';

function bridge(t: TestContext, changes: Partial<BridgeRestartDeps> = {}) {
  t.mock.method(console, 'log', () => {}); t.mock.method(console, 'error', () => {});
  const started: { args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
  const stops: number[] = [], recorded: number[] = [];
  const restart = new BridgeRestart({
    background: true, argv: ['start', '--foreground', '--local-only'], env: { SECRET: 'value' }, dataDir: '/data', platform: 'linux',
    blocked: () => undefined, sessions: async () => ({ direct: 0, settled: true }), stop: () => { stops.push(recorded.length); },
    record: pid => { recorded.push(pid); }, entry: async () => entry,
    successor: async (args, env, cwd) => { started.push({ args, env, cwd }); return 4242; }, ...changes,
  });
  return { restart, started, recorded, stops: () => stops.length, recordedAtStop: stops };
}

test('accepts only an empty body or a well-formed restart', () => {
  assert.deepEqual(parseProcessRequest(''), { action: 'stop' });
  assert.deepEqual(parseProcessRequest('{"action":"restart"}'), { action: 'restart', allowUpdates: undefined, force: undefined });
  assert.deepEqual(parseProcessRequest('{"action":"restart","allowUpdates":false,"force":true}'), { action: 'restart', allowUpdates: false, force: true });
  for (const raw of ['{}', 'restart', 'null', '[]', '"restart"', '{"action":"stop"}', '{"action":"restart","force":"yes"}', '{"action":"restart","allowUpdates":null}',
    '{"action":"restart","env":{}}', '{"action":"restart","__proto__":{}}']) assert.equal(parseProcessRequest(raw), undefined, raw);
});

test('the next bridge gets the same options and environment, and a given update option comes last', async t => {
  for (const [allowUpdates, last] of [[undefined, []], [true, ['--allow-updates']], [false, ['--no-allow-updates']]] as const) {
    const { restart, started, recorded, stops, recordedAtStop } = bridge(t);
    assert.deepEqual(await restart.request({ allowUpdates }), { status: 202, body: { pid: 4242 } });
    assert.deepEqual(started, [{ args: [entry, 'start', '--foreground', '--local-only', ...last], env: { SECRET: 'value' }, cwd: process.cwd() }]);
    assert.equal(stops(), 1);
    assert.deepEqual([recorded, recordedAtStop], [[4242], [1]], 'the PID is on record before the bridge stops answering');
  }
});

test('a bridge whose working directory was deleted restarts from the home directory', posix, async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-restart-cwd-')));
  t.mock.method(process, 'cwd', () => directory);
  rmSync(directory, { recursive: true });
  const { restart, started } = bridge(t);
  await restart.request({});
  assert.deepEqual(started.map(({ args, cwd }) => [args.slice(-2), cwd]), [[['--data-dir', '/data'], homedir()]]);
});

test('a refused restart changes nothing and says what to do', async t => {
  const failure = async (): Promise<never> => { throw new Error('cannot start'); };
  const cases: [string, Partial<BridgeRestartDeps>, RegExp, number?][] = [
    ['foreground', { background: false }, /from its terminal or service manager/],
    ['not started by ftown start', { argv: [] }, /from its terminal or service manager/],
    ['Windows', { platform: 'win32' }, /does not support Windows/],
    ['update', { blocked: () => 'A bridge upgrade is in progress.' }, /upgrade is in progress/],
    ['one direct session', { sessions: async () => ({ direct: 1, settled: false }) }, /^1 direct session is running.*tmux keep running.*--force/],
    ['direct sessions', { sessions: async () => ({ direct: 3, settled: true }) }, /^3 direct sessions are running/],
    ['unsettled session', { sessions: async () => ({ direct: 0, settled: false }) }, /being restored, started or stopped.*--force/],
    ['next bridge cannot start', { entry: failure }, /^cannot start$/],
    ['no process for the next bridge', { successor: failure }, /could not be started.*keeps running/, 500],
  ];
  for (const [name, changes, message, status = 409] of cases) {
    const { restart, started, recorded, stops } = bridge(t, changes);
    const reply = await restart.request({});
    assert.equal(reply.status, status, name);
    assert.match(reply.body.error as string, message, name);
    assert.deepEqual([started.length, recorded.length, stops(), restart.pending], [0, 0, 0, false], name);
  }
});

test('force ends direct sessions but does not override an update', async t => {
  const sessions = async () => ({ direct: 2, settled: false });
  assert.equal((await bridge(t, { sessions }).restart.request({ force: true })).status, 202);
  assert.equal((await bridge(t, { sessions, blocked: () => 'busy' }).restart.request({ force: true })).status, 409);
});

test('an update that starts while the sessions are checked wins', async t => {
  let updating = false;
  const { restart, stops } = bridge(t, { sessions: async () => { updating = true; return { direct: 0, settled: true }; }, blocked: () => updating ? 'busy' : undefined });
  assert.equal((await restart.request({})).status, 409);
  assert.equal(stops(), 0);
});

test('a second restart is refused while one is checked and after it was accepted', async t => {
  const checked = Promise.withResolvers<{ direct: number; settled: boolean }>();
  const { restart, started } = bridge(t, { sessions: () => checked.promise });
  const first = restart.request({});
  assert.equal(restart.pending, true);
  assert.match((await restart.request({ force: true })).body.error as string, /already in progress/);
  checked.resolve({ direct: 0, settled: true });
  assert.equal((await first).status, 202);
  assert.equal((await restart.request({ force: true })).status, 409);
  assert.equal(started.length, 1);
});

test('the next bridge starts only after the old process has exited, and keeps its PID', posix, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-successor-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = join(dir, 'result.json');
  writeFileSync(join(dir, 'next.mjs'), `
    import { existsSync, renameSync, writeFileSync } from 'node:fs';
    writeFileSync('tmp', JSON.stringify([process.pid, existsSync('exited'), process.argv.slice(2), process.env.SECRET]));
    renameSync('tmp', ${JSON.stringify(result)});`);
  writeFileSync(join(dir, 'old.mjs'), `
    import { writeFileSync } from 'node:fs';
    import { spawnSuccessor } from ${JSON.stringify(new URL('./bridge-restart.ts', import.meta.url).href)};
    const pid = await spawnSuccessor(['next.mjs', 'start', '--foreground'], { ...process.env, SECRET: 'kept' }, process.cwd());
    process.on('exit', () => writeFileSync('exited', ''));
    // Long enough for an impatient successor to start first; a patient one never depends on this time.
    setTimeout(() => { console.log(String(pid)); process.exit(); }, 1_000);`);
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), 'old.mjs'], { cwd: dir });
  while (!existsSync(result)) await new Promise(next => { setTimeout(next, 20); });
  assert.deepEqual(JSON.parse(readFileSync(result, 'utf8')), [Number(stdout), true, ['start', '--foreground'], 'kept']);
});

test('a recorded restart counts only while its own process runs', posix, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-restart-file-'))), file = join(dir, 'bridge-restart.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { child.kill('SIGKILL'); });
  assert.equal(pendingRestart(dir), undefined);
  recordRestart(dir, child.pid!);
  assert.equal(pendingRestart(dir), child.pid);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const record = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; startedAt: number };
  assert.deepEqual(Object.keys(record), ['pid', 'startedAt']);

  // The PID now belongs to a process that started at another time.
  for (const startedAt of [record.startedAt - 60_000, record.startedAt + 60_000, null, 'now']) {
    writeFileSync(file, JSON.stringify({ ...record, startedAt }));
    assert.equal(pendingRestart(dir), undefined, String(startedAt));
  }
  for (const content of ['', '{', 'null', '{"pid":1}', '{"pid":"1; true"}']) { writeFileSync(file, content); assert.equal(pendingRestart(dir), undefined, content); }
  writeFileSync(file, JSON.stringify(record));
  chmodSync(file, 0o644);
  assert.equal(pendingRestart(dir), undefined, 'a file that others can read is not ours');
  chmodSync(file, 0o600);
  assert.equal(pendingRestart(dir), child.pid);
  writeFileSync(join(dir, 'other'), JSON.stringify(record), { mode: 0o600 });
  rmSync(file); symlinkSync(join(dir, 'other'), file);
  assert.equal(pendingRestart(dir), undefined, 'a link is not followed');
  recordRestart(dir, child.pid!);
  assert.equal(pendingRestart(dir), child.pid);

  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.equal(pendingRestart(dir), undefined);
  // An ended process that nobody has collected yet still has its PID.
  // The shell would collect it, so it ends only when another program has taken the place of the shell.
  const parent = spawn('/bin/sh', ['-c', 'sleep 60 & echo $!; exec "$0" -e "console.log(\'ready\'); setInterval(() => {}, 1000)"', process.execPath], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { parent.kill('SIGKILL'); });
  let output = '';
  while (!output.includes('ready')) output += String((await once(parent.stdout, 'data'))[0]);
  const zombie = Number.parseInt(output, 10);
  recordRestart(dir, zombie);
  assert.equal(pendingRestart(dir), zombie);
  process.kill(zombie, 'SIGKILL');
  while (!(await promisify(execFile)('ps', ['-o', 'stat=', '-p', String(zombie)])).stdout.trim().startsWith('Z')) { /* Not ended yet. */ }
  assert.equal(pendingRestart(dir), undefined);
  clearRestart(dir);
  assert.equal(existsSync(file), false);
});

test('only the local token controls the bridge process', async t => {
  const calls: string[] = [];
  const server = new LocalApiServer();
  server.setAuthToken('a'.repeat(64));
  server.setLifecycle({ version: '1.2.3', ready: () => true, stop: () => { calls.push('stop'); return true; },
    restart: async options => { calls.push('restart ' + JSON.stringify(options)); return { status: 202, body: { pid: 7 } }; } });
  const port = await server.start(0);
  t.after(() => server.stop());
  const send = async (init: RequestInit, token: string | null = 'a'.repeat(64)) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/bridge/process`, { ...init, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...init.headers } });
    return [response.status, await response.json()];
  };
  const body = JSON.stringify({ action: 'restart' });
  for (const method of ['GET', 'POST']) {
    assert.equal((await send({ method }, null))[0], 401);
    assert.equal((await send({ method }, 'b'.repeat(64)))[0], 401);
    assert.equal((await send({ method, headers: { Origin: 'http://localhost:3000' } }))[0], 401);
  }
  assert.equal((await send({ method: 'POST', body }, null))[0], 401);
  assert.equal((await send({ method: 'POST', body, headers: { Origin: 'http://localhost:3000' } }))[0], 401);
  for (const kind of ['browser', 'bridge', 'local-cli']) for (const method of ['GET', 'POST']) {
    const answer = await server.dispatchSecure({ principal: { endpoint: { id: kind, kind }, permissions: ['read', 'control'] },
      application: { route: { kind: 'http', method, path: '/api/bridge/process', requestId: 'r' }, data: { body: { action: 'restart' } } } } as unknown as VerifiedApplication)
      .catch(() => ({ status: 403 })) as { status: number };
    assert.ok(answer.status === 403 || answer.status === 404, `${kind} ${method}: ${answer.status}`);
  }
  assert.equal((await send({ method: 'POST', body: '{"action":"restart","port":1}' }))[0], 400);
  assert.deepEqual(calls, []);
  assert.deepEqual(await send({ method: 'GET' }), [200, { pid: process.pid, ready: true, version: '1.2.3', restart: true }]);
  assert.deepEqual(await send({ method: 'POST', body }), [202, { pid: 7 }]);
  assert.deepEqual(await send({ method: 'POST' }), [202, {}]);
  assert.deepEqual(calls, ['restart {"action":"restart"}', 'stop']);
});
