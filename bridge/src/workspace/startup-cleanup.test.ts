import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { acquireBridgeInstance } from '../bridge-instance.js';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { REQUIRED_RUNTIME_FILES, REQUIRED_SETUP_ASSETS } from '../installation-manifest.js';
import { writeSetupState } from '../setup-state.js';
import { bindLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { createSigningKey, digest, installWriter } from './authority.js';
import { localWorkspaceMember } from './device.js';

async function preparedInstallation(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'ftown-start-'));
  const data = join(home, '.ftown', 'data'), config = join(home, 'opencode');
  t.after(() => rm(home, { recursive: true, force: true }));
  const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  writeSetupState({ schema: 1, packageVersion: version, completedMigrations: [] }, home);
  for (const asset of REQUIRED_SETUP_ASSETS) {
    const path = join(home, '.ftown', asset);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, asset === 'cli/installation.json' ? JSON.stringify({ schema: 1, packageVersion: version, files: REQUIRED_RUNTIME_FILES }) : 'asset');
  }
  await mkdir(join(config, 'skills'), { recursive: true });
  await symlink(relative(join(config, 'skills'), join(home, '.ftown', 'skills', 'ftown')), join(config, 'skills', 'ftown'));
  return { home, data, env: { PATH: process.env.PATH, HOME: home, OPENCODE_CONFIG_DIR: config, XDG_CONFIG_HOME: join(home, 'config') } };
}

test('default startup requires workspace enrollment before opening a listener or changing a saved identity', async t => {
  const { home, data, env } = await preparedInstallation(t);
  await mkdir(data, { recursive: true });
  const start = () => promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/ftown-cli.ts', 'start', '--foreground', '--data-dir', data], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), env, timeout: 20_000,
  });
  for (const enrolledInOldAccount of [false, true]) {
    if (enrolledInOldAccount) await writeFile(join(data, 'bridge-id'), 'old-bridge');
    await assert.rejects(start(), /ftown init.*ftown join.*ftown workspace cutover inspect/);
    for (const missing of [join(data, 'local-api-port'), join(home, '.ftown', 'bridge.json')]) {
      await assert.rejects(readFile(missing), { code: 'ENOENT' });
    }
    if (enrolledInOldAccount) assert.equal(await readFile(join(data, 'bridge-id'), 'utf8'), 'old-bridge');
    else await assert.rejects(readFile(join(data, 'bridge-id')), { code: 'ENOENT' });
  }
});

test('Solo rotation replaces the stored key while its bridge owns the data directory', async t => {
  const { data, env } = await preparedInstallation(t);
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/ftown-cli.ts', 'start', '--solo', '--data-dir', data, ...args], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), env, timeout: 20_000,
  });
  const keyHash = join(data, 'solo', 'access-key-hash');
  await cli('--rotate-key');
  const original = await readFile(keyHash, 'utf8');
  const owner = await acquireBridgeInstance(data);
  try {
    const { stdout } = await cli('--rotate-key');
    const raw = stdout.match(/#k=([a-f0-9]{64})/)?.[1];
    assert.ok(raw, 'the operator receives the new key');
    const rotated = await readFile(keyHash, 'utf8');
    assert.equal(rotated.trim(), createHash('sha256').update(raw).digest('hex'));
    assert.notEqual(rotated, original);
    await assert.rejects(cli('--no-update'), /already running/);
    await mkdir(join(data, 'workspace-v3'));
    await writeFile(join(data, 'workspace-v3', 'reenrollment.pending'), 'pending');
    await assert.rejects(cli('--rotate-key'), /re-enrollment is interrupted/);
    assert.equal(await readFile(keyHash, 'utf8'), rotated);
  } finally { owner.close(); }
});

test('a late listener bind failure releases bridge listeners, pointer and ownership before an embedded caller regains control', { timeout: 30_000 }, async t => {
  const { home, data, env } = await preparedInstallation(t);
  const root = createSigningKey(), workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const self = await localWorkspaceMember(data, workspaceId, { lan: { host: '127.0.0.1', port: 47641 } });
  installWriter(data, root, self, 'strict');
  await bindLedgerIdentity(data, workspaceId);
  const occupied = createServer();
  await new Promise<void>((resolve, reject) => { occupied.once('error', reject); occupied.listen(0, '127.0.0.1', resolve); });
  t.after(() => occupied.close());
  const bound = occupied.address();
  assert.ok(bound && typeof bound !== 'string');
  // Exercise the actual entry point in a fresh process with an isolated home. Counting process exit alone would miss a leaked lock in an embedding.
  const child = `
    import assert from 'node:assert/strict';
    import { existsSync, readFileSync } from 'node:fs';
    import { createServer } from 'node:net';
    import { join } from 'node:path';
    import { runBridge } from './src/index.ts';
    import { acquireReadyWorkspaceBridgeInstance } from './src/workspace/cutover.ts';
    const dir = process.argv[1];
    await assert.rejects(runBridge(['--local-only', '--data-dir', dir]), { code: 'EADDRINUSE' });
    (await acquireReadyWorkspaceBridgeInstance(dir)).close();
    assert.equal(existsSync(join(process.env.HOME, '.ftown', 'bridge.json')), false);
    const test = createServer();
    await new Promise((resolve, reject) => { test.once('error', reject); test.listen(Number(readFileSync(join(dir, 'local-api-port'), 'utf8')), '127.0.0.1', resolve); });
    await new Promise(resolve => test.close(resolve));
    console.log('partial startup released');
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', child, data], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), timeout: 20_000,
    env: { ...env,
      FTOWN_PEER_LAN_PORT: '0', FTOWN_WORKSPACE_ENROLLMENT_PORT: '0', FTOWN_WORKSPACE_NATIVE_PORT: String(bound.port) },
  });
  assert.match(stdout, /partial startup released/);
});
