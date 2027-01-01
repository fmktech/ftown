import assert from 'node:assert/strict';
import { spawn as realSpawn, type spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Writable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Command } from 'commander';
import { recordRestart } from './bridge-restart.js';
import { restartBridge, runBridgeStart, hasEnded, stopBridge } from './bridge-lifecycle.js';
import { resolveFtownHome } from './ftown-home.js';
import { configureUpdateOptions, updateLaunch } from './update-options.js';
import { createSigningKey, digest, installWriter, put, transaction } from './workspace/authority.js';
import { localWorkspaceMember } from './workspace/device.js';

const posix = { skip: process.platform === 'win32' };
const launch = async () => assert.fail('must not start attached');

function dataDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a bridge started in the background updates itself unless told not to', posix, async t => {
  // A test run inside a session of an older bridge can inherit the marker.
  const inherited = process.env.FTOWN_BACKGROUND_BRIDGE;
  delete process.env.FTOWN_BACKGROUND_BRIDGE;
  t.after(() => { if (inherited !== undefined) process.env.FTOWN_BACKGROUND_BRIDGE = inherited; });
  for (const [options, expected] of [[[], null], [['--no-allow-updates'], 'not_enabled']] as const) {
    let started: { args: readonly string[]; env: NodeJS.ProcessEnv } | undefined;
    const start = ((_file: string, args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
      started = { args, env };
      return Object.assign(new EventEmitter(), { pid: 1, exitCode: 1, signalCode: null, unref() {} });
    }) as unknown as typeof spawn;
    await assert.rejects(runBridgeStart(['--data-dir', dataDir(t), ...options], launch, true, start), /did not become ready/);
    const program = configureUpdateOptions(new Command().allowUnknownOption().allowExcessArguments());
    program.parse(started!.args.slice(2), { from: 'user' });
    assert.equal(updateLaunch(program, true, started!.env).support({ declined: false, supported: () => true }), expected);
  }
});

test('says that an update option was not applied to a bridge that already runs', posix, async t => {
  const dir = dataDir(t);
  const token = 'a'.repeat(64);
  const server = createServer((request, response) => {
    response.statusCode = request.headers.authorization === `Bearer ${token}` ? 200 : 401;
    response.end(JSON.stringify({ pid: process.pid, ready: true }));
  });
  await new Promise<void>(ready => { server.listen(0, '127.0.0.1', ready); });
  t.after(() => server.close());
  writeFileSync(join(resolveFtownHome(dir), 'bridge.json'),
    JSON.stringify({ dataDir: dir, token, pid: process.pid, port: (server.address() as AddressInfo).port }), { mode: 0o600 });
  const start = (() => assert.fail('must not start a second bridge')) as unknown as typeof spawn;
  const log = t.mock.method(console, 'log', () => {});
  const output = async (...options: string[]) => {
    log.mock.resetCalls();
    assert.equal(await runBridgeStart(['--data-dir', dir, ...options], launch, true, start), 0);
    return log.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  };
  const running = `Bridge already running (PID ${process.pid}).`;
  assert.equal(await output(), running);
  for (const option of ['--no-allow-updates', '--allow-updates']) {
    assert.equal(await output(option), `${running}\n${option} was not applied. To apply it, run ftown restart ${option}.`);
  }
  assert.match(await output('--allow-updates', '--no-allow-updates'), /^--no-allow-updates was not applied/m);
});

const TOKEN = 'a'.repeat(64);

test('start says why other computers cannot reach a bridge whose workspace lease is over', posix, async t => {
  const bridge = await runningBridge(t, { status: 202, body: {} });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const recovery = createSigningKey();
  const member = await localWorkspaceMember(bridge.dir, digest(Buffer.from(recovery.publicKey, 'base64url')));
  const { leaseUntil } = installWriter(bridge.dir, recovery, member, 'strict');
  // Without the key it is a computer that only follows the list, and cannot renew its own lease.
  transaction(bridge.dir, db => put(db, 'writer', null));
  const start = (() => assert.fail('must not start a second bridge')) as unknown as typeof spawn;
  assert.equal(await runBridgeStart(['--data-dir', bridge.dir], launch, true, start), 0);
  assert.doesNotMatch(bridge.printed(), /cannot reach/);
  t.mock.timers.setTime(leaseUntil + 1_000);
  assert.equal(await runBridgeStart(['--data-dir', bridge.dir], launch, true, start), 0);
  assert.match(bridge.printed(), /already running .*\nOther computers cannot reach it: its workspace access ended on /);
});

