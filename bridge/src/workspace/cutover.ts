import { X509Certificate, randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { acquireBridgeInstance } from '../bridge-instance.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { readLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { BridgeLedgerStore } from '../security/bridge/ledger-store.js';
import { canonical, digest, exportWorkspaceState, signPq, verifyPq, verifyWorkspaceState, workspaceExists, type WorkspaceBundle, type WorkspacePolicy } from './authority.js';
import { continuityPath } from './continuity.js';
import { createPrivateFile, initializeWorkspace, loadWorkspaceRendezvousKey } from './device.js';
import { joinNativeWorkspace, parseNativeLocator, refreshWorkspaceFromWriter } from './listener.js';
import { cutoverStat, readCutoverContinuity, readCutoverTrust, readCutoverFile, requireCutoverDirectory, syncCutoverMove, syncCutoverPath } from './cutover-storage.js';

const controlName = '.workspace-cutover-v3';
const controlDir = (dir: string) => join(dir, controlName);
const stageDir = (dir: string) => join(controlDir(dir), 'staged');
const archiveDir = (dir: string) => join(controlDir(dir), 'legacy');
const legacyLock = (dir: string) => join(dir, 'bridge-instance.sqlite');
const trustPath = join('workspace-v3', 'trust.sqlite');
const guardPath = continuityPath('');
export const workspaceReenrollmentFencePath = (dir: string) => join(dir, 'workspace-v3', 'reenrollment.pending');
const ledgerPath = join('security', 'ledger.json');
const endpointPath = join('security', 'ledger-identity.json');
const sealHeader = Buffer.from('FTown workspace v3 cutover\n');
const sqliteHeader = Buffer.from('SQLite format 3\0');
const maxSealBytes = 64 * 1024;
const legacyFiles = [ledgerPath, endpointPath, ...[
  'ledger-clock.json', 'relay-url.json', 'bridge-identity.json', 'local-cli-identity.json', 'policy.json',
  'peer-pq-identity.json', 'peer-pq-pins.sqlite',
].map(name => join('security', name)), 'browser-devices.json'];
const rendezvousPath = join('security', 'workspace-rendezvous-key.json');
const requiredWorkspaceFiles = [endpointPath, join('security','peer-pq-identity.json'), guardPath, trustPath];
const workspaceFiles = [...requiredWorkspaceFiles, rendezvousPath];
const blockingLegacyFiles = [
  'refresh-token', 'solo', 'workspace-v3', guardPath, ...[
    'identity-reset.json', 'account-enrollment.json', 'pending-approval-status.json', 'pending-approval-confirmation.json',
    'workspace-rendezvous-key.json', 'peer-pq-pins.sqlite-wal', 'peer-pq-pins.sqlite-shm', 'peer-pq-pins.sqlite-journal',
  ].map(name => join('security', name)),
];
const id = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const count = z.number().int().nonnegative().safe();
const legacySchema = z.strictObject({
  accountId: id, head: id, revision: count, bridgeId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/), endpointId: id,
});
const targetSchema = z.strictObject({
  workspaceId: id, head: id, generation: count.min(1), revision: count, endpointId: id,
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{3486}$/), policy: z.enum(['strict', 'standard']),
});
const intentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ legacy: legacySchema, kind: z.literal('init'), policy: z.enum(['strict', 'standard']), kit: z.string() }),
  z.strictObject({ legacy: legacySchema, kind: z.literal('join'), workspaceId: id }),
]);
const planSchema = z.strictObject({
  version: z.literal(1), legacy: legacySchema, target: targetSchema,
  archive: z.record(z.string(), id), install: z.record(z.string(), id),
});
const sealSchema = z.strictObject({ plan: planSchema, signature: z.string().min(100).max(8200) });
type Intent = z.infer<typeof intentSchema>;
type Plan = z.infer<typeof planSchema>;
type Seal = z.infer<typeof sealSchema>;
type Legacy = z.infer<typeof legacySchema>;

