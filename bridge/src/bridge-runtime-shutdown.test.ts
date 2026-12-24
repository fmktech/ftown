import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { Command } from 'commander';
import { boundedStartupWait } from './bridge-runtime.js';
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
      program, updateLaunch, BridgeUpdateCoordinator, opts: {}, workspaceConfigured: true, networkLocalOnly: false, stopping: false, canonicalLaunch: true,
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
  for (const known of [{ networkLocalOnly: true }, { stopping: true }]) assert.deepEqual(wiring([], true, known), ['not_enabled', true]);
  for (const known of [{ canonicalLaunch: false }, { opts: { solo: true } }, { dataDir: '/other' }]) assert.deepEqual(wiring([], true, known), ['unsupported_launch', true]);
});