/** A stand-in for the running bridge that records what the command sends. */
async function runningBridge(t: TestContext, reply: { status: number; body: object }, state: object = { restart: true }, onRestart = () => {}, starting: () => boolean | Promise<boolean> = () => false) {
  const dir = dataDir(t);
  const requests: string[] = [];
  const pointer = (token: string, pid: number) => writeFileSync(join(resolveFtownHome(dir), 'bridge.json'),
    JSON.stringify({ dataDir: dir, token, pid, port: (server.address() as AddressInfo).port }), { mode: 0o600 });
  let ready = true, pid = process.pid;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(`${request.method} ${body}`.trim());
    if (await starting()) { response.statusCode = 426; response.end('{}'); return; }
    if (request.method === 'GET') { response.end(JSON.stringify({ pid, ready, ...state })); return; }
    response.statusCode = reply.status;
    response.end(JSON.stringify(reply.body));
    onRestart();
  });
  await new Promise<void>(listening => { server.listen(0, '127.0.0.1', listening); });
  t.after(() => server.close());
  pointer(TOKEN, process.pid);
  const log = t.mock.method(console, 'log', () => {});
  const start = (() => assert.fail('must not start a bridge itself')) as unknown as typeof spawn;
  return { dir, requests, pointer, become: (next: number, isReady = true) => { pid = next; ready = isReady; pointer('b'.repeat(64), next); },
    printed: () => log.mock.calls.map(call => call.arguments.join(' ')).join('\n'),
    restart: (args: string[] = [], waits = {}) => restartBridge(['--data-dir', dir, ...args], launch, { start, startingMs: 60_000, exitMs: 30_000, readyMs: 60_000, ...waits }) };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function nextBridge(t: TestContext): number {
  const child = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { child.kill(); });
  return child.pid!;
}

test('restart asks the running bridge and succeeds once the new process is ready', posix, async t => {
  const next = nextBridge(t);
  const bridge = await runningBridge(t, { status: 202, body: { pid: next } }, { restart: true, version: '1.2.3' }, () => bridge.become(next));
  for (const [args, body] of [[[], {}], [['--force', '--no-allow-updates', '--allow-updates'], { allowUpdates: true, force: true }], [['--no-allow-updates'], { allowUpdates: false }]] as const) {
    bridge.become(process.pid); bridge.pointer(TOKEN, process.pid); bridge.requests.length = 0;
    assert.equal(await bridge.restart([...args]), 0);
    // Nothing else is sent: the bridge already has its options and environment.
    assert.deepEqual(bridge.requests.filter(request => request !== 'GET'), ['POST ' + JSON.stringify({ action: 'restart', ...body })]);
  }
  assert.match(bridge.printed(), new RegExp(`^Bridge restarted \\(PID ${next}, version 1\\.2\\.3\\)\\. Logs: .*bridge\\.log$`, 'm'));
});

test('restart does not send its request to an older bridge, which would only stop', posix, async t => {
  const bridge = await runningBridge(t, { status: 202, body: {} }, {});
  await assert.rejects(bridge.restart(), /older.*This one time, run ftown stop and then ftown start.*options again/);
  assert.deepEqual(bridge.requests, ['GET']);
});

test('restart passes on why the bridge refused', posix, async t => {
  const bridge = await runningBridge(t, { status: 409, body: { error: '2 direct sessions are running' } });
  await assert.rejects(bridge.restart(), /^Error: 2 direct sessions are running$/);
});

test('restart waits for a bridge that is still starting before it calls it older', posix, async t => {
  const next = nextBridge(t);
  let starting = 3;
  const early = await runningBridge(t, { status: 202, body: { pid: next } }, { restart: true }, () => early.become(next), () => starting-- > 0);
  assert.equal(await early.restart(), 0);
  const older = await runningBridge(t, { status: 202, body: {} }, {}, undefined, () => true);
  await assert.rejects(older.restart([], { startingMs: 0 }), /older/);
  assert.deepEqual(older.requests, ['GET']);
});

