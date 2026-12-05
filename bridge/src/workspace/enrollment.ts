import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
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

import { inviteRelaySecret, relayCapabilityDigest } from './pq/relay-identity.js';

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
    const b = current(db),
      s = verifyWorkspaceState(b, b.delegation.body.workspaceId);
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
  });
}
export function beginWorkspaceJoin(dir: string, query: InvitationRequest, remote = false) {
  return transaction(dir, (db) => {
    const row = auth(db, query, true, remote),
      b = current(db),
      d = b.delegation.body;
    const member = validateMember(query.member, d.workspaceId, d.policy, d.version === 4);
    if (!row.approved && row.role === 'bridge' && member.role === 'bridge' && d.version === 4 && !member.rendezvousGrantDigest && query.lanOnly !== true)
      throw new BridgeGrantRequired();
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
      let head = currentHead;
      if (p.credential)
        head = append(db, { type: 'account-credential', account: p.member.account!, credential: p.credential }, head).head;
      else if (p.member.role === 'pq-browser') {
        const b = current(db);
        const account = verifyWorkspaceState(b, b.delegation.body.workspaceId).accounts.find((a) => a.id === p.member.account);
        if (!account?.credentials.some((c) => c.credentialId === p.proofCredentialId))
          throw new Error('The passkey that verified this device was revoked. Ask the device to enroll again.');
      }
      append(db, { type: 'add', member: p.member }, head);
      row.approved = true;
      row.approvedAt = Date.now();
      write(db, row);
    }
    return p.member;
  });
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

/** Retain spent addresses so a restarted writer can reconcile broker tombstones. */
export function browserInviteGrants(dir: string) {
  return transaction(dir, db => {
    activeWriter(db);
    const bundle = current(db);
    const roster = verifyWorkspaceState(bundle, bundle.delegation.body.workspaceId);
    return db.prepare("SELECT data FROM invitations WHERE json_extract(data,'$.relayDigest') IS NOT NULL").all().map(raw => {
      const row = JSON.parse(String(raw.data)) as InviteRow;
      const expiresAt = row.approvedAt ? row.approvedAt + 15 * 60_000 : row.expiresAt;
      const active = row.role === 'pq-browser' && !row.cancelled && expiresAt > Date.now() &&
        row.generation === roster.generation && (!row.approved || roster.members.some(m => m.id === row.pending?.member.id));
      return { inviteId: row.id, relayDigest: row.relayDigest!, expiresAt, active };
    });
  });
}
