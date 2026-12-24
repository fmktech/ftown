import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { verifyPasskeyAssertion } from '../security/ledger/webauthn.js';
import type { PasskeySignature } from '../security/ledger/protocol.js';
import {
  activeWriter,
  append,
  canonical,
  challenge,
  current,
  digest,
  get,
  put,
  ledgerHooks,
  transaction,
  validateMember,
  verifyPq,
  verifyWorkspaceState,
  type WorkspaceBundle,
  type WorkspaceMember,
  type WorkspacePolicy,
  type WorkspaceSnapshot,
} from './authority.js';
import { assertCredentialAvailable, validateAccountCredential, type AccountCredential } from './pq/ledger-core.js';

import type { SessionContext } from './browser-session.js';
import type { EnrollmentApproved, EnrollmentCapability, EnrollmentChallenge, EnrollmentCreated, EnrollmentReview } from './pq/enrollment-rpc.js';
import { createWorkspacePairingLink } from './pq/pairing-link.js';
import { inviteRelaySecret, relayCapabilityDigest } from './pq/relay-identity.js';

const APPROVED_INVITE_GRACE_MS = 15 * 60_000;

export interface BrowserWorkspaceInvite {
  workspaceId: string;
  writer: WorkspaceMember;
  inviteId: string;
  secret: string;
  expiresAt: number;
  role: WorkspaceMember['role'];
  policy: WorkspacePolicy;
  origin?: string;
}
export function workspaceBrowserDeviceLink(invite: BrowserWorkspaceInvite, namespace: string | undefined): string {
  if (!namespace || invite.role !== 'pq-browser' || !invite.origin)
    throw new Error('This workspace has no browser rendezvous. Transfer or reissue its writer before inviting browser devices.');
  return createWorkspacePairingLink({
    version: 1, workspaceId: invite.workspaceId, namespace, writerId: invite.writer.id,
    writerKeyDigest: digest(Buffer.from(invite.writer.publicKey, 'base64url')),
    inviteId: invite.inviteId, secret: invite.secret, expiresAt: invite.expiresAt, origin: invite.origin,
  });
}
interface Pending {
  requestId: string;
  nonce: string;
  member: WorkspaceMember;
  challenge: string;
  comparison: string;
  verified: boolean;
  /** A new passkey that creates the device's account on approval. */
  credential?: AccountCredential;
  /** The account passkey that verified this request. */
  proofCredentialId?: string;
}
interface EnrollmentGrant {
  id: string;
  workspaceId: string;
  generation: number;
  writerId: string;
  memberId: string;
  memberDigest: string;
  accountId: string;
}
interface ApprovalChallenge {
  id: string;
  sessionId: string;
  head: string;
  pendingDigest: string;
  expiresAt: number;
}
interface InviteRow {
  id: string;
  hash: string;
  role: WorkspaceMember['role'];
  origin?: string;
  issuedAt: number;
  expiresAt: number;
  generation: number;
  writerNonce: string;
  pending?: Pending;
  issuedHead: string;
  remoteFingerprint?: string;
  approved?: boolean;
  approvedAt?: number;
  relayDigest?: string;
  cancelled?: boolean;
  attempts: number;
  enrollmentGrant?: EnrollmentGrant;
  approvalChallenge?: ApprovalChallenge;
}
export class BridgeGrantRequired extends Error {
  constructor() { super('This workspace supports hosted browsers. Restart enrollment with the supported ftown runtime, or use a new invitation with --lan-only for private-network access.'); }
}

