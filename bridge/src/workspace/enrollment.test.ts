import '../../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as pty from 'node-pty';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  activeWriter,
  challenge,
  put,
  transaction,
  exportWorkspaceState,
  importWorkspaceState,
  prepareWorkspaceHandoff,
  readWorkspace,
  requireWorkspaceMember,
  revokeWorkspaceMember,
  signPq,
} from './authority.js';
import {
  initializeWorkspace,
  recoverWorkspace,
  acceptWorkspaceHandoff,
  localWorkspaceMember,
} from './device.js';
import {
  approveWorkspaceJoin,
  beginWorkspaceJoin,
  cancelWorkspaceInvite,
  createWorkspaceInvite,
  listWorkspaceInvites,
  submitWorkspaceProof,
  workspaceJoinReceipt,
} from './enrollment.js';
import {
  joinNativeWorkspace,
  nativeLocator,
  parseNativeLocator,
  startWorkspaceEnrollmentListener,
  refreshWorkspaceFromWriter,
} from './listener.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../ftown-cli.ts', import.meta.url));
const phrase = 'disposable fixture passphrase';
async function cliJson<T>(dir: string, ...args: string[]): Promise<T> {
  const { stdout } = await execute(process.execPath, ['--import', 'tsx', cli, ...args, '--data-dir', dir], {
    timeout: 20_000,
  });
  return JSON.parse(stdout) as T;
}
function fixture(t: { after(fn: () => void): void }) {
  const base = mkdtempSync(join(tmpdir(), 'ftown-workspace-enrollment-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const kit = join(base, 'kit'),
    writer = join(base, 'writer'),
    peer = join(base, 'peer'),
    pass = join(base, 'secret-file');
  writeFileSync(pass, phrase, { mode: 0o600 });
  return { base, kit, writer, peer, pass };
}
async function pending(writer: string, device: string, label: string) {
  const invite = createWorkspaceInvite(writer, { role: 'bridge' });
  const member = await localWorkspaceMember(device, invite.workspaceId, { label });
  const secret = { inviteId: invite.inviteId, secret: invite.secret };
  const query = { ...secret, member, nonce: randomBytes(32).toString('base64url') };
  const first = beginWorkspaceJoin(writer, query);
  const proof = signPq(loadPeerPqIdentity(device)!.key, Buffer.from(first.challenge, 'base64url'));
  await submitWorkspaceProof(writer, { ...secret, requestId: first.requestId, proof });
  return { invite, member, query, first, proof, receipt: { ...secret, requestId: first.requestId } };
}
test('interactive invitations give native clients an enrollment command and a separate browser step', async t => {
  const f = fixture(t);
  const state = await initializeWorkspace(f.writer, f.kit, phrase, 'strict');
  const child = pty.spawn(process.execPath,
    ['--import', 'tsx', cli, 'invite', '--role', 'client', '--host', '127.0.0.1', '--data-dir', f.writer],
    { cols: 300, rows: 24 });
  let output = '';
  child.onData(chunk => { output += chunk; });
  const { exitCode } = await new Promise<{ exitCode: number }>(resolve => child.onExit(resolve));
  assert.equal(exitCode, 0);
  const command = /ftown client enroll '([^']+)'/.exec(output);
  assert.ok(command, 'Expected a copyable client enrollment command');
  assert.doesNotMatch(output, /https?:\/\//);
  const invite = parseNativeLocator(command[1]);
  assert.equal(invite.host, '127.0.0.1');
  assert.equal(invite.workspaceId, state.workspaceId);
  const secret = /one-use secret:\s+([A-Za-z0-9_-]{43})/.exec(output);
  assert.ok(secret);
  assert.ok(!command[0].includes(secret[1]));
  assert.match(output, /ftown client dashboard/);
});

test('CLI enrolls a peer over pinned TLS, persists one approval, and enforces revocation on the replica', async (t) => {
  const f = fixture(t);
  const initial = await cliJson<{ workspaceId: string; writerId: string }>(
    f.writer,
    'init',
    '--name',
    'Writer',
    '--recovery-kit',
    f.kit,
    '--passphrase-file',
    f.pass,
  );
  const missingEndpoint = '--' + 'A'.repeat(41);
  const snapshot = readWorkspace(f.writer)!;
  await assert.rejects(cliJson(f.writer, 'workspace', 'revoke', missingEndpoint, '--head', snapshot.head), /Invalid workspace revocation/);
  await assert.rejects(cliJson(f.writer, 'workspace', 'transfer-out', missingEndpoint, join(f.base, 'handoff')), /Select an enrolled successor bridge/);
  const repeated = await cliJson<{ workspaceId: string; writerId: string }>(f.writer, 'init');
  assert.equal(repeated.workspaceId, initial.workspaceId);
  assert.equal(repeated.writerId, initial.writerId);
  const server = await startWorkspaceEnrollmentListener(f.writer, { host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const invite = await cliJson<{ locator: string; secret: string; inviteId: string }>(
    f.writer,
    'invite',
    '--host',
    '127.0.0.1',
    '--port',
    String(server.port),
  );
  const pq = loadPeerPqIdentity(f.writer)!;
  const wrong = nativeLocator(
    {
      host: '127.0.0.1',
      port: server.port,
      workspaceId: initial.workspaceId,
      fingerprint: 'AA:'.repeat(31) + 'AA',
    },
    invite.inviteId,
  );
  await assert.rejects(joinNativeWorkspace(f.peer, wrong, invite.secret, { label: 'Joined' }), /pin mismatch/);
  assert.equal(listWorkspaceInvites(f.writer)[0]?.comparison, undefined);
  const secretFile = join(f.base, 'invite-secret');
  writeFileSync(secretFile, invite.secret, { mode: 0o600 });
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      cli,
      'join',
      invite.locator,
      '--secret-file',
      secretFile,
      '--name',
      'Joined',
      '--data-dir',
      f.peer,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let diagnostics = '';
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  const joined = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('Join did not finish: ' + diagnostics)),
    );
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const code = await Promise.race([
    new Promise<string>((resolve) =>
      child.stderr.on('data', (chunk) => {
        diagnostics += chunk;
        const match = /Compare ([A-F0-9]{10}) on both devices/.exec(diagnostics);
        if (match) resolve(match[1]);
      }),
    ),
    joined.then(() => {
      throw new Error('Join exited before approval');
    }),
  ]);
  const listed = listWorkspaceInvites(f.writer);
  assert.equal(listed[0].label, 'Joined');
  assert.equal(listed[0].comparison, code);
  await assert.rejects(cliJson(f.writer, 'approve', invite.inviteId, '000'), /comparison/);
  const approved = await cliJson<{ id: string }>(f.writer, 'approve', invite.inviteId, code);
  await joined;
  assert.equal(JSON.parse(output).workspaceId, initial.workspaceId);
  const state = readWorkspace(f.peer)!;
  assert.equal(state.workspaceId, initial.workspaceId);
  assert.equal(state.revision, 1);
  assert.equal(
    requireWorkspaceMember(f.peer, approved.id).certFingerprint,
    loadPeerPqIdentity(f.peer)!.fingerprint256,
  );
  assert.equal(state.members.find((m) => m.id === state.writerId)?.certFingerprint, pq.fingerprint256);
  assert.ok(state.members.find((m) => m.id === state.writerId)?.lan?.port);
  assert.equal(state.members.find((m) => m.id === approved.id)?.lan?.host, '127.0.0.1');
  assert.equal(
    (await joinNativeWorkspace(f.peer, invite.locator, invite.secret, { label: 'Joined' })).revision,
    1,
  );
  assert.equal((await cliJson<{ id: string }>(f.writer, 'approve', invite.inviteId, code)).id, approved.id);
  const revoked = revokeWorkspaceMember(f.writer, approved.id, state.head);
  await assert.rejects(refreshWorkspaceFromWriter(f.peer), /No enrolled workspace replica answered/);
  importWorkspaceState(f.peer, exportWorkspaceState(f.writer));
  assert.throws(() => requireWorkspaceMember(f.peer, approved.id), /revoked/);
  assert.ok(revoked.revoked.includes(approved.id));
  assert.throws(
    () => createWorkspaceInvite(f.writer, { role: 'browser', origin: 'https://ftown.test' }),
    /requires an installed/,
  );
});
test('invitation role, device proof, expiry and cancellation are enforced before enrollment', async (t) => {
  const f = fixture(t);
  const initial = await initializeWorkspace(f.writer, f.kit, phrase, 'strict');
  const p = await pending(f.writer, f.peer, 'Joined');
  const outsider = await localWorkspaceMember(join(f.base, 'outsider'), initial.workspaceId, {
    label: 'Other',
  });
  assert.throws(() => beginWorkspaceJoin(f.writer, { ...p.query, member: outsider }), /bound/);
  assert.throws(() => beginWorkspaceJoin(f.writer, { ...p.query, secret: 'x'.repeat(43) }), /unavailable/);
  await assert.rejects(
    submitWorkspaceProof(f.writer, {
      ...p.receipt,
      proof: signPq(
        loadPeerPqIdentity(join(f.base, 'outsider'))!.key,
        Buffer.from(p.first.challenge, 'base64url'),
      ),
    }),
    /proof/,
  );
  cancelWorkspaceInvite(f.writer, p.invite.inviteId);
  assert.throws(() => workspaceJoinReceipt(f.writer, p.receipt), /unavailable/);
  const fresh = createWorkspaceInvite(f.writer, { role: 'bridge' });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(600_001);
  assert.throws(
    () => beginWorkspaceJoin(f.writer, { ...p.query, inviteId: fresh.inviteId, secret: fresh.secret }),
    /unavailable/,
  );
  assert.equal(readWorkspace(f.writer)?.members.length, 1);
});
test('an independent checkpoint detects a restored trust database; verified fork revocations survive offline-root recovery', async (t) => {
  const f = fixture(t);
  const original = await initializeWorkspace(f.writer, f.kit, phrase, 'strict');
  const p = await pending(f.writer, f.peer, 'Member');
  approveWorkspaceJoin(f.writer, p.invite.inviteId, p.first.comparison);
  const enrolled = exportWorkspaceState(f.writer);
  importWorkspaceState(f.peer, enrolled, original.workspaceId);
  const trust = join(f.peer, 'workspace-v3', 'trust.sqlite'),
    backup = join(f.base, 'early.sqlite');
  cpSync(trust, backup);
  // A distinct, verified writer history from the same head has a different membership operation.
  const copied = join(f.base, 'writer-copy');
  cpSync(f.writer, copied, { recursive: true });
  const q = await pending(f.writer, join(f.base, 'extra'), 'Second member');
  approveWorkspaceJoin(f.writer, q.invite.inviteId, q.first.comparison);
  const ahead = exportWorkspaceState(f.writer);
  importWorkspaceState(f.peer, ahead);
  renameSync(backup, trust);
  assert.throws(() => readWorkspace(f.peer), /retained workspace checkpoint/);
  importWorkspaceState(f.peer, ahead);
  assert.equal(readWorkspace(f.peer)?.revision, 2);
  const forkOnly = await pending(copied, join(f.base, 'fork-only'), 'Fork member');
  approveWorkspaceJoin(copied, forkOnly.invite.inviteId, forkOnly.first.comparison);
  revokeWorkspaceMember(copied, forkOnly.member.id, exportWorkspaceState(copied).lease.body.head);
  assert.throws(() => importWorkspaceState(f.peer, exportWorkspaceState(copied)), /quarantin/);
  assert.throws(() => requireWorkspaceMember(f.peer, p.member.id), /recovery/);
  const saved = join(f.base, 'after-fork.sqlite');
  cpSync(join(f.writer, 'workspace-v3', 'trust.sqlite'), saved);
  renameSync(saved, trust);
  assert.throws(() => readWorkspace(f.peer), /recovery/);
  renameSync(trust, join(f.base, 'discarded-application-store.sqlite'));
  await assert.rejects(recoverWorkspace(f.peer, f.kit, phrase, enrolled), /retained workspace head/);
  await assert.rejects(
    recoverWorkspace(f.peer, f.kit, phrase, exportWorkspaceState(copied)),
    /retained workspace head/,
  );
  const next = await recoverWorkspace(f.peer, f.kit, phrase, ahead);
  assert.equal(next.generation, 2);
  importWorkspaceState(f.writer, exportWorkspaceState(f.peer));
  assert.ok(readWorkspace(f.writer)?.revoked.includes(forkOnly.member.id));
  assert.throws(() => importWorkspaceState(f.peer, ahead), /Stale/);
});
test('planned handoff freezes the old writer and preserves members at the successor across retries', async (t) => {
  const f = fixture(t);
  const initial = await initializeWorkspace(f.writer, f.kit, phrase, 'strict');
  const p = await pending(f.writer, f.peer, 'Successor');
  approveWorkspaceJoin(f.writer, p.invite.inviteId, p.first.comparison);
  const prior = exportWorkspaceState(f.writer);
  importWorkspaceState(f.peer, prior, initial.workspaceId);
  const handoff = prepareWorkspaceHandoff(f.writer, p.member.id);
  assert.equal(prepareWorkspaceHandoff(f.writer, p.member.id).signature, handoff.signature);
  assert.throws(() => createWorkspaceInvite(f.writer, { role: 'bridge' }), /Enrollment bridge required/);
  await assert.rejects(acceptWorkspaceHandoff(f.peer, f.kit, 'not the right passphrase', handoff), /unlock/);
  const active = await acceptWorkspaceHandoff(f.peer, f.kit, phrase, handoff);
  assert.equal(active.writerId, p.member.id);
  assert.equal(active.members.length, 2);
  assert.equal((await acceptWorkspaceHandoff(f.peer, f.kit, phrase, handoff)).head, active.head);
  importWorkspaceState(f.writer, exportWorkspaceState(f.peer));
  assert.throws(() => createWorkspaceInvite(f.writer, { role: 'bridge' }), /Enrollment bridge required/);
  assert.equal(createWorkspaceInvite(f.peer, { role: 'bridge' }).workspaceId, initial.workspaceId);
});

test('a partitioned replica enforces its absolute signed lease, renews at the same head, and refuses a backwards clock', async (t) => {
  const f = fixture(t);
  const writer = await initializeWorkspace(f.writer, f.kit, phrase, 'strict');
  const p = await pending(f.writer, f.peer, 'Replica');
  approveWorkspaceJoin(f.writer, p.invite.inviteId, p.first.comparison);
  const initial = exportWorkspaceState(f.writer);
  importWorkspaceState(f.peer, initial, writer.workspaceId);
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  t.mock.timers.tick(initial.lease.body.expiresAt - start + 1);
  assert.throws(() => requireWorkspaceMember(f.peer, p.member.id), /lease has expired/);
  assert.equal(importWorkspaceState(f.peer, initial).leaseUntil, initial.lease.body.expiresAt);
  const next = exportWorkspaceState(f.writer);
  assert.equal(next.lease.body.head, initial.lease.body.head);
  assert.ok(next.lease.body.expiresAt > initial.lease.body.expiresAt);
  importWorkspaceState(f.peer, next);
  assert.equal(requireWorkspaceMember(f.peer, p.member.id).id, p.member.id);
  t.mock.timers.setTime(start);
  assert.throws(() => requireWorkspaceMember(f.peer, p.member.id), /clock moved backwards/);
});

test('signed lease order advances on a backwards writer clock without extending replica authority', async (t) => {
  const f = fixture(t);
  const writer = await initializeWorkspace(f.writer, f.kit, phrase, 'strict');
  const device = await pending(f.writer, f.peer, 'Replica');
  const before = exportWorkspaceState(f.writer);
  let clock = before.lease.body.issuedAt - 1500;
  t.mock.method(Date, 'now', () => clock);
  approveWorkspaceJoin(f.writer, device.invite.inviteId, device.first.comparison);
  const added = exportWorkspaceState(f.writer);
  assert.ok(added.lease.body.order! > before.lease.body.order!);
  assert.ok(added.lease.body.expiresAt < before.lease.body.expiresAt);
  assert.equal(added.lease.body.expiresAt, clock + 24 * 60 * 60 * 1000);
  importWorkspaceState(f.peer, added, writer.workspaceId);
  clock -= 1000;
  revokeWorkspaceMember(f.writer, device.member.id, added.lease.body.head);
  const revoked = exportWorkspaceState(f.writer);
  assert.ok(revoked.lease.body.order! > added.lease.body.order!);
  assert.ok(revoked.lease.body.expiresAt < added.lease.body.expiresAt);
  const installed = importWorkspaceState(f.peer, revoked, writer.workspaceId);
  assert.equal(importWorkspaceState(f.peer, added).leaseUntil, installed.leaseUntil);
  assert.throws(() => requireWorkspaceMember(f.peer, device.member.id), /revoked/);
  clock = installed.leaseUntil + 1;
  assert.equal(importWorkspaceState(f.peer, revoked).leaseUntil, installed.leaseUntil);
  assert.throws(() => requireWorkspaceMember(f.peer, writer.writerId), /expired/);
});

test('a legacy signed lease upgrades at the same head and stale expiry-based grants cannot replace it', async (t) => {
  const f = fixture(t);
  const { workspaceId } = await initializeWorkspace(f.writer, f.kit, phrase, 'strict');
  const previous = exportWorkspaceState(f.writer);
  const writerKey = transaction(f.writer, activeWriter);
  delete previous.lease.body.order;
  previous.lease.signature = signPq(writerKey, challenge('record', previous.lease.body));
  const original = importWorkspaceState(f.peer, previous, workspaceId);
  assert.equal(original.leaseOrder, undefined);
  transaction(f.peer, (db) => put(db, 'writer', writerKey));
  t.mock.method(Date, 'now', () => previous.lease.body.issuedAt + 13 * 60 * 60 * 1000);
  const upgraded = exportWorkspaceState(f.peer);
  assert.equal(upgraded.lease.body.head, original.head);
  assert.ok(upgraded.lease.body.order! > original.leaseUntil);
  assert.equal(importWorkspaceState(f.peer, previous, workspaceId).leaseOrder, upgraded.lease.body.order);
});
