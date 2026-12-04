import { mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import {
  canonical,
  digest,
  exportWorkspaceState,
  importWorkspaceState,
  put,
  transaction,
  verifyWorkspaceState,
  type WorkspaceBundle,
  type WorkspaceSnapshot,
} from './authority.js';
import { acquireWorkspaceReenrollmentInstance, workspaceReenrollmentFencePath } from './cutover.js';
import {
  cutoverStat,
  readCutoverFile,
  readCutoverTrust,
  requireCutoverDirectory,
  syncCutoverMove,
  syncCutoverPath,
} from './cutover-storage.js';
import { createPrivateFile, loadWorkspaceRendezvousKey } from './device.js';
import { joinNativeWorkspace, parseNativeLocator, type NativeJoinOptions } from './listener.js';

const credentialFiles = [
  'ledger-identity.json',
  'peer-pq-identity.json',
  'workspace-rendezvous-key.json',
] as const;
type CredentialFile = (typeof credentialFiles)[number];
const approvalPattern = /^[\w-]{43}$/;
const controlDir = (dir: string) => join(dir, '.workspace-cutover-v3');
const candidateDir = (dir: string, invitationId: string) => join(controlDir(dir), 'reenroll-' + invitationId);
const planPath = (dir: string, approval: string) => join(controlDir(dir), 'reenroll-' + approval + '.json');

interface Plan {
  version: 1;
  inviteId: string;
  bridgeId: string;
  workspaceId: string;
  oldId: string;
  newId: string;
  checkpoint: string;
  head: string;
  files: Record<CredentialFile, { old: string | null; fresh: string | null }>;
}
const approvalFor = (plan: Plan) => digest('ftown-workspace-v3/reenroll\n' + canonical(plan));

function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  requireCutoverDirectory(path);
  syncCutoverPath(dirname(path));
}
function saveExact(path: string, bytes: string): void {
  if (!createPrivateFile(path, bytes) && readCutoverFile(path).toString() !== bytes)
    throw new Error('Re-enrollment state changed; inspect the staged operation.');
}
function fileHash(path: string): string | null {
  return cutoverStat(path) ? digest(readCutoverFile(path, 128 * 1024)) : null;
}
function applicationId(dir: string): string {
  const id = readCutoverFile(join(dir, 'bridge-id'), 256, false).toString().trim();
  if (!/^[\w-]{1,200}$/.test(id)) throw new Error('Invalid application bridge ID');
  return id;
}
function validateReplacement(
  bundle: WorkspaceBundle,
  expected: WorkspaceSnapshot,
  plan: Pick<Plan, 'bridgeId' | 'newId' | 'oldId'>,
  resuming = false,
) {
  const latest = verifyWorkspaceState(bundle, expected.workspaceId);
  const reviewed = expected.revision ? bundle.records[expected.revision - 1]?.body : bundle.delegation.body;
  const member = latest.members.find((m) => m.id === plan.newId);
  if (
    latest.generation !== expected.generation ||
    !reviewed ||
    digest(canonical(reviewed)) !== expected.head ||
    latest.policy !== expected.policy ||
    (!resuming && latest.leaseUntil <= Date.now()) ||
    !latest.revoked.includes(plan.oldId) ||
    !member ||
    member.role !== 'bridge' ||
    member.bridgeId !== plan.bridgeId ||
    member.id === plan.oldId
  )
    throw new Error(
      'The current signed roster does not authorize this replacement on the reviewed recovery checkpoint.',
    );
  return member;
}
async function assertDeviceMatches(dir: string, member: ReturnType<typeof validateReplacement>) {
  const identity = await readLedgerIdentity(dir);
  if (
    !identity ||
    identity.accountId !== member.endpoint.ownerId ||
    identity.endpointId !== member.id ||
    identity.authPublicKey !== member.authPublicKey ||
    identity.endpointPublicKey !== member.endpoint.publicKey ||
    loadPeerPqIdentity(dir)?.fingerprint256 !== member.certFingerprint ||
    loadWorkspaceRendezvousKey(dir)?.publicKey !== member.rendezvousEncryptionKey
  )
    throw new Error('Local replacement credentials do not match the signed membership.');
}