export interface InvitationRequest {
  lanOnly?: boolean;
  inviteId: string;
  secret: string;
  member: WorkspaceMember;
  nonce: string;
  credential?: AccountCredential;
}
/** A post-quantum browser device proves both its own key and a user-verified account passkey. */
export interface BrowserDeviceProof {
  device: string;
  account: PasskeySignature;
  credentialId: string;
}
export interface ProofRequest {
  inviteId: string;
  secret: string;
  requestId: string;
  proof: string | PasskeySignature | BrowserDeviceProof;
}
type ReceiptQuery = Pick<ProofRequest, 'inviteId' | 'secret' | 'requestId'>;
function read(db: DatabaseSync, id: string): InviteRow {
  if (typeof id !== 'string' || id.length > 80) throw new Error('Invitation unavailable');
  const row = db.prepare('SELECT data FROM invitations WHERE id=?').get(id);
  if (!row) throw new Error('Invitation unavailable');
  return JSON.parse(String(row.data)) as InviteRow;
}
function write(db: DatabaseSync, row: InviteRow) {
  db.prepare('INSERT OR REPLACE INTO invitations(id,data) VALUES(?,?)').run(row.id, JSON.stringify(row));
}
function auth(
  db: DatabaseSync,
  query: { inviteId: string; secret: string },
  allowReceipt = false,
  remote = false,
): InviteRow {
  activeWriter(db);
  const row = read(db, query.inviteId),
    b = current(db);
  if (
    row.cancelled ||
    typeof query.secret !== 'string' ||
    !/^[\w-]{43}$/.test(query.secret) ||
    !timingSafeEqual(Buffer.from(row.hash, 'base64url'), Buffer.from(digest(query.secret), 'base64url')) ||
    Boolean(row.remoteFingerprint) !== remote ||
    ((!allowReceipt || !row.approved) && row.expiresAt <= Date.now()) ||
    row.generation !== b.delegation.body.generation
  )
    throw new Error('Invitation unavailable');
  if (row.enrollmentGrant && !row.approved)
    requireEnrollmentGrant(db, verifyWorkspaceState(b, b.delegation.body.workspaceId), row.enrollmentGrant);
  return row;
}
function browserOrigin(b: WorkspaceBundle): string | undefined {
  const d = b.delegation.body;
  return d.version === 4 ? d.browserDevices.origin : undefined;
}
/** A new account brings its first passkey. An existing account is verified by one of its active passkeys. */
function beginCredential(
  b: WorkspaceBundle,
  row: InviteRow,
  member: WorkspaceMember,
  input: unknown,
): AccountCredential | undefined {
  if (member.role !== 'pq-browser' || row.role !== 'pq-browser') {
    if (input !== undefined) throw new Error('Invalid enrollment details');
    return undefined;
  }
  const s = verifyWorkspaceState(b, b.delegation.body.workspaceId);
  const account = s.accounts.find((a) => a.id === member.account);
  if (input === undefined) {
    if (!account?.credentials.length) throw new Error('Unknown workspace account');
    return undefined;
  }
  if (account) throw new Error('This account already exists. Verify with one of its passkeys instead.');
  const credential = validateAccountCredential(input);
  assertCredentialAvailable(s.accounts, s.members, credential);
  return { credentialId: credential.credentialId, publicKey: credential.publicKey };
}
function accountPasskeys(b: WorkspaceBundle, row: InviteRow, p: Pending) {
  const d = b.delegation.body;
  if (d.version !== 4 || row.origin !== d.browserDevices.origin) throw new Error('Unknown enrollment request');
  const credentials = p.credential
    ? [p.credential]
    : (verifyWorkspaceState(b, d.workspaceId).accounts.find((a) => a.id === p.member.account)?.credentials ?? []);
  return { rpId: d.browserDevices.rpId, origin: d.browserDevices.origin, credentials };
}
function deviceReview(s: WorkspaceSnapshot, p: Pending) {
  const m = p.member;
  return {
    deviceKey: digest(Buffer.from(m.publicKey, 'base64url')),
    keyProtection: m.keyProtection,
    appContext: m.appContext,
    account: {
      id: m.account,
      status: p.credential ? ('new' as const) : ('existing' as const),
      devices: s.members.filter((member) => member.role === 'pq-browser' && member.account === m.account).length,
    },
  };
}
export function createWorkspaceInvite(
  dir: string,
  options: { role: WorkspaceMember['role']; origin?: string; remoteFingerprint?: string },
): BrowserWorkspaceInvite {
  return transaction(dir, (db) => {
    activeWriter(db);
    const b = current(db);
    return issueInvite(db, verifyWorkspaceState(b, b.delegation.body.workspaceId), options);
  });
}
function issueInvite(
  db: DatabaseSync, s: WorkspaceSnapshot,
  options: { role: WorkspaceMember['role']; origin?: string; remoteFingerprint?: string },
  enrollmentGrant?: EnrollmentGrant,
): BrowserWorkspaceInvite {
  if (!['browser', 'bridge', 'client', 'pq-browser'].includes(options.role)) throw new Error('Invalid invitation role');
  if (
    options.remoteFingerprint !== undefined &&
    (options.role === 'browser' || options.role === 'pq-browser' || !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(options.remoteFingerprint))
  )
    throw new Error('Remote enrollment requires an independently pinned native device');
  let origin: string | undefined;
  if (options.role === 'browser') {
    if (s.policy !== 'standard') throw new Error('This workspace requires an installed post-quantum client. Run ftown dashboard on the enrollment bridge to open its local browser dashboard, or run "ftown workspace browser-devices authorize" there to let browsers enroll their own post-quantum device keys.');
    if (!options.origin) throw new Error('Start the bridge or provide --origin with the trusted HTTPS dashboard origin');
    const value = new URL(options.origin);
    if (value.protocol !== 'https:' || value.origin !== options.origin)
      throw new Error('A stable HTTPS origin is required');
    origin = value.origin;
  } else if (options.role === 'pq-browser') {
    if (!s.browserDevices)
      throw new Error('Browser devices are not authorized for this workspace. Run "ftown workspace browser-devices authorize" on the enrollment bridge.');
    if (options.origin !== undefined && options.origin !== s.browserDevices.origin)
      throw new Error('Browser devices are authorized only for ' + s.browserDevices.origin);
    origin = s.browserDevices.origin;
  }
  const now = Date.now(),
    secret = randomBytes(32).toString('base64url');
  db.prepare("DELETE FROM invitations WHERE json_extract(data,'$.expiresAt') < ?").run(now - 7 * 86400_000);
  if (Number(db.prepare('SELECT COUNT(*) AS n FROM invitations').get()?.n) >= 512)
    throw new Error('Invitation capacity reached');
  const row: InviteRow = {
    id: randomUUID(),
    hash: digest(secret),
    ...(options.role === 'pq-browser' ? { relayDigest: relayCapabilityDigest(ledgerHooks, inviteRelaySecret(ledgerHooks, secret)) } : {}),
    role: options.role,
    ...(origin ? { origin } : {}),
    issuedAt: now,
    expiresAt: now + 600_000,
    generation: s.generation,
    issuedHead: s.head,
    ...(options.remoteFingerprint ? { remoteFingerprint: options.remoteFingerprint } : {}),
    writerNonce: randomBytes(32).toString('base64url'),
    attempts: 0,
    ...(enrollmentGrant ? { enrollmentGrant } : {}),
  };
  write(db, row);
  return {
    workspaceId: s.workspaceId,
    writer: s.members.find((m) => m.id === s.writerId)!,
    inviteId: row.id,
    secret,
    role: row.role,
    policy: s.policy,
    expiresAt: row.expiresAt,
    ...(origin ? { origin } : {}),
  };
}
export function beginWorkspaceJoin(dir: string, query: InvitationRequest, remote = false) {
  return transaction(dir, (db) => {
    const row = auth(db, query, true, remote),
      b = current(db),
      d = b.delegation.body;
    const member = validateMember(query.member, d.workspaceId, d.policy, d.version === 4);
    if (!row.approved && row.role === 'bridge' && member.role === 'bridge' && d.version === 4 && !member.rendezvousGrantDigest && query.lanOnly !== true)
      throw new BridgeGrantRequired();
    if (row.enrollmentGrant && (member.account !== row.enrollmentGrant.accountId || query.credential !== undefined))
      throw new Error('Invitation requires the existing workspace account');
    const credential = beginCredential(b, row, member, query.credential);
    if (
      row.role !== member.role ||
      (member.role === 'pq-browser' ? row.origin !== browserOrigin(b) : row.origin !== member.origin) ||
      (remote && row.remoteFingerprint !== member.certFingerprint) ||
      typeof query.nonce !== 'string' ||
      !/^[\w-]{43}$/.test(query.nonce)
    )
      throw new Error('Invalid enrollment details');
    if (
      row.pending &&
      (canonical(member) !== canonical(row.pending.member) ||
        query.nonce !== row.pending.nonce ||
        canonical(credential ?? null) !== canonical(row.pending.credential ?? null))
    )
      throw new Error('Invitation is already bound to a device');
    if (!row.pending) {
      const requestId = randomUUID();
      const bytes = challenge('enroll', {
        workspaceId: d.workspaceId,
        generation: d.generation,
        writerId: d.writerId,
        writerPublicKey: d.writerPublicKey,
        inviteId: row.id,
        role: row.role,
        writerNonce: row.writerNonce,
        nonce: query.nonce,
        member,
        requestId,
        ...(credential ? { credential } : {}),
      });
      row.pending = {
        requestId,
        member,
        ...(credential ? { credential } : {}),
        nonce: query.nonce,
        challenge: bytes.toString('base64url'),
        comparison: bytes.subarray(0, 5).toString('hex').toUpperCase(),
        verified: false,
      };
      write(db, row);
    }
    const { requestId, challenge: proofChallenge, comparison } = row.pending;
    return {
      requestId,
      challenge: proofChallenge,
      comparison,
      workspaceId: d.workspaceId,
      generation: d.generation,
      writerId: d.writerId,
      writerPublicKey: d.writerPublicKey,
      writerNonce: row.writerNonce,
    };
  });
}
export async function submitWorkspaceProof(
  dir: string,
  query: ProofRequest,
  expectedFingerprint?: string,
  remote = false,
): Promise<{ comparison: string }> {
  const result = transaction(dir, (db) => {
    const row = auth(db, query, true, remote),
      p = row.pending,
      b = current(db);
    if (
      !p ||
      p.requestId !== query.requestId ||
      (expectedFingerprint && p.member.certFingerprint !== expectedFingerprint)
    )
      throw new Error('Unknown enrollment request');
    if (!p.verified) {
      if (row.attempts >= 5) throw new Error('Invitation attempt limit reached');
      row.attempts++;
      write(db, row);
    }
    return { ...p, passkeys: p.member.role === 'pq-browser' ? accountPasskeys(b, row, p) : undefined };
  });
  const bytes = Buffer.from(result.challenge, 'base64url'),
    m = result.member;
  let proofCredentialId: string | undefined;
  const valid =
    m.role === 'pq-browser'
      ? await (async () => {
          const proof = query.proof as Partial<BrowserDeviceProof> | null;
          if (!proof || typeof proof !== 'object' || typeof proof.device !== 'string' || typeof proof.credentialId !== 'string')
            return false;
          const passkey = result.passkeys!.credentials.find((c) => c.credentialId === proof.credentialId);
          const device = verifyPq(m.publicKey, bytes, proof.device);
          const account =
            !!passkey &&
            typeof proof.account === 'object' &&
            (await verifyPasskeyAssertion({
              rpId: result.passkeys!.rpId,
              origins: [result.passkeys!.origin],
              publicKey: passkey.publicKey,
              challenge: bytes,
              signature: proof.account,
            }));
          proofCredentialId = proof.credentialId;
          return device && account;
        })()
      : m.role === 'browser'
      ? typeof query.proof === 'object' &&
        (await verifyPasskeyAssertion({
          rpId: m.rpId!,
          origins: [m.origin!],
          publicKey: m.publicKey,
          challenge: bytes,
          signature: query.proof as PasskeySignature,
        }))
      : typeof query.proof === 'string' && verifyPq(m.publicKey, bytes, query.proof);
  if (!valid) throw new Error('Invalid enrollment proof');
  return transaction(dir, (db) => {
    const row = auth(db, query, true, remote);
    if (row.pending?.requestId !== result.requestId) throw new Error('Enrollment request changed');
    row.pending.verified = true;
    if (proofCredentialId) row.pending.proofCredentialId = proofCredentialId;
    write(db, row);
    return { comparison: result.comparison };
  });
}
export function approveWorkspaceJoin(
  dir: string,
  inviteId: string,
  comparison: string,
  expectedHead?: string,
): WorkspaceMember {
  return transaction(dir, (db) => {
    activeWriter(db);
    const row = read(db, inviteId),
      p = row.pending;
    if (
      row.cancelled ||
      row.enrollmentGrant ||
      !p?.verified ||
      comparison !== p.comparison ||
      row.generation !== current(db).delegation.body.generation ||
      (!row.approved && row.expiresAt <= Date.now())
    )
      throw new Error('Check the comparison on the joining device and review the current request');
    if (!row.approved) {
      const currentHead = current(db).lease.body.head;
      if (expectedHead !== undefined && expectedHead !== currentHead)
        throw new Error('Workspace head changed; review membership before approving again');
      approvePending(db, row, p, currentHead);
    }
    return p.member;
  });
}
class EnrollmentConflict extends Error {}

