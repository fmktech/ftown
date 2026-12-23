import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { boundedStartupWait } from './bridge-runtime.js';

test('shutdown does not wait forever on startup work that never settles', async () => {
  const started = Date.now();
  await boundedStartupWait(new Promise<void>(() => {}), 50);
  assert.ok(Date.now() - started < 2_000);
});

test('shutdown waits for startup work that settles, including a rejection', async () => {
  let done = false;
  await boundedStartupWait(new Promise<void>((resolve) => setTimeout(() => { done = true; resolve(); }, 10)), 5_000);
  assert.equal(done, true);
  await boundedStartupWait(Promise.reject(new Error('x')), 5_000);
});

/** Runs the bridge's own shutdown() with `known` in scope; every other name it uses does nothing. */
function shutdownWith(known: Record<string, unknown>): Promise<void> {
  const tree = ts.createSourceFile('bridge-runtime.ts', readFileSync(new URL('./bridge-runtime.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let source = '';
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'shutdown') source = node.getText(tree);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText.replace(/^"use strict";/, '');
  const inert: unknown = new Proxy(() => undefined, { get: (_target, key) => key === 'then' ? undefined : inert });
  const scope = new Proxy(known, { has: () => true, get: (target, key) => key === Symbol.unscopables ? undefined
    : key in target ? target[key as string] : key in globalThis ? globalThis[key as keyof typeof globalThis] : inert });
  return new Function('scope', `with (scope) { ${js}; return shutdown(); }`)(scope) as Promise<void>;
}

for (const name of ['maintenance', 'deliveries']) {
  test(`shutdown waits for running ${name} before it closes the security service`, { timeout: 60_000 }, async () => {
    const steps: string[] = [], work = Promise.withResolvers<void>();
    const done = shutdownWith({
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
  const done = shutdownWith({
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
