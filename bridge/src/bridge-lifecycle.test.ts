import assert from 'node:assert/strict';
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Command } from 'commander';
import { runBridgeStart } from './bridge-lifecycle.js';
import { resolveFtownHome } from './ftown-home.js';
import { configureUpdateOptions, updateLaunch } from './update-options.js';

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
    assert.equal(await output(option), `${running}\n${option} was not applied. Run ftown stop first, then start the bridge with it.`);
  }
  assert.match(await output('--allow-updates', '--no-allow-updates'), /^--no-allow-updates was not applied/m);
});