function previouslyEnrolled(state: WorkspaceSnapshot, proposed: WorkspaceMember): boolean {
  const existing = state.members.find(member => member.id === proposed.id);
  if (!existing || proposed.role !== 'pq-browser') return false;
  // The ledger adds the approval timestamp. All submitted installation fields must still match.
  const { approvedAt: _recorded, ...recorded } = existing;
  const { approvedAt: _proposed, ...submitted } = proposed;
  if (state.revoked.includes(existing.id) || canonical(recorded) !== canonical(submitted))
    throw new EnrollmentConflict('This installation is enrolled with different account or device details.');
  return true;
}

function approvePending(db: DatabaseSync, row: InviteRow, p: Pending, currentHead: string): void {
  let head = currentHead;
  let alreadyEnrolled = false;
  if (p.credential)
    head = append(db, { type: 'account-credential', account: p.member.account!, credential: p.credential }, head).head;
  else if (p.member.role === 'pq-browser') {
    const b = current(db);
    const state = verifyWorkspaceState(b, b.delegation.body.workspaceId);
    const account = state.accounts.find(a => a.id === p.member.account);
    if (!account?.credentials.some((c) => c.credentialId === p.proofCredentialId))
      throw new Error('The passkey that verified this device was revoked. Ask the device to enroll again.');
    alreadyEnrolled = previouslyEnrolled(state, p.member);
  }
  if (!alreadyEnrolled) append(db, { type: 'add', member: p.member }, head);
  row.approved = true;
  row.approvedAt = Date.now();
  write(db, row);
}
export function workspaceJoinReceipt(
  dir: string,
  query: ReceiptQuery,
  expectedFingerprint?: string,
  remote = false,
): { status: 'pending' | 'approved'; state?: WorkspaceBundle; memberId?: string } {
  return transaction(dir, (db) => {
    const row = auth(db, query, true, remote);
    if (
      !row.pending?.verified ||
      row.pending.requestId !== query.requestId ||
      (expectedFingerprint && row.pending.member.certFingerprint !== expectedFingerprint)
    )
      throw new Error('Unverified enrollment request');
    if (!row.approved) return { status: 'pending' };
    const b = current(db);
    if (
      !verifyWorkspaceState(b, b.delegation.body.workspaceId).members.some(
        (m) => m.id === row.pending!.member.id,
      )
    )
      throw new Error('Enrollment revoked');
    return { status: 'approved', memberId: row.pending.member.id, state: b };
  });
}
export function listWorkspaceInvites(dir: string) {
  return transaction(dir, (db) => {
    activeWriter(db);
    const b = current(db),
      s = verifyWorkspaceState(b, b.delegation.body.workspaceId);
    return db
      .prepare('SELECT data FROM invitations')
      .all()
      .map((v) => JSON.parse(String(v.data)) as InviteRow)
      .filter((row) => !row.cancelled && !row.approved && row.expiresAt > Date.now())
      .map((row) => ({
        inviteId: row.id,
        role: row.role,
        expiresAt: row.expiresAt,
        ...(row.pending?.verified
          ? {
              label: row.pending.member.label,
              endpointId: row.pending.member.id,
              comparison: row.pending.comparison,
              ...(row.pending.member.role === 'pq-browser' ? deviceReview(s, row.pending) : {}),
            }
          : {}),
      }));
  });
}
export function cancelWorkspaceInvite(dir: string, id: string): void {
  transaction(dir, (db) => {
    activeWriter(db);
    const row = read(db, id);
    if (row.approved) throw new Error('Use revoke for an approved device');
    if (row.relayDigest) write(db, { ...row, cancelled: true });
    else db.prepare('DELETE FROM invitations WHERE id=?').run(id);
  });
}

