import '../../../scripts/test-env/isolate-process.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { acquireBridgeInstance } from '../bridge-instance.js';
import { ProjectBoardStore } from '../project-board-store.js';
import { bindLedgerIdentity, loadOrCreateLedgerIdentity, readLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { accountIdOf, ledgerChallenge, nextTransition, verifyLedger } from '../security/ledger/ledger.js';
import { bridgeFromPairRequest, createBridgePairRequest } from '../security/ledger/pairing.js';
import type { Ledger, LedgerGenesis } from '../security/ledger/protocol.js';
import { createSoftPasskey } from '../security/ledger/testing.js';
import { SessionStore } from '../session-store.js';
import { runStart } from '../start-commands.js';
import { continuityPath } from './continuity.js';
import {
  abortWorkspaceCutover, acquireReadyWorkspaceBridgeInstance, acquireWorkspaceReenrollmentInstance, assertWorkspaceCutoverEnrollmentAllowed,
  assertWorkspaceCutoverReady, commitWorkspaceCutover, inspectWorkspaceCutover,
  stageWorkspaceCutover, workspaceReenrollmentFencePath,
} from './cutover.js';
import { exportWorkspaceState, importWorkspaceState, readWorkspace } from './authority.js';
import { approveWorkspaceJoin, createWorkspaceInvite } from './enrollment.js';
import { joinNativeWorkspace, nativeLocator, startWorkspaceEnrollmentListener } from './listener.js';

const passphrase = 'isolated fixture recovery passphrase';
const trust = (dir: string) => join(dir, 'workspace-v3', 'trust.sqlite');
const exec = promisify(execFile);
const bridgeRoot = fileURLToPath(new URL('../../', import.meta.url));
const cli = (...args: string[]) => exec(process.execPath, ['--import', 'tsx', 'src/ftown-cli.ts', ...args], { cwd: bridgeRoot });

function fixtureDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'ftown-workspace-cutover-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function legacyFixture(root: string, name: string) {
  const dataDir = join(root, name), bridgeId = randomUUID();
  mkdirSync(dataDir, { mode: 0o700 });
  writeFileSync(join(dataDir, 'bridge-id'), bridgeId + '\n', { mode: 0o600 });
  const identity = await loadOrCreateLedgerIdentity(dataDir);
  const origin = 'https://ftown.example', rpId = 'ftown.example';
  const owner = await createSoftPasskey({ rpId, origin });
  const now = Date.now() - 10_000;
  const genesis: LedgerGenesis = { type: 'ftown_account_genesis', version: 2, rpId, origins: [origin],
    handle: randomBytes(32).toString('base64url'), createdAt: now,
    authority: { credentialId: owner.credentialId, publicKey: owner.publicKey, label: 'Fixture owner', addedAt: now } };
  const ledger: Ledger = { genesis: { payload: genesis, signature: await owner.sign(await ledgerChallenge(genesis)) }, transitions: [] };
  const expectedAccount = await accountIdOf(genesis);
  const { request } = createBridgePairRequest({ bridgeId, label: name, now,
    endpointPublicKey: identity.endpointPublicKey, authPublicKey: identity.authPublicKey });
  const bridge = await bridgeFromPairRequest(request, expectedAccount, now);
  const transition = nextTransition(await verifyLedger(ledger), owner.credentialId, { type: 'add_bridge', bridge }, now + 1, now);
  ledger.transitions.push({ payload: transition, signature: await owner.sign(await ledgerChallenge(transition)) });
  const checkpoint = await verifyLedger(ledger);
  await bindLedgerIdentity(dataDir, expectedAccount);
  const ledgerPath = join(dataDir, 'security', 'ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({ version: 1, ledger, checkpoint, sticky: { deviceIds: [], bridgeIds: [] }, lastServerReadAt: null }), { mode: 0o600 });
  return { dataDir, bridgeId, expectedAccount, expectedHead: checkpoint.head, ledgerPath, oldEndpoint: identity.endpointId };
}

function init(root: string, legacy: Awaited<ReturnType<typeof legacyFixture>>, kitName = 'kit.json') {
  return stageWorkspaceCutover({ ...legacy, kind: 'init', policy: 'strict', kit: join(root, kitName), readPassphrase: async () => passphrase });
}

test('activation keeps project, ticket and session data and refuses legacy startup', async t => {
  const root = fixtureDir(t);
  const legacy = await legacyFixture(root, 'enrollment-bridge');
  const { dataDir, bridgeId, ledgerPath } = legacy;
  const projectId = randomUUID(), ticketId = randomUUID();
  const projects = new ProjectBoardStore(dataDir, bridgeId);
  projects.mutate({ action: 'create_project', bridgeId, projectId, name: 'Fixture project' });
  projects.mutate({ action: 'create_ticket', bridgeId, projectId, ticketId, title: 'Fixture ticket' });
  const session = { id: randomUUID(), name: 'Fixture session', command: 'sh', status: 'completed' as const, bridgeId,
    createdAt: '2025-01-01T00:00:00Z', updatedAt: '2025-01-01T00:00:00Z' };
  await new SessionStore(dataDir).saveSession(session);
  const boardPath = join(dataDir, 'projects', projectId, 'board.sqlite');
  const originalBoard = readFileSync(boardPath), originalLedger = readFileSync(ledgerPath);
  const held = await acquireBridgeInstance(dataDir);
  try { await assert.rejects(init(root, legacy), /already running/); } finally { held.close(); }
  const passphraseFile = join(root, 'passphrase.txt');
  writeFileSync(passphraseFile, passphrase, { mode: 0o600 });
  const { stdout } = await cli('workspace', 'cutover', 'stage-init', '--data-dir', dataDir,
    '--expect-account', legacy.expectedAccount, '--expect-head', legacy.expectedHead, '--policy', 'strict',
    '--recovery-kit', join(root, 'kit.json'), '--passphrase-file', passphraseFile);
  const staged = JSON.parse(stdout) as Awaited<ReturnType<typeof init>>;
  assert.throws(() => assertWorkspaceCutoverEnrollmentAllowed(dataDir), /cutover or recovery/);
  await assert.rejects(commitWorkspaceCutover(dataDir, legacy.expectedHead), /approval does not match/);
  (await acquireBridgeInstance(dataDir)).close();
  assert.deepEqual(readFileSync(ledgerPath), originalLedger);
  assert.deepEqual(await commitWorkspaceCutover(dataDir, staged.approval), staged);
  assert.equal((await inspectWorkspaceCutover(dataDir)).state, 'committed');
  assertWorkspaceCutoverReady(dataDir);
  await assert.rejects(acquireBridgeInstance(dataDir), /file is not a database/);
  (await acquireReadyWorkspaceBridgeInstance(dataDir)).close();
  assert.notEqual(staged.target.endpointId, legacy.oldEndpoint);
  assert.equal((await readLedgerIdentity(dataDir))?.accountId, staged.target.workspaceId);
  assert.deepEqual(readWorkspace(dataDir)?.members.map(member => member.bridgeId), [bridgeId]);
  const storedBoard = new ProjectBoardStore(dataDir, bridgeId).read(projectId);
  assert.equal(storedBoard.project.bridgeId, bridgeId);
  assert.deepEqual(storedBoard.tickets.map(ticket => ticket.id), [ticketId]);
  assert.deepEqual(readFileSync(boardPath), originalBoard);
  assert.deepEqual(await new SessionStore(dataDir).loadSession(session.id), session);
  assert.deepEqual(readFileSync(join(dataDir, '.workspace-cutover-v3', 'legacy', 'security', 'ledger.json')), originalLedger);
  await assert.rejects(abortWorkspaceCutover(dataDir, legacy.expectedHead), /cannot be rolled back/);
});

test('abort preserves legacy trust and interrupted activation resumes with the original approval', async t => {
  const root = fixtureDir(t), legacy = await legacyFixture(root, 'bridge');
  const { dataDir } = legacy;
  const first = await init(root, legacy);
  const archive = await abortWorkspaceCutover(dataDir, legacy.expectedHead);
  assert.equal((await inspectWorkspaceCutover(dataDir)).state, 'legacy');
  assert.equal((await readLedgerIdentity(dataDir))?.endpointId, legacy.oldEndpoint);
  assert.equal(existsSync(trust(archive)), true);
  const staged = await init(root, legacy, 'replacement-kit.json');
  assert.notEqual(first.target.workspaceId, staged.target.workspaceId);
  await commitWorkspaceCutover(dataDir, staged.approval);
  const control = join(dataDir, '.workspace-cutover-v3');
  // Restore the artifacts of an interruption between publishing continuity and trust.
  rmSync(join(control, 'complete'));
  renameSync(trust(dataDir), trust(join(control, 'staged')));
  assert.equal(existsSync(continuityPath(dataDir)), true);
  assert.equal((await inspectWorkspaceCutover(dataDir)).state, 'interrupted');
  assert.throws(() => assertWorkspaceCutoverReady(dataDir), /cutover is interrupted/);
  let registryChecks = 0;
  await assert.rejects(runStart(['--data-dir', dataDir], {
    env: {}, assertReady: () => {}, fetchLatest: async () => { registryChecks++; return '1.0.0'; },
    loadBridge: async () => ({ runBridge: async () => { assertWorkspaceCutoverReady(dataDir); return 0; } }),
  }), /cutover is interrupted/);
  assert.equal(registryChecks, 0);
  await assert.rejects(acquireBridgeInstance(dataDir), /file is not a database/);
  await assert.rejects(commitWorkspaceCutover(dataDir, first.approval), /original cutover approval/);
  writeFileSync(trust(dataDir), 'unexpected replacement');
  await assert.rejects(commitWorkspaceCutover(dataDir, staged.approval), /Unknown cutover file state/);
  assert.equal(readFileSync(trust(dataDir), 'utf8'), 'unexpected replacement');
  rmSync(trust(dataDir));
  await commitWorkspaceCutover(dataDir, staged.approval);
  assertWorkspaceCutoverReady(dataDir);
  assert.equal(readWorkspace(dataDir)?.workspaceId, staged.target.workspaceId);
});

test('a second bridge uses fresh enrollment and can recover a newer writer from retained trust', async t => {
  const root = fixtureDir(t), writerLegacy = await legacyFixture(root, 'writer');
  const writer = await init(root, writerLegacy);
  await commitWorkspaceCutover(writerLegacy.dataDir, writer.approval);
  const follower = await legacyFixture(root, 'follower');
  const listener = await startWorkspaceEnrollmentListener(writerLegacy.dataDir, { host: '127.0.0.1', port: 0 });
  t.after(() => listener.close());
  const invitation = createWorkspaceInvite(writerLegacy.dataDir, { role: 'bridge' });
  const locator = nativeLocator({ host: '127.0.0.1', port: listener.port, workspaceId: writer.target.workspaceId,
    fingerprint: invitation.writer.certFingerprint! }, invitation.inviteId);
  const options = { ...follower, kind: 'join' as const, locator, readSecret: async () => invitation.secret };
  await assert.rejects(stageWorkspaceCutover({ ...options, workspaceId: follower.expectedAccount }), /independently verified/);
  let approvals = 0;
  const staged = await stageWorkspaceCutover({ ...options, workspaceId: writer.target.workspaceId,
    onPending: (comparison, id) => {
      assert.equal(id, invitation.inviteId);
      assert.equal(approveWorkspaceJoin(writerLegacy.dataDir, id, comparison).bridgeId, follower.bridgeId);
      approvals++;
    } });
  assert.equal(approvals, 1);
  assert.equal(staged.target.workspaceId, writer.target.workspaceId);
  assert.notEqual(staged.target.endpointId, follower.oldEndpoint);
  await commitWorkspaceCutover(follower.dataDir, staged.approval);
  assertWorkspaceCutoverReady(follower.dataDir);
  assert.deepEqual(readWorkspace(follower.dataDir)?.members.map(member => member.bridgeId), [writerLegacy.bridgeId, follower.bridgeId]);
  const older = exportWorkspaceState(writerLegacy.dataDir);
  const client = createWorkspaceInvite(writerLegacy.dataDir, { role: 'client' });
  const clientLocator = nativeLocator({ host: '127.0.0.1', port: listener.port, workspaceId: writer.target.workspaceId,
    fingerprint: client.writer.certFingerprint! }, client.inviteId);
  await joinNativeWorkspace(join(root, 'client'), clientLocator, client.secret, { role: 'client',
    onPending: (code, id) => approveWorkspaceJoin(writerLegacy.dataDir, id, code) });
  const verified = exportWorkspaceState(writerLegacy.dataDir);
  importWorkspaceState(follower.dataDir, verified);
  const reenrollment = await acquireWorkspaceReenrollmentInstance(follower.dataDir);
  try {
    reenrollment.assertReady();
    writeFileSync(workspaceReenrollmentFencePath(follower.dataDir), 'fixture', { mode: 0o600 });
    reenrollment.assertCheckpoint(verified);
    assert.throws(reenrollment.assertReady, /re-enrollment is interrupted/);
  } finally { reenrollment.close(); }
  await assert.rejects(acquireReadyWorkspaceBridgeInstance(follower.dataDir), /re-enrollment is interrupted/);
  rmSync(workspaceReenrollmentFencePath(follower.dataDir));
  renameSync(trust(follower.dataDir), join(root, 'offline-trust.sqlite'));
  assert.throws(() => assertWorkspaceCutoverReady(follower.dataDir), /Restore the committed workspace/);
  const checkpoint = join(root, 'checkpoint.json'), passphraseFile = join(root, 'passphrase.txt');
  writeFileSync(checkpoint, JSON.stringify(verified), { mode: 0o600 });
  writeFileSync(passphraseFile, passphrase, { mode: 0o600 });
  const recovery = ['workspace', 'recover', '--data-dir', follower.dataDir, '--recovery-kit', join(root, 'kit.json'),
    '--passphrase-file', passphraseFile, '--checkpoint', checkpoint, '--expect-workspace', staged.target.workspaceId,
    '--expect-generation', String(verified.lease.body.generation)];
  await assert.rejects(cli(...recovery, '--expect-revision', String(verified.lease.body.revision), '--expect-head', writer.target.head),
    /does not match the independently approved/);
  writeFileSync(checkpoint, JSON.stringify(older));
  await assert.rejects(cli(...recovery, '--expect-revision', String(older.lease.body.revision), '--expect-head', older.lease.body.head),
    /conflicts with the retained workspace checkpoint/);
  assert.equal(existsSync(trust(follower.dataDir)), false);
  writeFileSync(checkpoint, JSON.stringify(verified));
  const { stdout } = await cli(...recovery, '--expect-revision', String(verified.lease.body.revision), '--expect-head', verified.lease.body.head);
  const restored = JSON.parse(stdout) as NonNullable<ReturnType<typeof readWorkspace>>;
  assert.equal(restored.generation, staged.target.generation + 1);
  assert.deepEqual(restored.members.map(member => member.bridgeId), [follower.bridgeId]);
  assert.ok(restored.revoked.includes(writer.target.endpointId));
  assertWorkspaceCutoverReady(follower.dataDir);
  await assert.rejects(acquireBridgeInstance(follower.dataDir), /file is not a database/);
});

test('readiness holds the legacy kernel lock and only permits explicit writer-only startup', async t => {
  const dataDir = fixtureDir(t);
  const lock = await acquireReadyWorkspaceBridgeInstance(dataDir);
  const compete = () => exec(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    'import { acquireBridgeInstance } from "./src/bridge-instance.ts"; (await acquireBridgeInstance(process.argv[1])).close();', dataDir],
    { cwd: bridgeRoot });
  try { await assert.rejects(compete(), /already running/); } finally { lock.close(); }
  await compete();
  mkdirSync(join(dataDir, 'workspace-v3'), { mode: 0o700 });
  const marker = join(dataDir, 'workspace-v3', 'writer-only');
  writeFileSync(marker, 'writer-only\n', { mode: 0o600 });
  let registryChecks = 0;
  await assert.rejects(runStart(['--data-dir', dataDir], {
    env: {}, assertReady: () => {}, fetchLatest: async () => { registryChecks++; return '1.0.0'; },
    loadBridge: async () => ({ runBridge: async () => { (await acquireReadyWorkspaceBridgeInstance(dataDir)).close(); return 0; } }),
  }), /dedicated enrollment writer/);
  assert.equal(registryChecks, 0);
  (await acquireReadyWorkspaceBridgeInstance(dataDir, { allowWriterOnly: true })).close();
});

