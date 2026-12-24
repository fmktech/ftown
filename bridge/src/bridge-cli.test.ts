import '../../scripts/test-env/isolate-process.mjs';
import { isolatedEnv } from '../../scripts/test-env/real-config-env.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const bridgeRoot = fileURLToPath(new URL('..', import.meta.url));

test('ftown-bridge uses the hosted API when --api-url is omitted', () => {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/index.ts', '--help'],
    { cwd: bridgeRoot, encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--api-url <url>/);
  assert.match(result.stdout.replace(/\s+/g, ' '), /default: "https:\/\/ftown\.ia\.br"/);
});


test('local browser commands are available before cloud onboarding', () => {
  for (const args of [['pair', '--help'], ['devices', '--help'], ['revoke', '--help']]) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args],
      { cwd: bridgeRoot, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--data-dir/);
    assert.doesNotMatch(result.stdout, /Authenticating|device pairing/);
  }
});

test('unsupported Node runtimes fail before loading the bridge or changing enrolment during startup', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-node-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = join(dir, 'preflight.mjs');
  writeFileSync(preload, `
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    import crypto from 'node:crypto';
    if (process.env.MISSING_KEM === '1') {
      crypto.encapsulate = undefined;
      syncBuiltinESMExports();
    } else Object.defineProperty(process.versions, 'node', { value: '22.23.4' });
    registerHooks({ resolve(specifier, context, next) {
      if (['node:sqlite','node-pty','node-datachannel'].includes(specifier)) throw Error('native dependency loaded before runtime preflight');
      return next(specifier, context);
    } });
  `);
  for (const [entry, args, missingKem] of [
    ['ftown-cli', [], false], ['ftown-cli', ['start', '--solo'], true], ['ftown-cli', ['init'], false],
    ['ftown-cli', ['join', 'fixture'], false], ['ftown-cli', ['setup', '--repair'], false], ['index', ['--local'], false],
    ['index', ['--help'], true],
  ] as const) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', preload, 'src/' + entry + '.ts', ...args],
      { cwd: bridgeRoot, encoding: 'utf8', env: isolatedEnv(dir, { MISSING_KEM: missingKem ? '1' : '0' }) });
    const help = (args as readonly string[]).includes('--help');
    assert.equal(result.status, help ? 0 : 1, result.stderr);
    assert.match(help ? result.stdout : result.stderr, missingKem ? /could not perform ML-KEM-1024/ : /Unsupported Node.js v22.23.4/);
    assert.deepEqual(readdirSync(dir), ['preflight.mjs']);
  }
});
