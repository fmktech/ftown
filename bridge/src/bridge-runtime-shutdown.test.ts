import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { Command } from 'commander';
import { endWithBridge } from './program-state.js';
import { BridgeRestart, type BridgeRestartDeps } from './bridge-restart.js';
import { boundedStartupWait } from './bridge-runtime.js';
import type { BridgeLifecycle } from './local-api-server.js';
import { configureUpdateOptions, updateLaunch } from './update-options.js';

test('shutdown does not wait forever on startup work that never settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let over = false;
  const wait = boundedStartupWait(new Promise<void>(() => {}), 50).then(() => { over = true; });
  t.mock.timers.tick(49);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(over, false);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(over, true);
  await wait;
});

test('shutdown waits for startup work that settles, including a rejection', async () => {
  let done = false;
  await boundedStartupWait(new Promise<void>((resolve) => setTimeout(() => { done = true; resolve(); }, 10)), 5_000);
  assert.equal(done, true);
  await boundedStartupWait(Promise.reject(new Error('x')), 5_000);
});

/** Runs the bridge's own declarations of `names`, then `result`, with `known` in scope; every other name they use does nothing. */
function runtimeWith(names: string[], result: string, known: Record<string, unknown>): unknown {
  const tree = ts.createSourceFile('bridge-runtime.ts', readFileSync(new URL('./bridge-runtime.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let source = '';
  const visit = (node: ts.Node): void => {
    const declared = ts.isFunctionDeclaration(node) ? node.name?.text
      : ts.isVariableStatement(node) ? node.declarationList.declarations[0].name.getText(tree) : undefined;
    if (declared && names.includes(declared)) source += node.getText(tree) + '\n';
    ts.forEachChild(node, visit);
  };
  visit(tree);
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText.replace(/^"use strict";/, '');
  const inert: unknown = new Proxy(() => undefined, { get: (_target, key) => key === 'then' ? undefined : inert });
  const scope = new Proxy(known, { has: () => true, get: (target, key) => key === Symbol.unscopables ? undefined
    : key in target ? target[key as string] : key in globalThis ? globalThis[key as keyof typeof globalThis] : inert });
  return new Function('scope', `with (scope) { ${js}; return ${result}; }`)(scope);
}

for (const name of ['maintenance', 'deliveries']) {
  test(`shutdown waits for running ${name} before it closes the security service`, { timeout: 60_000 }, async () => {
    const steps: string[] = [], work = Promise.withResolvers<void>();
    const done = runtimeWith(['shutdown'], 'shutdown()', {
      shutdownRun: undefined, solo: null, boundedStartupWait: async () => {}, console: { log() {}, error() {} }, clearTimeout() {}, clearInterval() {},
      maintenance: { running: () => [] }, deliveries: { running: () => [] }, [name]: { running: () => [work.promise] },
      security: { close: async () => { steps.push('closed'); } },
    });
    await new Promise<void>(next => { setImmediate(next); });
    steps.push('work ends');
    work.resolve();
    await done;
    assert.deepEqual(steps, ['work ends', 'closed']);
  });
}

test('shutdown stops the port forwards before the links and waits for them before it closes the security service', { timeout: 60_000 }, async () => {
  const steps: string[] = [], work = Promise.withResolvers<void>();
  const done = runtimeWith(['shutdown'], 'shutdown()', {
    shutdownRun: undefined, solo: null, boundedStartupWait: async () => {}, console: { log() {}, error() {} }, clearTimeout() {}, clearInterval() {},
    maintenance: { running: () => [] }, deliveries: { running: () => [] },
    portForwarder: { close: () => { steps.push('forwards stop'); return work.promise.then(() => { steps.push('forwards stopped'); }); } },
    peerLinks: { closeAll: () => { steps.push('links closed'); } },
    security: { close: async () => { steps.push('closed'); } },
  });
  await new Promise<void>(next => { setImmediate(next); });
  steps.push('work ends');
  work.resolve();
  await done;
  assert.deepEqual(steps, ['forwards stop', 'links closed', 'work ends', 'forwards stopped', 'closed']);
});

test('the running bridge offers updates according to how it was started', { skip: process.platform === 'win32' }, () => {
  const wiring = (args: string[], background: boolean, known: Record<string, unknown> = {}) => {
    const program = configureUpdateOptions(new Command());
    program.parse(args, { from: 'user' });
    class BridgeUpdateCoordinator {
      constructor(readonly deps: { support(): string | null; restart: { background: boolean } }) {}
    }
    const { deps } = runtimeWith(['launch', 'updates'], 'updates', {
      program, updateLaunch, manager: { managed: false }, BridgeUpdateCoordinator, opts: {}, workspaceConfigured: true, networkLocalOnly: false, stopping: false, restart: { pending: false }, canonicalLaunch: true,
      process: { env: background ? { FTOWN_BACKGROUND_BRIDGE: '1' } : {}, platform: 'linux', cwd: () => '/' },
      realpathSync: (path: string) => path, join: () => '/', dataDir: '/data', defaultDataDir: '/data', ...known,
    }) as BridgeUpdateCoordinator;
    return [deps.support(), deps.restart.background];
  };
  assert.deepEqual(wiring([], true), [null, true]);
  assert.deepEqual(wiring([], false), ['not_enabled', false]);
  assert.deepEqual(wiring(['--allow-updates'], false), [null, false]);
  assert.deepEqual(wiring(['--no-allow-updates'], true), ['not_enabled', true]);
  assert.deepEqual(wiring([], false, { workspaceConfigured: false }), [null, false]);
  for (const known of [{ networkLocalOnly: true }, { stopping: true }, { restart: { pending: true } }]) assert.deepEqual(wiring([], true, known), ['not_enabled', true]);
  for (const known of [{ manager: { managed: true } }, { canonicalLaunch: false }, { opts: { solo: true } }, { dataDir: '/other' }]) assert.deepEqual(wiring([], true, known), ['unsupported_launch', true]);
});

test('the running bridge does not restart during an update or a shutdown', async t => {
  t.mock.method(console, 'log', () => {});
  const refusal = async (known: Record<string, unknown>) => {
    const { restart } = runtimeWith(['restart', 'launch', 'updateReserved', 'sessionsAtRestart'], '{ restart }', {
      BridgeRestart: class extends BridgeRestart {
        constructor(deps: BridgeRestartDeps) { super({ ...deps, platform: 'linux', entry: async () => '/cli.js', successor: async () => 7 }); }
      }, program: configureUpdateOptions(new Command()), updateLaunch, workspaceConfigured: true, commandName: 'ftown start', stopping: false, shutdownRun: undefined,
      process: { env: { FTOWN_BACKGROUND_BRIDGE: '1' }, argv: ['node', '/cli.js', 'start'] }, startEnvironment: {}, dataDir: '/data',
      ftownHome: '/data', recordRestart() {}, stopAfterReply() {}, updates: { inProgress: false }, assertUpdateReservationAllowed() {}, resurrectionComplete: true, watchReattachInFlight: new Set(),
      store: { listSessions: async () => [] }, runner: { canDetachForUpdate: () => true, mayHaveProgram: () => false }, endWithBridge, resurrection: { unreachable: new Set(['e']) }, ...known,
    }) as { restart: BridgeRestart };
    return (await restart.request({})).body.error;
  };
  assert.equal(await refusal({}), undefined, 'nothing stands in the way');
  for (const known of [{ updates: { inProgress: true } }, { assertUpdateReservationAllowed() { throw new Error('Update in progress'); } }])
    assert.match(await refusal(known) as string, /upgrade is in progress/);
  for (const known of [{ stopping: true }, { shutdownRun: Promise.resolve() }]) assert.match(await refusal(known) as string, /already stopping/);
  assert.match(await refusal({ commandName: 'ftown-bridge' }) as string, /foreground/);
  for (const known of [{ resurrectionComplete: false }, { watchReattachInFlight: new Set(['id']) }, { runner: { canDetachForUpdate: () => false } }])
    assert.match(await refusal(known) as string, /being restored/);
  const sessions = [{ id: 'a', status: 'running' }, { id: 'b', status: 'running', runtime: 'direct' }, { id: 'c', status: 'pending' }, { id: 'd', status: 'completed' }, { id: 'e', status: 'running' }];
  assert.match(await refusal({ store: { listSessions: async () => sessions }, listFtownTmuxSessions: () => ['a', 'b'] }) as string, /^2 direct sessions/);
});

test('the next bridge inherits the command line and the environment that this bridge was started with', () => {
  const startEnvironment = { SECRET: 'value' }, argv = ['node', '/cli.js', 'start', '--foreground', '--local-only'];
  const { deps } = runtimeWith(['restart', 'launch'], 'restart', {
    BridgeRestart: class { constructor(readonly deps: BridgeRestartDeps) {} }, program: configureUpdateOptions(new Command()), updateLaunch,
    workspaceConfigured: true, commandName: 'ftown start', dataDir: '/data', startEnvironment, process: { env: { FTOWN_DATA_DIR: '/data' }, argv },
  }) as { deps: BridgeRestartDeps };
  assert.equal(deps.env, startEnvironment);
  assert.deepEqual([deps.argv, deps.dataDir, deps.background], [argv.slice(2), '/data', false]);
  const env = { SECRET: 'value', FTOWN_BACKGROUND_BRIDGE: '1', FTOWN_STARTED_BY_UPDATE: '1' };
  assert.deepEqual(runtimeWith(['startEnvironment'], 'startEnvironment', { process: { env } }), env);
});

test('ftown stop is refused while a restart is pending', () => {
  const stop = (pending: boolean) => (runtimeWith(['lifecycle', 'stopAfterReply', 'updateReserved'], 'lifecycle', {
    stopping: false, restart: { pending }, updates: { inProgress: false }, assertUpdateReservationAllowed() {}, setImmediate() {},
  }) as BridgeLifecycle).stop();
  assert.deepEqual([stop(true), stop(false)], [false, true]);
});