test('a committed legacy cutover can re-enroll its revoked bridge through the operator CLI', async t => {
  const { spawn } = await import('node:child_process');
  const { createInterface } = await import('node:readline');
  const { recoverWorkspace } = await import('./device.js');
  const root = fixtureDir(t);
  const legacy = await legacyFixture(root, 'retired');
  const stagedCutover = await init(root, legacy);
  await commitWorkspaceCutover(legacy.dataDir, stagedCutover.approval);
  const successor = join(root, 'replacement-writer');
  const recovered = await recoverWorkspace(successor, join(root,'kit.json'), passphrase,
    exportWorkspaceState(legacy.dataDir), {});
  const listener = await startWorkspaceEnrollmentListener(successor,{host:'127.0.0.1',port:0});
  t.after(() => listener.close());
  const checkpoint = join(root, 'recovered.json');
  await cli('workspace','export',checkpoint,'--data-dir',successor);
  const invitation = JSON.parse((await cli('invite','--host','127.0.0.1','--port',String(listener.port),'--data-dir',successor)).stdout);
  const secret = join(root, 'invitation-secret');
  writeFileSync(secret, invitation.secret, {mode:0o600});
  const retired = spawn(process.execPath, ['--import','tsx','src/ftown-cli.ts','workspace','reenroll','stage',invitation.locator,
    '--data-dir',legacy.dataDir,'--checkpoint',checkpoint,'--expect-workspace',recovered.workspaceId,'--expect-head',recovered.head,
    '--secret-file',secret], {cwd:bridgeRoot,stdio:['ignore','pipe','pipe']});
  t.after(() => {if (retired.exitCode === null) retired.kill();});
  const stdout: string[] = [], stderr: string[] = [];
  retired.stdout.on('data', chunk => stdout.push(String(chunk)));
  const completed = new Promise<void>((resolve,reject) => {
    retired.on('error',reject);
    retired.on('close',code => code === 0 ? resolve() : reject(new Error('stage: '+stderr.join('\n'))));
  });
  for await (const line of createInterface({input:retired.stderr})) {
    stderr.push(line);
    const matched = /^Compare ([A-F\d]{10}) on both devices/.exec(line);
    if (matched) await cli('approve',invitation.inviteId,matched[1],'--data-dir',successor);
  }
  await completed;
  const staged = JSON.parse(stdout.join(''));
  const committed = JSON.parse((await cli('workspace','reenroll','commit','--approve',staged.approval,'--data-dir',legacy.dataDir)).stdout);
  assert.equal(committed.bridgeId,legacy.bridgeId);
  assert.equal(committed.endpoint,staged.newId);
  assert.ok(readWorkspace(legacy.dataDir)?.revoked.includes(stagedCutover.target.endpointId));
  assert.deepEqual((await inspectWorkspaceCutover(legacy.dataDir)).state,'committed');
  assert.throws(()=>assertWorkspaceCutoverEnrollmentAllowed(legacy.dataDir), /cutover or recovery/);
  (await acquireReadyWorkspaceBridgeInstance(legacy.dataDir)).close();
});
