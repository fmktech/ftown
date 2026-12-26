import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { installation, LOCAL, skip } from './bridge-process-fixtures.test.js';
import { SessionStore } from './session-store.js';

/** Newer than any real version. */
const NEW = '999.0.0', WORKER = '0f4c0b52-6a5e-4a53-9a07-3d5e1c9b7a10';

/**
 * A real bridge updates itself to a copy of its own package with another number. Not real are the download, GitHub, and the
 * time at which the update is ready: a file says when.
 */
test('an update does not wait for a card that waits for its pull request', { skip, timeout: 240_000 }, async t => {
  const f = await installation(t);
  const change = (file: string, ...pairs: string[]) => {
    const path = join(f.ftown, 'cli/dist', file);
    let code = readFileSync(path, 'utf8');
    for (let index = 0; index < pairs.length; index += 2) { assert.equal(code.split(pairs[index]).length, 2, pairs[index]); code = code.replace(pairs[index], () => pairs[index + 1]); }
    writeFileSync(path, code);
  };
  const { engines } = JSON.parse(readFileSync(join(f.ftown, 'cli/package.json'), 'utf8')) as { engines: { node: string } };
  const [go, waits] = ['go', 'waits'].map(name => join(f.root, name));
  writeFileSync(join(f.bin, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const checks = { state: 'OPEN', merged: false, headRefOid: 'head', commits: { nodes: [{ commit: { oid: 'head', statusCheckRollup: { state: 'SUCCESS', contexts: { totalCount: 1, nodes: [{ name: 'unit', conclusion: 'SUCCESS', checkSuite: { databaseId: 1 } }] } } } }] } };
  writeFileSync(join(f.bin, 'gh'), `#!${process.execPath}\nprocess.stdin.resume().on('end', () => console.log(${JSON.stringify(JSON.stringify({ data: { r0: { pullRequest: checks }, rateLimit: { cost: 1, remaining: 5000, resetAt: '2030-01-01T00:00:00Z' } } }))}));\n`, { mode: 0o755 });
  // No result is young enough and no wait too long, so the second card waits for sure.
  change('pull-request-status.js', 'const FRESH_FOR = 15_000;', 'const FRESH_FOR = 0;', 'FRESH_FOR_WANTED = 25_000', 'FRESH_FOR_WANTED = 0',
    'await this.wait(ms, signal);', `{ (await import('node:fs')).writeFileSync(${JSON.stringify(waits)}, ''); await this.wait(ms, signal); }`);
  change('bridge-runtime.js', 'resolve: resolveStableRelease,', `resolve: async () => ({ version: '${NEW}', nodeEngine: '${engines.node}', gitHead: '', tarballUrl: '', integrity: '' }),`,
    '() => prepareRelease(release, { operationId, stagingRoot, signal })', `async () => {
      const fs = await import('node:fs'), { join } = await import('node:path');
      while (!fs.existsSync(${JSON.stringify(go)})) await new Promise(resolve => setTimeout(resolve, 20));
      const cli = join(updateHome, '.ftown/cli'), jobDir = join(stagingRoot, operationId), modules = join(jobDir, 'install/node_modules'), packageRoot = join(modules, 'ftown');
      fs.mkdirSync(modules, { recursive: true, mode: 0o700 });
      fs.cpSync(join(cli, 'node_modules'), modules, { recursive: true });
      fs.cpSync(cli, packageRoot, { recursive: true, filter: path => path !== join(cli, 'node_modules') });
      const info = join(packageRoot, 'package.json');
      fs.writeFileSync(info, JSON.stringify({ ...JSON.parse(fs.readFileSync(info, 'utf8')), version: '${NEW}' }));
      fs.writeFileSync(join(jobDir, 'owner.json'), JSON.stringify({ operationId, version: '${NEW}' }), { mode: 0o600 });
      fs.chmodSync(jobDir, 0o700);
      return { protocol: 1, operationId, targetVersion: '${NEW}', jobDir, packageRoot, packageEntry: join(packageRoot, 'dist/ftown-cli.js') };
    }`, '}, 30 * 60_000);\n        autoUpdateTimer', '}, 100);\n        autoUpdateTimer');

  const started = await f.cli(['start', '--background', ...LOCAL.filter(option => option !== '--no-update')], { FTOWN_NO_AUTO_UPDATE: '' });
  assert.equal(started.code, 0, started.output);
  await f.settled();
  const old = f.pointer()!;
  await new SessionStore(old.dataDir).saveSession({ id: WORKER, name: 'worker', command: 'claude', status: 'completed', bridgeId: JSON.parse(readFileSync(join(f.ftown, 'bridge.json'), 'utf8')).bridgeId,
    createdAt: '2026-12-26T12:00:00.000Z', updatedAt: '2026-12-26T12:00:00.000Z', requireGreenPr: true, pullRequestUrl: 'https://github.com/org/repo/pull/1' });
  const done = () => f.cli(['status', 'set', '--state', 'done', '--headline', 'ready'], { FTOWN_SESSION_ID: WORKER }, f.installed);
  // The first look; GitHub says passed only at the second one.
  assert.match((await done()).output, /PR checks are in_progress/);
  const waiting = done();
  await f.until('the card waits', () => existsSync(waits));
  writeFileSync(go, '');
  assert.match((await waiting).output, /retry in ~1 min/);
  const now = await f.until('the new bridge is ready', async () => {
    const current = f.pointer();
    const state = current && current.pid !== old.pid && await f.request(current).then(answer => answer.json(), () => undefined) as { ready?: boolean; version?: string } | undefined;
    return state?.ready && state;
  });
  assert.equal(now.version, NEW);
  assert.doesNotMatch(f.log(), /Update to 999\.0\.0 not started/, 'at the first try');
  assert.equal((await new SessionStore(old.dataDir).loadSession(WORKER))?.card, undefined, 'the card was not written');
});