/** Keep a live remote signal slot only while this process still represents the issuing writer. */
export function assertRemoteWorkspaceInvite(dir: string, id: string, applicantPin: string, resume = false): void {
  transaction(dir, (db) => {
    activeWriter(db);
    const row = read(db, id);
    const bundle = current(db);
    if (
      row.remoteFingerprint !== applicantPin ||
      (!resume && row.expiresAt <= Date.now()) ||
      row.generation !== bundle.delegation.body.generation
    )
      throw new Error('Remote invitation expired or cancelled');
    if (resume && (!row.approved || !verifyWorkspaceState(bundle, bundle.delegation.body.workspaceId).members.some(
      member => member.id === row.pending?.member.id && member.certFingerprint === applicantPin,
    ))) throw new Error('Only an approved remote enrollment for a current device can resume');
  });
}

/**
 * Newest first. Retain spent addresses so a restarted writer can reconcile broker tombstones.
 * `over`: every grant this invitation can have at the broker has expired by itself.
 */
export function browserInviteGrants(dir: string) {
  return transaction(dir, db => {
    activeWriter(db);
    const bundle = current(db);
    const roster = verifyWorkspaceState(bundle, bundle.delegation.body.workspaceId);
    return db.prepare("SELECT data FROM invitations WHERE json_extract(data,'$.relayDigest') IS NOT NULL ORDER BY json_extract(data,'$.issuedAt') DESC").all().map(raw => {
      const row = JSON.parse(String(raw.data)) as InviteRow;
      const expiresAt = row.approvedAt ? row.approvedAt + APPROVED_INVITE_GRACE_MS : row.expiresAt;
      const active = (!row.enrollmentGrant || row.approved || matchesEnrollmentGrant(db, roster, row.enrollmentGrant)) &&
        row.role === 'pq-browser' && !row.cancelled && expiresAt > Date.now() &&
        row.generation === roster.generation && (!row.approved || roster.members.some(m => m.id === row.pending?.member.id));
      const over = Math.max(row.expiresAt, expiresAt) <= Date.now();
      return { inviteId: row.id, relayDigest: row.relayDigest!, expiresAt, active, over };
    });
  });
}