test('restart and stop wait for a bridge that needs longer than a second to answer', posix, async t => {
  const next = nextBridge(t);
  const slowly = async () => { await new Promise(answer => { setTimeout(answer, 1_500); }); return false; };
  let first = true;
  const restarting = await runningBridge(t, { status: 202, body: { pid: next } }, { restart: true }, () => restarting.become(next), () => first && !(first = false) && slowly());
  assert.equal(await restarting.restart(), 0);
  const stopping = await runningBridge(t, { status: 202, body: {} }, {}, () => stopping.become(next), slowly);
  assert.equal(await stopBridge(['--data-dir', stopping.dir]), 0);
  assert.deepEqual(stopping.requests, ['POST']);
});

test('stop is done only when the process has ended, not when the bridge has removed its entry', posix, async t => {
  const mark = join(dataDir(t), 'ended');
  const child = realSpawn(process.execPath, ['-e', `process.on('exit', () => require('node:fs').writeFileSync(${JSON.stringify(mark)}, '')); process.stdin.once('data', () => setTimeout(() => process.exit(), 500)); console.log('ready')`], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { child.kill('SIGKILL'); });
  await once(child.stdout, 'data');
  const bridge = await runningBridge(t, { status: 202, body: {} }, {}, () => { rmSync(join(resolveFtownHome(bridge.dir), 'bridge.json')); child.stdin.write('end'); });
  bridge.pointer(TOKEN, child.pid!);
  assert.equal(await stopBridge(['--data-dir', bridge.dir]), 0);
  assert.ok(existsSync(mark));
  assert.equal(bridge.printed(), 'Bridge stopped.');
});

test('stop says it plainly when the process does not end, and is not misled by another program that got its number', posix, async t => {
  const bridge = await runningBridge(t, { status: 202, body: {} }, {}, () => rmSync(join(resolveFtownHome(bridge.dir), 'bridge.json'))), pid = nextBridge(t);
  bridge.pointer(TOKEN, pid);
  await assert.rejects(stopBridge(['--data-dir', bridge.dir], 300), new RegExp(`has stopped its work, but its process \\(PID ${pid}\\) has not ended yet`));
  assert.equal(bridge.printed(), '');
  assert.equal(hasEnded('12', '12'), false); assert.equal(hasEnded('12', '13'), true); assert.equal(hasEnded('12', null), true);
  // No way to tell when it was started: only its end counts.
  assert.equal(hasEnded(undefined, '13'), false); assert.equal(hasEnded('12', undefined), false);
});

test('stop does not wait for a process that has ended but that nobody has collected, as in some containers', { skip: process.platform !== 'linux' }, async t => {
  // The shell becomes a program that never asks what became of its child. The child ends only after that: the shell itself would ask.
  const parent = realSpawn('/bin/sh', ['-c', '(read -r end <&3) & echo $!; exec sleep 300'], { stdio: ['ignore', 'pipe', 'ignore', 'pipe'] });
  t.after(() => { parent.kill('SIGKILL'); });
  const pid = Number(String((await once(parent.stdout, 'data'))[0]));
  while (!readFileSync(`/proc/${parent.pid}/cmdline`, 'utf8').startsWith('sleep')) await new Promise(tick => { setTimeout(tick, 5); });
  (parent.stdio[3] as Writable).end('\n');
  while (!/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))) await new Promise(tick => { setTimeout(tick, 5); });
  const bridge = await runningBridge(t, { status: 202, body: {} }, {}, () => rmSync(join(resolveFtownHome(bridge.dir), 'bridge.json')));
  bridge.pointer(TOKEN, pid);
  assert.equal(await stopBridge(['--data-dir', bridge.dir]), 0);
  assert.equal(alive(pid), true, 'it is still in the list of processes');
});