export async function stageWorkspaceReenrollment(
  dir: string,
  locator: string,
  checkpoint: WorkspaceBundle,
  expected: { workspaceId: string; head: string },
  secret: () => Promise<string>,
  options: NativeJoinOptions = {},
) {
  const address = parseNativeLocator(locator);
  const recovered = verifyWorkspaceState(checkpoint, expected.workspaceId);
  if (
    address.workspaceId !== expected.workspaceId ||
    recovered.head !== expected.head ||
    !checkpoint.delegation.body.previous ||
    recovered.leaseUntil <= Date.now() ||
    recovered.members.find((m) => m.id === recovered.writerId)?.certFingerprint !== address.fingerprint
  )
    throw new Error(
      'Use the independently reviewed recovery checkpoint and an invitation from its enrollment bridge.',
    );
  const lock = await acquireWorkspaceReenrollmentInstance(dir);
  try {
    lock.assertReady();
    lock.assertCheckpoint(checkpoint);
    const prior = readCutoverTrust(join(dir, 'workspace-v3', 'trust.sqlite')).bundle;
    const local = prior && verifyWorkspaceState(prior, expected.workspaceId);
    const oldIdentity = await readLedgerIdentity(dir);
    const oldFingerprint = loadPeerPqIdentity(dir)?.fingerprint256;
    const bridgeId = applicationId(dir);
    if (
      !local ||
      local.workspaceId !== expected.workspaceId ||
      local.policy !== recovered.policy ||
      !oldIdentity ||
      oldIdentity.accountId !== expected.workspaceId ||
      !oldFingerprint ||
      !checkpoint.delegation.body.revoked.includes(oldIdentity.endpointId)
    )
      throw new Error('Re-enrollment requires a prior local identity revoked by the root-authorized recovery.');
    // Retire the old device locally as soon as the independently reviewed recovery is verified.
    importWorkspaceState(dir, checkpoint, expected.workspaceId);
    privateDir(controlDir(dir));
    const stage = candidateDir(dir, address.inviteId);
    privateDir(stage);
    saveExact(join(stage, 'bridge-id'), bridgeId + '\n');
    const checkpointPath = join(stage, 'checkpoint-' + recovered.head + '.json');
    if (!createPrivateFile(checkpointPath, JSON.stringify(checkpoint))) {
      const saved = verifyWorkspaceState(
        JSON.parse(readCutoverFile(checkpointPath).toString()),
        recovered.workspaceId,
      );
      if (saved.head !== recovered.head) throw new Error('Staged recovery checkpoint changed.');
    }
    // Replaying the holder-bound receipt also finishes a previous interruption between storing the roster and binding the OS identity.
    await joinNativeWorkspace(stage, locator, await secret(), { ...options, role: 'bridge' });
    const bundle = exportWorkspaceState(stage);
    const nextIdentity = await readLedgerIdentity(stage);
    if (!nextIdentity) throw new Error('Failed to enroll replacement credentials.');
    const info = { bridgeId, oldId: oldIdentity.endpointId, newId: nextIdentity.endpointId };
    const member = validateReplacement(bundle, recovered, info);
    if (member.certFingerprint === oldFingerprint || member.authPublicKey === oldIdentity.authPublicKey)
      throw new Error('Re-enrollment requires fresh authentication keys.');
    await assertDeviceMatches(stage, member);
    const files = Object.fromEntries(
      credentialFiles.map((name) => [
        name,
        {
          old: fileHash(join(dir, 'security', name)),
          fresh: fileHash(join(stage, 'security', name)),
        },
      ]),
    ) as Plan['files'];
    const plan: Plan = {
      version: 1,
      inviteId: address.inviteId,
      workspaceId: expected.workspaceId,
      ...info,
      checkpoint: recovered.head,
      head: bundle.lease.body.head,
      files,
    };
    const approval = approvalFor(plan);
    saveExact(planPath(dir, approval), JSON.stringify(plan));
    return { ...info, workspaceId: plan.workspaceId, checkpoint: plan.checkpoint, head: plan.head, approval };
  } finally {
    lock.close();
  }
}