const grantSetting = (endpointId: string) => 'browserEnrollmentGrant:' + endpointId;
const memberDigest = (member: WorkspaceMember) => digest(canonical(member));

function matchesEnrollmentGrant(db: DatabaseSync, state: WorkspaceSnapshot, grant: EnrollmentGrant): boolean {
  const member = state.members.find(m => m.id === grant.memberId);
  return grant.workspaceId === state.workspaceId && grant.generation === state.generation &&
    grant.writerId === state.writerId && state.leaseUntil > Date.now() &&
    member?.role === 'pq-browser' && member.account === grant.accountId &&
    memberDigest(member) === grant.memberDigest &&
    get<EnrollmentGrant>(db, grantSetting(grant.memberId))?.id === grant.id;
}

function requireEnrollmentGrant(db: DatabaseSync, state: WorkspaceSnapshot, grant: EnrollmentGrant) {
  if (!matchesEnrollmentGrant(db, state, grant)) throw new Error('Browser enrollment authority unavailable');
}

/** Writer-local settings are never included in exported membership checkpoints. */
export function setBrowserEnrollmentGrant(dir: string, endpointId: string, enabled: boolean): void {
  transaction(dir, db => {
    activeWriter(db);
    const bundle = current(db);
    const state = verifyWorkspaceState(bundle, bundle.delegation.body.workspaceId);
    const member = state.members.find(m => m.id === endpointId);
    if (!enabled) {
      db.prepare('DELETE FROM settings WHERE k=?').run(grantSetting(endpointId));
      return;
    }
    if (member?.role !== 'pq-browser' || !member.account || state.leaseUntil <= Date.now() ||
      !state.accounts.some(a => a.id === member.account && a.credentials.length))
      throw new Error('Choose a current browser installation with an active account passkey');
    const grant: EnrollmentGrant = {
      id: randomUUID(), workspaceId: state.workspaceId, generation: state.generation, writerId: state.writerId,
      memberId: member.id, memberDigest: memberDigest(member), accountId: member.account,
    };
    put(db, grantSetting(endpointId), grant);
  });
}

