import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import ts from 'typescript';

const VERSION = '1.2.3';
const IDENTITY = { bridgeId: 'bridge', ownerId: 'owner', endpointId: 'endpoint' };
const KEPT = {
  FTOWN_PEER_FORWARD: '0', FTOWN_DISABLE_BRIDGE_EXEC: '1', FTOWN_MAX_TERMINAL_LOG_BYTES: '1000', FTOWN_PROJECT_DIR: '/projects',
  SSH_AUTH_SOCK: '/agent.sock', TMUX_TMPDIR: '/tmux', HTTPS_PROXY: 'http://user:proxy-secret@proxy.example:8080', no_proxy: 'localhost',
  CLAUDE_CONFIG_DIR: '/config/claude', CODEX_HOME: '/config/codex', OPENCODE_CONFIG_DIR: '/config/opencode', PI_CODING_AGENT_DIR: '/config/pi',
  XDG_CONFIG_HOME: '/config/xdg', XDG_DATA_HOME: '/data/xdg', XDG_CACHE_HOME: '/cache/xdg',
};

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function until<T>(check: () => T | undefined | false): Promise<T> {
  for (;;) {
    try { const value = check(); if (value) return value; } catch { /* Not written yet. */ }
    await delay(25);
  }
}

/** Runs the real helper between a bridge that exits and an installed stand-in that records how it was started. */
async function update(t: { after(fn: () => void): void }, background: boolean) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-handoff-')));
  let helperPid: number | undefined;
  t.after(() => {
    if (helperPid && alive(helperPid)) process.kill(helperPid, 'SIGKILL');
    rmSync(home, { recursive: true, force: true });
  });
  const module = join(home, 'code', 'update-handoff.js');
  const operationId = randomUUID();
  const stagingRoot = join(home, '.ftown', 'updates');
  const jobDir = join(stagingRoot, operationId);
  const packageRoot = join(jobDir, 'install', 'node_modules', 'ftown');
  const packageEntry = join(packageRoot, 'dist', 'ftown-cli.js');
  const cli = join(home, '.ftown', 'cli');
  for (const dir of [join(home, 'code'), join(packageRoot, 'dist'), join(cli, 'dist')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'code', 'package.json'), '{"type":"module"}');
  writeFileSync(module, ts.transpileModule(readFileSync(new URL('./update-handoff.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  writeFileSync(join(jobDir, 'owner.json'), JSON.stringify({ operationId, version: VERSION }), { mode: 0o600 });
  writeFileSync(join(packageRoot, 'package.json'), '{"type":"module"}');
  writeFileSync(packageEntry, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(home, 'setup.json'))}, JSON.stringify(process.env));`);
  writeFileSync(join(cli, 'package.json'), JSON.stringify({ type: 'module', version: VERSION, ftownUpdateProtocol: 1 }));
  // What the helper loads from the version it may go back to; way-back-process.test.ts goes back for real.
  writeFileSync(join(cli, 'dist', 'way-back.js'), 'export const goBack = () => "nothing";');
  writeFileSync(join(cli, 'dist', 'ftown-cli.js'), `import { writeFileSync } from 'node:fs';
import { reportUpdateReady } from ${JSON.stringify(module)};
writeFileSync(${JSON.stringify(join(home, 'launch.json'))}, JSON.stringify({ env: process.env, args: process.argv.slice(2) }));
await reportUpdateReady(${JSON.stringify({ version: VERSION, ...IDENTITY })});
process.exit(0);`);
  const now = new Date().toISOString();
  const receipt = { schema: 1, bridgeId: IDENTITY.bridgeId, operation: { id: operationId, targetVersion: VERSION, phase: 'restarting', startedAt: now, updatedAt: now, error: null } };
  const restart = { mode: 'workspace', background, home, dataDir: join(home, '.ftown', 'data'), cwd: home, apiUrl: 'http://localhost', ...IDENTITY };
  const old = join(home, 'code', 'old-bridge.js');
  writeFileSync(old, `import { readFileSync } from 'node:fs';
import { prepareHandoff, reserveUpdate, writeUpdateReceipt } from './update-handoff.js';
await reserveUpdate(${JSON.stringify(home)}, ${JSON.stringify(operationId)});
await writeUpdateReceipt(${JSON.stringify(stagingRoot)}, ${JSON.stringify(receipt)});
const handoff = await prepareHandoff(${JSON.stringify({ protocol: 1, operationId, targetVersion: VERSION, jobDir, packageRoot, packageEntry })}, ${JSON.stringify(restart)}, new AbortController().signal);
const { ownerPid } = JSON.parse(readFileSync(${JSON.stringify(join(home, '.ftown', 'update-reservation.json'))}, 'utf8'));
await new Promise(sent => process.send(ownerPid, sent));
await handoff.commit();
process.exit(0);`);
  const bridge = fork(old, [], { cwd: home, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: {
    HOME: home, PATH: process.env.PATH, FTOWN_BACKGROUND_BRIDGE: '1', FTOWN_SESSION_ID: 'session', ANTHROPIC_API_KEY: 'provider-secret', ...KEPT,
  } });
  bridge.on('message', pid => { helperPid = pid as number; });
  assert.equal(await new Promise(done => bridge.once('exit', done)), 0);
  const phase = await until(() => {
    const { operation } = JSON.parse(readFileSync(join(stagingRoot, 'operation.json'), 'utf8')) as typeof receipt;
    return operation.phase !== 'restarting' && operation.phase;
  });
  assert.equal(phase, 'succeeded');
  await until(() => !alive(helperPid!));
  const read = (name: string) => JSON.parse(readFileSync(join(home, name), 'utf8'));
  return { home, setup: read('setup.json') as NodeJS.ProcessEnv, ...read('launch.json') as { env: NodeJS.ProcessEnv; args: string[] } };
}

for (const background of [true, false]) {
  test(`an updated ${background ? 'background' : 'attached'} bridge starts with the settings and mode it had`,
    { skip: process.platform === 'win32', timeout: 120_000 }, async t => {
      const { home, env, setup, args } = await update(t, background);
      assert.deepEqual([env.FTOWN_BACKGROUND_BRIDGE, env.FTOWN_STARTED_BY_UPDATE], background ? ['1', undefined] : [undefined, '1']);
      for (const [name, value] of Object.entries(KEPT)) {
        assert.equal(env[name], value, name);
        assert.equal(setup[name], value, `${name} during setup`);
      }
      assert.equal(env.FTOWN_SESSION_ID, undefined);
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.deepEqual(args.slice(0, 2), ['start', '--allow-updates']);
      // A proxy URL can hold a password, so it may travel only from process to process.
      for (const file of readdirSync(join(home, '.ftown'), { recursive: true, withFileTypes: true })) {
        if (file.isFile()) assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), /proxy-secret/, file.name);
      }
    });
}