function approval(plan: Plan): string { return digest('ftown-workspace-v3/cutover\n' + canonical(plan)); }
function describe(plan: Plan) {
  const { publicKey, ...target } = plan.target;
  return { legacy: plan.legacy, target, approval: approval(plan) };
}
function relativeTo(base: string, path: string): boolean {
  const rel = relative(base, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

interface LockState { seal: Seal | null; inode: string | null }

function readLockState(dir: string): LockState {
  const path = legacyLock(dir);
  const existing = cutoverStat(path);
  if (!existing) return { seal: null, inode: null };
  if (!existing.isFile()) throw new Error('Unknown bridge instance lock');
  // A normal SQLite instance lock is always empty. Comparing its inode after
  // acquisition is enough and avoids a second descriptor even before locking.
  if (existing.size === 0) return { seal: null, inode: `${existing.dev}/${existing.ino}` };
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { seal: null, inode: null }; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Unknown bridge instance lock');
    const inode = `${stat.dev}/${stat.ino}`;
    if (stat.size === 0) return { seal: null, inode };
    const prefix = Buffer.alloc(sealHeader.length);
    readSync(fd, prefix, 0, prefix.length, 0);
    if (prefix.subarray(0, sqliteHeader.length).equals(sqliteHeader)) return { seal: null, inode };
    if (!prefix.equals(sealHeader) || stat.size > maxSealBytes || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
      throw new Error('Unknown bridge instance lock or cutover fence');
    }
    const seal = sealSchema.parse(JSON.parse(readFileSyncFromStart(fd, stat.size).subarray(sealHeader.length).toString('utf8')));
    const { plan, signature } = seal;
    if (!verifyPq(plan.target.publicKey, Buffer.from(approval(plan), 'base64url'), signature) ||
        Object.keys(plan.archive).some(path => !legacyFiles.includes(path)) || !plan.archive[ledgerPath] || !plan.archive[endpointPath] ||
        Object.keys(plan.install).some(path => !workspaceFiles.includes(path)) || requiredWorkspaceFiles.some(path => !plan.install[path])) {
      throw new Error('Invalid workspace cutover receipt');
    }
    return { seal, inode };
  } finally { closeSync(fd); }
}

function readSeal(dir: string): Seal | null { return readLockState(dir).seal; }

function readFileSyncFromStart(fd: number, size: number): Buffer {
  const data = Buffer.alloc(size);
  if (readSync(fd, data, 0, data.length, 0) !== data.length) throw new Error('Incomplete workspace cutover fence');
  return data;
}

function bridgeId(dir: string): string {
  const value = readCutoverFile(join(dir, 'bridge-id'), 512).toString('utf8').trim();
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new Error('Missing or invalid application bridge ID');
  return value;
}

async function inspectLegacy(dir: string): Promise<Legacy> {
  requireCutoverDirectory(dir);
  requireCutoverDirectory(join(dir, 'security'));
  if (blockingLegacyFiles.some(path => cutoverStat(join(dir, path)))) throw new Error('Unrecognized or mixed legacy and workspace state');
  const id = bridgeId(dir);
  // The v2 readers sweep atomic-write leftovers. Verify a private copy so inspection
  // leaves the original store and any evidence of interrupted writes intact.
  const temp = mkdtempSync(join(tmpdir(), 'ftown-cutover-'));
  try {
    mkdirSync(join(temp, 'security'), { mode: 0o700 });
    for (const path of [ledgerPath, endpointPath]) {
      const bytes = readCutoverFile(join(dir, path), 16 * 1024 * 1024);
      createPrivateFile(join(temp, path), bytes.toString('utf8'));
    }
    const identity = await readLedgerIdentity(temp);
    if (!identity?.accountId) throw new Error('No bound account-v2 identity');
    const replica = new BridgeLedgerStore(temp, { accountId: identity.accountId, bridgeId: id });
    const state = await replica.read();
    if (!state || state.divergences.length ||
      !state.trusted.bridges.some(member => member.bridgeId === id && member.endpoint.id === identity.endpointId &&
        member.endpoint.publicKey === identity.endpointPublicKey && member.authPublicKey === identity.authPublicKey)) {
      throw new Error('The local account-v2 bridge is unlisted, revoked, or has unresolved ledger history');
    }
    return { accountId: identity.accountId, head: state.checkpoint.head, revision: state.checkpoint.revision, bridgeId: id, endpointId: identity.endpointId };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function readIntent(dir: string): Intent | null {
  const stage = stageDir(dir);
  if (!cutoverStat(stage)) return null;
  requireCutoverDirectory(stage);
  return intentSchema.parse(JSON.parse(readCutoverFile(join(stage, 'intent.json'), 4096).toString('utf8')));
}

function fileHash(path: string): string | undefined {
  return cutoverStat(path) ? digest(readCutoverFile(path, undefined, false)) : undefined;
}

async function preparePlan(dir: string, legacy: Legacy, intent: Intent): Promise<Plan | null> {
  if (canonical(legacy) !== canonical(intent.legacy)) throw new Error('Legacy checkpoint changed since staging');
  const stage = stageDir(dir);
  const workspace = join(stage, 'workspace-v3');
  if (!cutoverStat(workspace)) return null;
  requireCutoverDirectory(workspace);
  requireCutoverDirectory(join(stage, 'security'));
  const db = join(stage, trustPath);
  if ([db, continuityPath(stage)].some(path => ['-wal', '-shm', '-journal'].some(suffix => cutoverStat(path + suffix)))) {
    throw new Error('Staged workspace has an unfinished SQLite operation');
  }
  const { bundle, upstream } = readCutoverTrust(db);
  if (!bundle) return null;
  const snapshot = verifyWorkspaceState(bundle, intent.kind === 'join' ? intent.workspaceId : bundle.delegation.body.workspaceId);
  if (snapshot.workspaceId === legacy.accountId || (intent.kind === 'init' && (snapshot.policy !== intent.policy || snapshot.generation !== 1))) {
    throw new Error('Staged workspace does not match the approved enrollment');
  }
  const keys = await readLedgerIdentity(stage);
  if (!keys?.accountId || (intent.kind === 'join' && !upstream)) return null;
  const tls = loadPeerPqIdentity(stage);
  const kem = loadWorkspaceRendezvousKey(stage);
  const member = snapshot.members.find(value => value.id === keys.endpointId);
  if (!member || member.role !== 'bridge' || !tls || keys.accountId !== snapshot.workspaceId ||
    keys.endpointId === legacy.endpointId || member.bridgeId !== legacy.bridgeId || bridgeId(stage) !== legacy.bridgeId ||
    member.endpoint.publicKey !== keys.endpointPublicKey || member.authPublicKey !== keys.authPublicKey || member.certFingerprint !== tls.fingerprint256 ||
    member.rendezvousEncryptionKey !== kem?.publicKey || (intent.kind === 'init' && snapshot.writerId !== member.id)) {
    throw new Error('Staged credentials do not match a fresh, signed workspace enrollment');
  }
  const oldTls = fileHash(join(dir, 'security', 'peer-pq-identity.json'));
  if (oldTls && loadPeerPqIdentity(dir)?.fingerprint256 === tls.fingerprint256) throw new Error('Workspace credential was reused from the legacy account');
  const target = targetSchema.parse({ workspaceId: snapshot.workspaceId, generation: snapshot.generation, revision: snapshot.revision,
    head: snapshot.head, policy: snapshot.policy, endpointId: member.id, publicKey: member.publicKey });
  const archive: Plan['archive'] = {};
  for (const path of legacyFiles) {
    const hash = fileHash(join(dir, path));
    if (hash) archive[path] = hash;
  }
  const install: Plan['install'] = {};
  for (const path of workspaceFiles) {
    const hash = fileHash(join(stage, path));
    if (!hash && path === rendezvousPath && !member.rendezvousEncryptionKey) continue;
    if (!hash) throw new Error(`Missing staged workspace file: ${path}`);
    install[path] = hash;
  }
  return { version: 1, legacy, target, archive, install };
}

function controlReady(dir: string): boolean { return Boolean(cutoverStat(join(controlDir(dir), 'complete'))); }
function assertNoMissingFence(dir: string): void {
  if (controlReady(dir) || cutoverStat(archiveDir(dir))) throw new Error('Workspace cutover fence is missing. Restore it before starting.');
}

export async function inspectWorkspaceCutover(dir: string) {
  const seal = readSeal(dir);
  if (seal) return { state: controlReady(dir) && committedCutover(dir) ? 'committed' : 'interrupted', ...describe(seal.plan) };
  assertNoMissingFence(dir);
  const legacy = await inspectLegacy(dir);
  if (cutoverStat(controlDir(dir))) requireCutoverDirectory(controlDir(dir));
  const intent = readIntent(dir);
  const plan = intent ? await preparePlan(dir, legacy, intent) : null;
  if (plan) return { state: 'staged', ...describe(plan) };
  return { state: intent ? 'staging' : 'legacy', legacy };
}

function acquireCutoverInstance(dir: string): DatabaseSync {
  requireCutoverDirectory(controlDir(dir));
  const path = join(controlDir(dir), 'instance.sqlite');
  const existing = cutoverStat(path);
  if (existing && !existing.isFile()) throw new Error('Unknown workspace bridge instance lock');
  const db = new DatabaseSync(path);
  try { db.exec('BEGIN EXCLUSIVE'); return db; }
  catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) throw new Error('Stop the bridge before changing its workspace cutover.');
    throw error;
  }
}

async function acquireCutoverLock(dir: string): Promise<{ lock: DatabaseSync; seal: Seal | null }> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = legacyLock(dir);
  if (!cutoverStat(path)) {
    assertNoMissingFence(dir);
    try { closeSync(openSync(path, 'wx', 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  // Close the fence read descriptor before SQLite acquires the legacy lock. On
  // POSIX, closing any descriptor for the same inode can release fcntl locks.
  const { seal, inode } = readLockState(dir);
  if (!inode) throw new Error('Bridge instance lock disappeared during startup');
  if (!seal) assertNoMissingFence(dir);
  const lock = seal ? acquireCutoverInstance(dir) : await acquireBridgeInstance(dir);
  try {
    const current = cutoverStat(path);
    if (!current?.isFile() || `${current.dev}/${current.ino}` !== inode) throw new Error('Bridge instance lock changed during startup. Retry.');
    if (!seal) assertNoMissingFence(dir);
    return { lock, seal };
  } catch (error) { lock.close(); throw error; }
}

function checkWriterMode(dir: string, allowWriterOnly?: boolean): void {
  const marker = join(dir, 'workspace-v3', 'writer-only');
  if (cutoverStat(marker)) {
    if (!allowWriterOnly) throw new Error('This data directory belongs to a dedicated enrollment writer. Use ftown workspace writer.');
    if (readCutoverFile(marker, 32).toString('utf8') !== 'writer-only\n') throw new Error('Unknown enrollment writer marker');
  }
}

export function assertWorkspaceDashboardAllowed(dir: string): void {
  checkWriterMode(dir);
  assertWorkspaceCutoverReady(dir);
}

export async function acquireReadyWorkspaceBridgeInstance(dir: string, options: { allowWriterOnly?: boolean; resumeDataMigration?: boolean } = {}): Promise<DatabaseSync> {
  const { lock, seal } = await acquireCutoverLock(dir);
  try {
    if (!options.resumeDataMigration && cutoverStat(join(dir, '.ftown-migrate-pending')))
      throw new Error('Data migration is interrupted. Resume with ftown migrate --from <old folder> before starting.');
    checkWriterMode(dir, options.allowWriterOnly);
    checkWorkspaceCutoverReady(dir, seal);
    return lock;
  } catch (error) { lock.close(); throw error; }
}

/** Creating Solo state needs exclusive ownership. An established Solo directory already excludes
 * legacy cutover and its stored key can be replaced while its bridge holds the instance lock. */
export async function acquireSoloKeyRotation(dir: string): Promise<DatabaseSync | null> {
  const existingKey = cutoverStat(join(dir, 'solo', 'access-key-hash'));
  const acquired = existingKey?.isFile() ? null : await acquireCutoverLock(dir);
  try {
    checkWriterMode(dir);
    assertNoWorkspaceReenrollment(dir);
    if (committedCutover(dir, acquired ? acquired.seal : readSeal(dir)) || readIntent(dir) || workspaceExists(dir)) {
      throw new Error('Solo key rotation requires a Solo data directory.');
    }
    return acquired?.lock ?? null;
  } catch (error) { acquired?.lock.close(); throw error; }
}

/** Re-enrollment owns the instance for both clean staging and interrupted activation. */
export async function acquireWorkspaceReenrollmentInstance(dir: string) {
  const { lock, seal } = await acquireCutoverLock(dir);
  try {
    checkWriterMode(dir);
    const plan = committedCutover(dir, seal);
    return {
      close() { lock.close(); },
      assertReady() { checkWorkspaceCutoverReady(dir, seal); },
      assertCheckpoint(checkpoint: WorkspaceBundle) { checkRetainedWorkspaceCheckpoint(dir, checkpoint, plan); },
    };
  } catch (error) { lock.close(); throw error; }
}

export async function acquireWorkspaceRecoveryInstance(dir: string, checkpoint: WorkspaceBundle): Promise<DatabaseSync> {
  const { lock, seal } = await acquireCutoverLock(dir);
  try { checkWorkspaceCutoverRecovery(dir, checkpoint, seal); return lock; }
  catch (error) { lock.close(); throw error; }
}

function committedCutover(dir: string, seal = readSeal(dir)): Plan | null {
  const physicalDir = cutoverStat(dir) ? realpathSync(dir) : resolve(dir);
  if (basename(dirname(physicalDir)) === controlName) throw new Error('Cutover staging and archive directories cannot run a bridge.');
  if (!seal) {
    assertNoMissingFence(dir);
    return null;
  }
  requireCutoverDirectory(controlDir(dir));
  if (!controlReady(dir)) throw new Error('Workspace cutover is interrupted. Resume the approved cutover before starting.');
  if (readCutoverFile(join(controlDir(dir), 'complete'), 64).toString('utf8') !== approval(seal.plan)) throw new Error('Invalid workspace cutover completion record');
  if (bridgeId(dir) !== seal.plan.legacy.bridgeId) throw new Error('Restore the committed application bridge ID.');
  return seal.plan;
}

function assertCutoverCheckpoint(bundle: WorkspaceBundle, target: Pick<Plan['target'], 'workspaceId' | 'generation' | 'revision' | 'head' | 'policy'>): void {
  const snapshot = verifyWorkspaceState(bundle, target.workspaceId);
  const previous = bundle.delegation.body.previous;
  const approvedHead = target.revision === 0 ? bundle.delegation.body : bundle.records[target.revision - 1]?.body;
  if (snapshot.policy !== target.policy || snapshot.generation < target.generation ||
    (snapshot.generation === target.generation && (!approvedHead || digest(canonical(approvedHead)) !== target.head)) ||
    (previous?.generation === target.generation && (previous.revision < target.revision || previous.revision === target.revision && previous.head !== target.head))) {
    throw new Error('Workspace trust is older than or conflicts with the approved cutover checkpoint.');
  }
}

function assertNoWorkspaceReenrollment(dir: string): void {
  if (cutoverStat(workspaceReenrollmentFencePath(dir))) throw new Error('Workspace re-enrollment is interrupted. Resume the approved re-enrollment before starting.');
}

function checkWorkspaceCutoverReady(dir: string, seal: Seal | null): void {
  assertNoWorkspaceReenrollment(dir);
  const plan = committedCutover(dir, seal);
  if (!plan) return;
  requireCutoverDirectory(join(dir, 'workspace-v3'));
  requireCutoverDirectory(join(dir, 'security'));
  const { bundle } = readCutoverTrust(join(dir, trustPath));
  if (!bundle || !cutoverStat(continuityPath(dir))?.isFile()) throw new Error('Restore the committed workspace checkpoint and continuity store.');
  assertCutoverCheckpoint(bundle, plan.target);
}

export function assertWorkspaceCutoverReady(dir: string): void { checkWorkspaceCutoverReady(dir, readSeal(dir)); }

function checkWorkspaceCutoverRecovery(dir: string, checkpoint: WorkspaceBundle, seal: Seal | null): void {
  assertNoWorkspaceReenrollment(dir);
  const plan = committedCutover(dir, seal);
  if (!plan) return;
  checkRetainedWorkspaceCheckpoint(dir, checkpoint, plan);
}

function checkRetainedWorkspaceCheckpoint(dir: string, checkpoint: WorkspaceBundle, plan: Plan | null): void {
  if (plan) assertCutoverCheckpoint(checkpoint, plan.target);
  requireCutoverDirectory(join(dir, 'security'));
  const retained = readCutoverContinuity(continuityPath(dir));
  if (!retained || plan && retained.workspaceId !== plan.target.workspaceId) throw new Error('Restore the retained workspace continuity store before recovery.');
  const policy = plan?.target.policy ?? verifyWorkspaceState(checkpoint, retained.workspaceId).policy;
  try { assertCutoverCheckpoint(checkpoint, { ...retained, policy }); }
  catch { throw new Error('Recovery checkpoint conflicts with the retained workspace checkpoint.'); }
}

export function assertWorkspaceCutoverRecoveryAllowed(dir: string, checkpoint: WorkspaceBundle): void {
  checkWorkspaceCutoverRecovery(dir, checkpoint, readSeal(dir));
}

export function assertWorkspaceCutoverEnrollmentAllowed(dir: string): void {
  assertNoWorkspaceReenrollment(dir);
  if (committedCutover(dir) || readIntent(dir)) throw new Error('Use the cutover or recovery commands for this bridge data directory.');
}

interface StageOptions { dataDir: string; expectedAccount: string; expectedHead: string; label?: string; lan?: { host: string; port: number } }
type Stage = StageOptions & (
  { kind: 'init'; policy: WorkspacePolicy; kit: string; readPassphrase: () => Promise<string> } |
  { kind: 'join'; workspaceId: string; locator: string; readSecret: () => Promise<string>; onPending?: (code: string, id: string) => void }
);

export async function stageWorkspaceCutover(options: Stage) {
  const dir = options.dataDir;
  requireCutoverDirectory(dir);
  const { lock, seal } = await acquireCutoverLock(dir);
  try {
    if (seal || controlReady(dir)) throw new Error('This data directory has already crossed the workspace cutover boundary');
    const legacy = await inspectLegacy(dir);
    if (legacy.accountId !== options.expectedAccount || legacy.head !== options.expectedHead) {
      throw new Error('The local account and head do not match the independently approved legacy checkpoint');
    }
    const intent: Intent = options.kind === 'init' ? { legacy, kind: options.kind, policy: options.policy, kit: options.kit }
      : { legacy, kind: options.kind, workspaceId: options.workspaceId };
    if (options.kind === 'join' && (options.workspaceId === legacy.accountId || parseNativeLocator(options.locator).workspaceId !== options.workspaceId)) {
      throw new Error('The locator does not match the independently verified new workspace');
    }
    if (options.kind === 'init') {
      const kitParent = realpathSync(dirname(options.kit));
      if (relativeTo(realpathSync(dir), kitParent)) throw new Error('Keep the recovery kit outside the bridge data directory');
    }
    const root = controlDir(dir);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    requireCutoverDirectory(root);
    const prior = readIntent(dir);
    if (prior && canonical(prior) !== canonical(intent)) throw new Error('A different cutover is staged. Review and abort it before staging another.');
    if (!prior) {
      const temp = mkdtempSync(join(root, 'new-stage-'));
      createPrivateFile(join(temp, 'intent.json'), JSON.stringify(intent));
      createPrivateFile(join(temp, 'bridge-id'), legacy.bridgeId + '\n');
      renameSync(temp, stageDir(dir));
      syncCutoverPath(root);
      syncCutoverPath(dir);
    }
    const stage = stageDir(dir);
    let plan = await preparePlan(dir, legacy, intent);
    if (plan) {
      const { bundle } = readCutoverTrust(join(stage, trustPath));
      if (verifyWorkspaceState(bundle, plan.target.workspaceId).leaseUntil <= Date.now()) {
        if (options.kind === 'init') exportWorkspaceState(stage);
        else await refreshWorkspaceFromWriter(stage);
        plan = await preparePlan(dir, legacy, intent);
      }
      if (!plan) throw new Error('Workspace enrollment remains incomplete');
      return describe(plan);
    }
    if (options.kind === 'init') await initializeWorkspace(stage, options.kit, await options.readPassphrase(), options.policy, options);
    else await joinNativeWorkspace(stage, options.locator, await options.readSecret(), { ...options, role: 'bridge' });
    plan = await preparePlan(dir, legacy, intent);
    if (!plan) throw new Error('Workspace enrollment remains incomplete');
    return describe(plan);
  } finally { lock.close(); }
}

function moveCutoverFile(source: string, destination: string): void {
  if (cutoverStat(destination)) throw new Error(`Cutover destination already exists: ${destination}`);
  syncCutoverPath(source);
  renameSync(source, destination);
  syncCutoverMove(source, destination);
}

function activate(dir: string, plan: Plan): void {
  const stage = stageDir(dir), archive = archiveDir(dir);
  mkdirSync(join(archive, 'security'), { recursive: true, mode: 0o700 });
  requireCutoverDirectory(archive);
  requireCutoverDirectory(join(archive, 'security'));
  requireCutoverDirectory(join(dir, 'security'));
  requireCutoverDirectory(stage);
  requireCutoverDirectory(join(stage, 'security'));
  requireCutoverDirectory(join(stage, 'workspace-v3'));
  syncCutoverPath(archive);
  syncCutoverPath(controlDir(dir));
  if (bridgeId(dir) !== plan.legacy.bridgeId) throw new Error('Application bridge ID changed during cutover');
  for (const path of new Set([...legacyFiles, ...workspaceFiles])) {
    const original = plan.archive[path], expected = plan.install[path];
    const old = fileHash(join(archive, path)), live = fileHash(join(dir, path)), staged = fileHash(join(stage, path));
    if (old && old !== original || original && !old && live !== original ||
      staged && (staged !== expected || live === expected) || expected && !staged && live !== expected ||
      live && (old || !original) && live !== expected) throw new Error(`Unknown cutover file state: ${path}`);
  }
  for (const path of Object.keys(plan.archive)) {
    const destination = join(archive, path);
    if (!cutoverStat(destination)) moveCutoverFile(join(dir, path), destination);
  }
  mkdirSync(join(dir, 'workspace-v3'), { recursive: true, mode: 0o700 });
  requireCutoverDirectory(join(dir, 'workspace-v3'));
  syncCutoverPath(dir);
  for (const path of workspaceFiles) {
    const source = join(stage, path);
    if (cutoverStat(source)) moveCutoverFile(source, join(dir, path));
  }
  syncCutoverPath(archive);
  syncCutoverPath(dir);
  if (!createPrivateFile(join(controlDir(dir), 'complete'), approval(plan))) throw new Error('Unexpected existing cutover completion record');
}

export async function commitWorkspaceCutover(dir: string, approved: string) {
  requireCutoverDirectory(dir);
  const acquired = await acquireCutoverLock(dir);
  const { lock } = acquired;
  let nextLock: DatabaseSync | undefined;
  try {
    let seal = acquired.seal;
    if (!seal) {
      if (controlReady(dir) || cutoverStat(archiveDir(dir))) throw new Error('Unexpected prior workspace cutover artifacts');
      const legacy = await inspectLegacy(dir), intent = readIntent(dir);
      const plan = intent && await preparePlan(dir, legacy, intent);
      if (!plan || approval(plan) !== approved) throw new Error('Cutover approval does not match the staged workspace and legacy checkpoint');
      const { bundle } = readCutoverTrust(join(stageDir(dir), trustPath));
      if (verifyWorkspaceState(bundle, plan.target.workspaceId).leaseUntil <= Date.now()) throw new Error('Staged membership lease has expired');
      const tls = loadPeerPqIdentity(stageDir(dir))!;
      const publicKey = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
      if (publicKey !== plan.target.publicKey) throw new Error('Staged signing credential changed');
      const folders = [dir, join(dir, 'security'), controlDir(dir), stageDir(dir),
        ...['security', 'workspace-v3'].map(folder => join(stageDir(dir), folder))];
      const dev = statSync(dir).dev;
      for (const folder of folders) {
        if (statSync(folder).dev !== dev) throw new Error('Workspace cutover requires one filesystem for the security and staging stores');
        accessSync(folder, constants.W_OK | constants.X_OK);
        syncCutoverPath(folder);
      }
      seal = { plan, signature: signPq(tls.key, Buffer.from(approved, 'base64url')) };
      nextLock = acquireCutoverInstance(dir);
      const path = join(controlDir(dir), `fence-${randomUUID()}`);
      createPrivateFile(path, sealHeader.toString('utf8') + JSON.stringify(seal));
      // Last reversible point. Replace the old lock filename while both locks are held.
      // Older v2 bridges opening this filename fail before startup or identity reset.
      renameSync(path, legacyLock(dir));
      syncCutoverMove(path, legacyLock(dir));
    }
    if (approval(seal.plan) !== approved) throw new Error('Resume requires the original cutover approval');
    if (!controlReady(dir)) activate(dir, seal.plan);
    checkWorkspaceCutoverReady(dir, seal);
    return describe(seal.plan);
  } finally { nextLock?.close(); lock.close(); }
}

export async function abortWorkspaceCutover(dir: string, expectedHead: string): Promise<string> {
  requireCutoverDirectory(dir);
  const { lock, seal } = await acquireCutoverLock(dir);
  try {
    if (seal || controlReady(dir)) throw new Error('Activated cutover cannot be rolled back to account-v2');
    requireCutoverDirectory(controlDir(dir));
    const intent = readIntent(dir);
    if (!intent || intent.legacy.head !== expectedHead) throw new Error('Review the staged cutover before aborting it');
    const archive = join(controlDir(dir), `abandoned-${randomUUID()}`);
    moveCutoverFile(stageDir(dir), archive);
    return archive;
  } finally { lock.close(); }
}