const encoded = (max: number) => z.string().min(1).max(max).regex(/^[\w-]+$/);
const inviteTarget = { inviteId: z.uuid() };
const approvalTarget = {
  ...inviteTarget, requestId: z.uuid(), comparison: z.string().regex(/^[0-9A-F]{10}$/), head: encoded(43).length(43),
};
const enrollmentRequest = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('create') }),
  z.strictObject({ op: z.literal('review'), ...inviteTarget }),
  z.strictObject({ op: z.literal('cancel'), ...inviteTarget }),
  z.strictObject({ op: z.literal('challenge'), ...approvalTarget }),
  z.strictObject({
    op: z.literal('approve'), ...approvalTarget, challengeId: z.uuid(), credentialId: encoded(2048),
    assertion: z.strictObject({ authenticatorData: encoded(8192), clientDataJSON: encoded(16384), signature: encoded(1024) }),
  }),
]);

function checkedPending(state: WorkspaceSnapshot, row: InviteRow, target: z.infer<z.ZodObject<typeof approvalTarget>>): Pending {
  const p = row.pending;
  const account = state.accounts.find(a => a.id === row.enrollmentGrant!.accountId);
  if (!p?.verified || p.credential || p.member.role !== 'pq-browser' || p.member.account !== account?.id ||
    !account?.credentials.some(c => c.credentialId === p.proofCredentialId) ||
    p.requestId !== target.requestId || p.comparison !== target.comparison || state.head !== target.head ||
    state.revoked.includes(p.member.id))
    throw new Error('Enrollment request changed');
  previouslyEnrolled(state, p.member);
  return p;
}