/** The durable startup fence stays in force across each rename and the SQLite commits. */
export async function commitWorkspaceReenrollment(dir: string, approval: string) {
  if (!approvalPattern.test(approval)) throw new Error('Use the exact reviewed re-enrollment approval.');
  const lock = await acquireWorkspaceReenrollmentInstance(dir);
  try {
    const plan: Plan = JSON.parse(readCutoverFile(planPath(dir, approval), 16 * 1024).toString());
    if (
      plan.version !== 1 ||
      approvalFor(plan) !== approval ||
      !/^[\da-f-]{36}$/i.test(plan.inviteId) ||
      plan.bridgeId !== applicationId(dir)
    )
      throw new Error('Re-enrollment approval changed.');
    const stage = candidateDir(dir, plan.inviteId);
    requireCutoverDirectory(stage);
    const fence = workspaceReenrollmentFencePath(dir);
    const completed = join(stage, 'complete');
    if (cutoverStat(completed)) {
      if (readCutoverFile(completed, 64).toString() !== approval)
        throw new Error('Invalid completion receipt.');
      if (cutoverStat(fence) && readCutoverFile(fence, 64).toString() === approval) {
        unlinkSync(fence);
        syncCutoverPath(dirname(fence));
      }
      return { committed: true, workspaceId: plan.workspaceId, bridgeId: plan.bridgeId, endpoint: plan.newId };
    }
    const checkpoint = JSON.parse(
      readCutoverFile(join(stage, 'checkpoint-' + plan.checkpoint + '.json')).toString(),
    ) as WorkspaceBundle;
    const reviewed = verifyWorkspaceState(checkpoint, plan.workspaceId);
    const { bundle, upstream } = readCutoverTrust(join(stage, 'workspace-v3', 'trust.sqlite'));
    if (
      !bundle ||
      reviewed.head !== plan.checkpoint ||
      bundle.lease.body.head !== plan.head ||
      !reviewed.revoked.includes(plan.oldId)
    )
      throw new Error('Staged enrollment differs from the reviewed checkpoint.');
    const resuming = !!cutoverStat(fence);
    if (resuming && readCutoverFile(fence, 64).toString() !== approval)
      throw new Error('Resume the existing approved re-enrollment.');
    const member = validateReplacement(bundle, reviewed, plan, resuming);
    lock.assertCheckpoint(bundle);
    if (!resuming) {
      lock.assertReady();
      if ((await readLedgerIdentity(dir))?.endpointId !== plan.oldId)
        throw new Error('Local endpoint changed since staging.');
    }
    // Before moving a credential, prove every source or already-installed copy has the reviewed hash.
    for (const name of credentialFiles) {
      const old = fileHash(join(dir, 'security', name));
      const fresh = fileHash(join(stage, 'security', name));
      const f = plan.files[name];
      if (old !== f.fresh && (old !== f.old || fresh !== f.fresh))
        throw new Error('Credential changed since the reviewed enrollment: ' + name);
    }
    saveExact(fence, approval);
    const installed = importWorkspaceState(dir, bundle, plan.workspaceId);
    if (installed.head !== plan.head)
      throw new Error('Local workspace advanced beyond the reviewed enrollment.');
    for (const name of credentialFiles) {
      const source = join(stage, 'security', name);
      const target = join(dir, 'security', name);
      if (fileHash(target) === plan.files[name].fresh) continue;
      if (plan.files[name].fresh === null) {
        unlinkSync(target);
        syncCutoverPath(dirname(target));
      } else {
        renameSync(source, target);
        syncCutoverMove(source, target);
      }
    }
    await assertDeviceMatches(dir, member);
    transaction(dir, (db) => {
      put(db, 'upstream', upstream);
      put(db, 'writer', null);
    });
    saveExact(completed, approval);
    unlinkSync(fence);
    syncCutoverPath(dirname(fence));
    return { committed: true, workspaceId: plan.workspaceId, bridgeId: plan.bridgeId, endpoint: member.id };
  } finally {
    lock.close();
  }
}
