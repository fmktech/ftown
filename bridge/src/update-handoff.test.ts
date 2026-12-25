import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertUpdateReservationAllowed, clearAttempt, isFolderOpen, readAttempt, writeAttempt, readUpdateReceipt, reserveUpdate, selectUpdateLaunchEnvironment, waitForUpdateChild, writeUpdateReceipt } from './update-handoff.js';

describe('private update reservation and receipt', () => {
  it('enforces exclusive ownership and rejects setup in progress', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-reservation-')));
    try {
      const id = randomUUID(); const reservation = await reserveUpdate(home, id);
      assert.throws(() => assertUpdateReservationAllowed(home), /in progress/);
      await assert.rejects(reserveUpdate(home, randomUUID()));
      assert.equal(statSync(join(home, '.ftown', 'update-reservation.json')).mode & 0o077, 0);
      await reservation.release(); assert.doesNotThrow(() => assertUpdateReservationAllowed(home));
      mkdirSync(join(home, '.ftown', 'setup.lock'));
      await assert.rejects(reserveUpdate(home, randomUUID()), /Setup is in progress/);
      assert.doesNotThrow(() => assertUpdateReservationAllowed(home));
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('preserves malformed and symlink reservations and refuses foreign release', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-reservation-')));
    try {
      const ftown = join(home, '.ftown'); mkdirSync(ftown, { mode: 0o700 });
      const path = join(ftown, 'update-reservation.json'); writeFileSync(path, '{}', { mode: 0o600 });
      await assert.rejects(reserveUpdate(home, randomUUID())); assert.equal(readFileSync(path, 'utf8'), '{}');
      rmSync(path); const target = join(home, 'external'); writeFileSync(target, 'sentinel'); symlinkSync(target, path);
      await assert.rejects(reserveUpdate(home, randomUUID())); assert.equal(readFileSync(target, 'utf8'), 'sentinel');
      rmSync(path); const reservation = await reserveUpdate(home, randomUUID());
      const record = JSON.parse(readFileSync(path, 'utf8')); record.token = 'a'.repeat(64);
      writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
      await assert.rejects(reservation.release(), /ownership lost/); assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'a'.repeat(64));
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('reclaims a proven-dead reservation without accepting malformed or live owners', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-dead-owner-')));
    try {
      const ftown = join(home, '.ftown'); mkdirSync(ftown, { mode: 0o700 });
      const path = join(ftown, 'update-reservation.json');
      const deadPid = 2147483647;
      assert.throws(() => process.kill(deadPid, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH');
      writeFileSync(path, JSON.stringify({ schema: 1, operationId: randomUUID(), ownerPid: deadPid, token: 'a'.repeat(64) }), { mode: 0o600 });
      assert.doesNotThrow(() => assertUpdateReservationAllowed(home));
      const fresh = await reserveUpdate(home, randomUUID()); await fresh.release();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('recovers a dead exact guard and preserves live or unknown guard ownership', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-guard-')));
    try {
      const ftown = join(home, '.ftown'); mkdirSync(ftown, { mode: 0o700 }); const guard = join(ftown, 'update-reservation.guard');
      const dead = 2147483647; assert.throws(() => process.kill(dead, 0), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ESRCH');
      const token = 'a'.repeat(32); mkdirSync(guard, { mode: 0o700 });
      writeFileSync(join(guard, `owner-${dead}-${token}.json`), JSON.stringify({ pid: dead, token }), { mode: 0o600 });
      assert.doesNotThrow(() => assertUpdateReservationAllowed(home));
      const reservation = await reserveUpdate(home, randomUUID()); await reservation.release();
      mkdirSync(guard, { mode: 0o700 });
      const liveMarker = join(guard, `owner-${process.pid}-${token}.json`);
      writeFileSync(liveMarker, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
      assert.throws(() => assertUpdateReservationAllowed(home), /changing/); await assert.rejects(reserveUpdate(home, randomUUID()));
      assert.equal(statSync(liveMarker).isFile(), true);
      rmSync(guard, { recursive: true }); mkdirSync(guard, { mode: 0o700 });
      assert.throws(() => assertUpdateReservationAllowed(home), /Unknown/); await assert.rejects(reserveUpdate(home, randomUUID()));
      assert.equal(statSync(guard).isDirectory(), true);
      const malformed = join(guard, `owner-${dead}-${token}.json`);
      writeFileSync(malformed, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
      assert.throws(() => assertUpdateReservationAllowed(home), /Unknown/); await assert.rejects(reserveUpdate(home, randomUUID()));
      assert.equal(statSync(malformed).isFile(), true);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('bounds child termination proof when close never arrives', async () => {
    const missing = new EventEmitter() as ChildProcess; let stopped = 0;
    await assert.rejects(waitForUpdateChild(missing, () => { stopped++; }, 5, 5), (e: unknown) => (e as { code?: string }).code === 'update_process_uncertain');
    assert.equal(stopped, 1);
    const exited = new EventEmitter() as ChildProcess;
    await assert.rejects(waitForUpdateChild(exited, () => { exited.emit('close', null); }, 5, 5), (e: unknown) => (e as { code?: string }).code !== 'update_process_uncertain');
  });
  it('begins where others may read ~/.ftown, and not where they may change it', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-rights-'))), ftown = join(home, '.ftown');
    try {
      mkdirSync(ftown); chmodSync(home, 0o750);
      for (const [mode, open] of [[0o700, false], [0o755, false], [0o775, true], [0o707, true]] as const) {
        chmodSync(ftown, mode);
        assert.equal(isFolderOpen(home), open, mode.toString(8));
        if (open) await assert.rejects(reserveUpdate(home, randomUUID()), { message: 'Other users of this computer can change ~/.ftown. Run: chmod 700 ~/.ftown' });
        else await (await reserveUpdate(home, randomUUID())).release();
        assert.equal(statSync(ftown).mode & 0o777, mode, 'nobody changes the rights but the user');
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('remembers the version that is being tried, apart from the receipt, and says when nobody can read that', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-attempt-')));
    try {
      const file = join(home, '.ftown', 'update-attempt.json'), attempt = { schema: 1 as const, version: '2.0.0', from: '1.0.0', at: 'now' };
      assert.equal(readAttempt(home), null);
      mkdirSync(join(home, '.ftown'), { mode: 0o700 });
      writeAttempt(home, attempt); assert.deepEqual(readAttempt(home), attempt);
      for (const content of ['', '{}', 'null', '{"schema":2}']) { writeFileSync(file, content, { mode: 0o600 }); assert.equal(readAttempt(home), 'unreadable', content); }
      clearAttempt(home); clearAttempt(home); assert.equal(readAttempt(home), null);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('preserves only the explicit trusted-LAN opt-in in addition to nonsecret launch settings', () => {
    const selected = selectUpdateLaunchEnvironment({ PATH: '/bin', FTOWN_ALLOW_INSECURE_API: '1', FTOWN_TOKEN: 'secret', NODE_OPTIONS: '--inspect', NPM_CONFIG_REGISTRY: 'unsafe', LANG: 'en_US' });
    assert.deepEqual(selected, { PATH: '/bin', FTOWN_ALLOW_INSECURE_API: '1', LANG: 'en_US' });
    assert.deepEqual(selectUpdateLaunchEnvironment({ FTOWN_ALLOW_INSECURE_API: '0' }), {});
  });
  it('keeps a port forwarding refusal across an update restart', () => {
    assert.deepEqual(selectUpdateLaunchEnvironment({ PATH: '/bin', FTOWN_PORT_FORWARD: '0', FTOWN_TOKEN: 'secret' }), { PATH: '/bin', FTOWN_PORT_FORWARD: '0' });
  });
  it('keeps the settings of the user and drops keys and what belongs to one process', () => {
    const settings = Object.fromEntries([
      'FTOWN_DIRECT_ADDRESS', 'FTOWN_DISABLE_BRIDGE_EXEC', 'FTOWN_MAX_TERMINAL_LOG_BYTES', 'FTOWN_NO_AUTO_UPDATE', 'FTOWN_NO_COLOR',
      'FTOWN_PEER_FORWARD', 'FTOWN_PEER_HYBRID_TLS', 'FTOWN_PEER_LAN_ADDRESSES', 'FTOWN_PEER_LAN_PORT', 'FTOWN_PROJECT_DIR',
      'FTOWN_QUOTA_GROK_NO_REFRESH', 'FTOWN_QUOTA_OPENCODE_PROVIDERS', 'FTOWN_SKIP_PATH_SETUP', 'FTOWN_WORKSPACE_BROWSER_BIND',
      'FTOWN_WORKSPACE_BROWSER_CERT', 'FTOWN_WORKSPACE_BROWSER_KEY', 'FTOWN_WORKSPACE_BROWSER_ORIGIN', 'FTOWN_WORKSPACE_ENROLLMENT_PORT',
      'FTOWN_WORKSPACE_NATIVE_PORT', 'FTOWN_WORKSPACE_PRESENCE', 'SSH_AUTH_SOCK', 'NODE_EXTRA_CA_CERTS',
      'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
      'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
    ].map(name => [name, 'value']));
    const dropped = Object.fromEntries([
      'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ZAI_API_TOKEN', 'FTOWN_BACKGROUND_BRIDGE', 'FTOWN_BRIDGE_POINTER', 'FTOWN_DATA_DIR',
      'FTOWN_HOOK_PORT', 'FTOWN_HOOK_TOKEN', 'FTOWN_PARENT_SESSION_ID', 'FTOWN_SESSION_ID', 'FTOWN_UPDATE_CAPABILITY', 'FTOWN_UPDATE_CONTEXT',
      'FTOWN_UPGRADE_DONE', 'FTOWN_VERSION',
    ].map(name => [name, 'value']));
    assert.deepEqual(selectUpdateLaunchEnvironment({ ...settings, ...dropped }), settings);
  });
  it('writes and reads a private atomic receipt with exact operation identity', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ftown-receipt-'))); const root = join(home, '.ftown', 'updates');
    try {
      const id = randomUUID(); const receipt = { schema: 1 as const, bridgeId: 'bridge', operation: { id, targetVersion: '1.2.3', phase: 'staging' as const, startedAt: '2026-10-28T00:00:00.000Z', updatedAt: '2026-10-28T00:00:00.000Z', error: null } };
      await writeUpdateReceipt(root, receipt); assert.deepEqual(await readUpdateReceipt(root), receipt);
      assert.equal(statSync(join(root, 'operation.json')).mode & 0o077, 0);
      await assert.rejects(writeUpdateReceipt(root, { ...receipt, operation: { ...receipt.operation, targetVersion: 'latest' } }));
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