export function createBrowserEnrollmentRpc(dataDir: string, localMemberId: string) {
  const writerState = (db: DatabaseSync, signal: AbortSignal) => {
    signal.throwIfAborted();
    activeWriter(db);
    const bundle = current(db);
    const state = verifyWorkspaceState(bundle, bundle.delegation.body.workspaceId);
    if (state.writerId !== localMemberId || !state.browserDevices || !state.rendezvousNamespace || state.leaseUntil <= Date.now())
      throw new Error('Browser enrollment authority unavailable');
    return state;
  };
  const capability = (signal: AbortSignal): { status: number; body?: EnrollmentCapability } => {
    try {
      transaction(dataDir, db => writerState(db, signal));
      return { status: 200, body: { enrollment: 1 } };
    } catch {
      return { status: 403 };
    }
  };
  const rpc = async (session: SessionContext, packet: unknown, signal: AbortSignal): Promise<{
    status: number; body?: EnrollmentCreated | EnrollmentReview | EnrollmentChallenge | EnrollmentApproved;
  }> => {
    const parsed = enrollmentRequest.safeParse(packet);
    if (!parsed.success) return { status: 400 };
    const request = parsed.data;
    const scoped = <T>(fn: (db: DatabaseSync, state: WorkspaceSnapshot, grant: EnrollmentGrant) => T) =>
      transaction(dataDir, db => {
        const state = writerState(db, signal);
        const grant = get<EnrollmentGrant>(db, grantSetting(session.memberId));
        if (!grant || grant.memberId !== session.memberId || grant.accountId !== session.accountId)
          throw new Error('Browser enrollment authority unavailable');
        requireEnrollmentGrant(db, state, grant);
        return fn(db, state, grant);
      });
    const scopedInvite = (db: DatabaseSync, grant: EnrollmentGrant, inviteId: string) => {
      const row = read(db, inviteId);
      const expiresAt = row.approvedAt === undefined ? row.expiresAt : row.approvedAt + APPROVED_INVITE_GRACE_MS;
      if (row.enrollmentGrant?.id !== grant.id || row.cancelled || expiresAt <= Date.now() ||
        (row.approved && request.op !== 'review'))
        throw new Error('Scoped invitation unavailable');
      return row;
    };
    try {
      if (request.op === 'create') return scoped((db, state, grant) => {
        // Retain completed requests through the receipt window. Keep capacity for invites from the writer CLI.
        db.prepare("DELETE FROM invitations WHERE json_extract(data, '$.enrollmentGrant') IS NOT NULL AND json_extract(data, '$.expiresAt') < ?")
          .run(Date.now() - APPROVED_INVITE_GRACE_MS);
        const usage = db.prepare(`SELECT COUNT(*) AS total,
          COUNT(CASE WHEN json_extract(data, '$.enrollmentGrant.memberId') = ? THEN 1 END) AS device FROM invitations`).get(grant.memberId)!;
        if (Number(usage.device) >= 8 || Number(usage.total) >= 448) return { status: 429 };
        const invite = issueInvite(db, state, { role: 'pq-browser' }, grant);
        const url = workspaceBrowserDeviceLink(invite, state.rendezvousNamespace);
        return { status: 200, body: { url, inviteId: invite.inviteId, expiresAt: invite.expiresAt } };
      });

      if (request.op === 'review' || request.op === 'cancel') return scoped((db, state, grant) => {
        const row = scopedInvite(db, grant, request.inviteId);
        if (request.op === 'cancel') {
          row.cancelled = true;
          delete row.approvalChallenge;
          write(db, row);
          return { status: 200 };
        }
        const p = row.pending;
        if (row.approved) {
          if (!p || !state.members.some(m => m.id === p.member.id && m.account === grant.accountId))
            throw new Error('Enrolled device unavailable');
          return { status: 200, body: { status: 'approved', memberId: p.member.id } };
        }
        const body: EnrollmentReview = p?.verified
          ? { status: 'ready', requestId: p.requestId, comparison: p.comparison, head: state.head, member: p.member }
          : { status: 'waiting' };
        return { status: 200, body };
      });

      // Every assertion challenge commits to the reviewed request, current head, grant and authenticated session.
      const result = scoped((db, state, grant) => {
        const row = scopedInvite(db, grant, request.inviteId);
        const p = checkedPending(state, row, request);
        const pendingDigest = digest(canonical(p));
        const credentials = state.accounts.find(a => a.id === grant.accountId)!.credentials;
        const options = state.browserDevices!;
        const approval: ApprovalChallenge | undefined = request.op === 'challenge'
          ? { id: randomUUID(), expiresAt: Math.min(row.expiresAt, Date.now() + 60_000), sessionId: session.sessionId,
              head: state.head, pendingDigest }
          : row.approvalChallenge;
        if (!approval || approval.expiresAt <= Date.now() || approval.sessionId !== session.sessionId ||
          approval.head !== state.head || approval.pendingDigest !== pendingDigest)
          throw new Error('Approval challenge unavailable');
        const bytes = challenge('browser-enrollment-approval', { grant, inviteId: row.id, approval });
        if (request.op === 'challenge') {
          row.approvalChallenge = approval;
          write(db, row);
          return { kind: 'challenge' as const, body: { challenge: bytes.toString('base64url'), challengeId: approval.id,
            expiresAt: approval.expiresAt, credentialIds: credentials.map(c => c.credentialId) } };
        }
        if (request.challengeId !== approval.id) throw new Error('Approval challenge unavailable');
        // Commit consumption before checking the signature, including on a failed assertion.
        delete row.approvalChallenge;
        write(db, row);
        return { kind: 'verification' as const, approval, bytes, options, credential: credentials.find(c => c.credentialId === request.credentialId) };
      });
      if (result.kind === 'challenge') return { status: 200, body: result.body };
      if (request.op !== 'approve' || !result.credential ||
        !await verifyPasskeyAssertion({
          rpId: result.options.rpId, origins: [result.options.origin], publicKey: result.credential.publicKey,
          challenge: result.bytes, signature: request.assertion,
        })) return { status: 403 };
      return scoped((db, state, grant) => {
        const row = scopedInvite(db, grant, request.inviteId);
        const p = checkedPending(state, row, request);
        if (result.approval.pendingDigest !== digest(canonical(p)) || result.approval.expiresAt <= Date.now() ||
          !state.accounts.find(a => a.id === grant.accountId)?.credentials.some(c =>
            c.credentialId === result.credential!.credentialId && c.publicKey === result.credential!.publicKey))
          throw new Error('Enrollment authorization changed');
        approvePending(db, row, p, state.head);
        return { status: 200, body: { memberId: p.member.id } };
      });
    } catch (cause) {
      return { status: cause instanceof EnrollmentConflict ? 409 : 403 };
    }
  };
  return { capability, rpc };
}