test('start recognises a bridge that is slow to answer or still starting', posix, async t => {
  const start = (() => assert.fail('must not start a second bridge')) as unknown as typeof spawn;
  let first = true;
  const slow = await runningBridge(t, { status: 202, body: {} }, {}, undefined, async () => { await new Promise(answer => { setTimeout(answer, 1_500); }); return false; });
  assert.equal(await runBridgeStart(['--data-dir', slow.dir], launch, true, start), 0);
  const starting = await runningBridge(t, { status: 202, body: {} }, {}, undefined, () => first && !(first = false));
  assert.equal(await runBridgeStart(['--data-dir', starting.dir], launch, true, start), 0);
  assert.deepEqual(starting.requests, ['GET', 'GET']);
  for (const bridge of [slow, starting]) assert.equal(bridge.printed(), `Bridge already running (PID ${process.pid}).`);
});

test('start, stop and restart say that a restart is in progress, and ignore a record that is left over', posix, async t => {
  const dir = dataDir(t), args = ['--data-dir', dir], next = nextBridge(t);
  const start = (() => { throw new Error('started'); }) as unknown as typeof spawn;
  const waits = { start, startingMs: 0, exitMs: 0, readyMs: 0 };
  t.mock.method(console, 'log', () => {});
  recordRestart(resolveFtownHome(dir), next);
  const message = new RegExp(`A restart is in progress; the next bridge has PID ${next}\\. Try again when it is ready\\. If it never is, run kill ${next}, then ftown start with your usual options\\.`);
  await assert.rejects(runBridgeStart(args, launch, true, start), message);
  await assert.rejects(stopBridge(args), message);
  await assert.rejects(restartBridge(args, launch, waits), message);
  process.kill(next, 'SIGKILL');
  while (alive(next)) await new Promise(tick => { setTimeout(tick, 5); });
  await assert.rejects(runBridgeStart(args, launch, true, start), /^Error: started$/);
  assert.equal(await stopBridge(args), 0);
  await assert.rejects(restartBridge(args, launch, waits), /^Error: started$/);
});

test('restart fails and names the log when a bridge does not stop, stops early or is not ready', posix, async t => {
  const next = nextBridge(t);
  const waits = { exitMs: 0, readyMs: 0 };
  const hanging = await runningBridge(t, { status: 202, body: { pid: next } });
  await assert.rejects(hanging.restart([], waits), /old bridge \(PID \d+\) has not stopped yet.*bridge\.log/);
  const slow = await runningBridge(t, { status: 202, body: { pid: next } }, { restart: true }, () => slow.become(next, false));
  await assert.rejects(slow.restart([], waits), /not ready yet.*bridge\.log/);
  const other = await runningBridge(t, { status: 202, body: { pid: next } }, { restart: true }, () => other.become(process.pid));
  await assert.rejects(other.restart([], waits), /not ready yet/, 'a different bridge is not the result of this restart');
  const gone = realSpawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(gone, 'exit');
  const failed = await runningBridge(t, { status: 202, body: { pid: gone.pid } }, { restart: true }, () => failed.become(gone.pid!));
  await assert.rejects(failed.restart(), /stopped before it was ready, so no bridge is running now\. Run ftown start with your usual options.*bridge\.log/);
});

test('restart starts a bridge that is not running, with the given options', posix, async t => {
  const dir = dataDir(t);
  let started: string[] | undefined;
  const start = ((_file: string, args: string[]) => {
    started = args;
    return Object.assign(new EventEmitter(), { pid: 1, exitCode: 1, signalCode: null, unref() {} });
  }) as unknown as typeof spawn;
  await assert.rejects(restartBridge(['--force', '--no-allow-updates', '--data-dir', dir], launch, { start, startingMs: 0, exitMs: 0, readyMs: 0 }), /did not become ready/);
  assert.deepEqual(started!.slice(1), ['start', '--foreground', '--data-dir', dir, '--no-allow-updates']);
});

test('restart accepts no other option', async () => {
  for (const args of [['--local-only'], ['--bridge', 'desk'], ['--port=1'], ['--data-dir'], ['now']]) {
    await assert.rejects(restartBridge(args, launch), /does not accept.*run ftown stop, then ftown start with the new options/s);
  }
});
