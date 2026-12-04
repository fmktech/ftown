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
  transaction,
  validateMember,
  verifyPq,
  verifyWorkspaceState,
  type WorkspaceBundle,
  type WorkspaceMember,
  type WorkspacePolicy,
} from './authority.js';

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
  attempts: number;
}
export interface InvitationRequest {
  inviteId: string;
  secret: string;
  member: WorkspaceMember;
  nonce: string;
}
export interface ProofRequest {
  inviteId: string;
  secret: string;
  requestId: string;
  proof: string | PasskeySignature;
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
export function createWorkspaceInvite(
  dir: string,
  options: { role: WorkspaceMember['role']; origin?: string; remoteFingerprint?: string },
): BrowserWorkspaceInvite {
  return transaction(dir, (db) => {
    activeWriter(db);
    const b = current(db),
      s = verifyWorkspaceState(b, b.delegation.body.workspaceId);
    if (!['browser', 'bridge', 'client'].includes(options.role)) throw new Error('Invalid invitation role');
    if (
      options.remoteFingerprint !== undefined &&
      (options.role === 'browser' || !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(options.remoteFingerprint))
    )
      throw new Error('Remote enrollment requires an independently pinned native device');
    let origin: string | undefined;
    if (options.role === 'browser') {
      if (s.policy !== 'standard') throw new Error('This workspace requires an installed post-quantum client. Run ftown dashboard on the enrollment bridge to open its local browser dashboard.');
      if (!options.origin) throw new Error('Start the bridge or provide --origin with the trusted HTTPS dashboard origin');
      const value = new URL(options.origin);
      if (value.protocol !== 'https:' || value.origin !== options.origin)
        throw new Error('A stable HTTPS origin is required');
      origin = value.origin;
    }
    const now = Date.now(),
      secret = randomBytes(32).toString('base64url');
    db.prepare("DELETE FROM invitations WHERE json_extract(data,'$.expiresAt') < ?").run(now - 7 * 86400_000);
    if (Number(db.prepare('SELECT COUNT(*) AS n FROM invitations').get()?.n) >= 512)
      throw new Error('Invitation capacity reached');
    const row: InviteRow = {
      id: randomUUID(),
      hash: digest(secret),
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
    const member = validateMember(query.member, d.workspaceId, d.policy);
    if (
      row.role !== member.role ||
      row.origin !== member.origin ||
      (remote && row.remoteFingerprint !== member.certFingerprint) ||
      typeof query.nonce !== 'string' ||
      !/^[\w-]{43}$/.test(query.nonce)
    )
      throw new Error('Invalid enrollment details');
    if (
      row.pending &&
      (canonical(member) !== canonical(row.pending.member) || query.nonce !== row.pending.nonce)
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
      });
      row.pending = {
        requestId,
        member,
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
      p = row.pending;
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
    return p;
  });
  const bytes = Buffer.from(result.challenge, 'base64url'),
    m = result.member;
  const valid =
    m.role === 'browser'
      ? typeof query.proof === 'object' &&
        (await verifyPasskeyAssertion({
          rpId: m.rpId!,
          origins: [m.origin!],
          publicKey: m.publicKey,
          challenge: bytes,
          signature: query.proof,
        }))
      : typeof query.proof === 'string' && verifyPq(m.publicKey, bytes, query.proof);
  if (!valid) throw new Error('Invalid enrollment proof');
  return transaction(dir, (db) => {
    const row = auth(db, query, true, remote);
    if (row.pending?.requestId !== result.requestId) throw new Error('Enrollment request changed');
    row.pending.verified = true;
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
      append(db, { type: 'add', member: p.member }, currentHead);
      row.approved = true;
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
    return db
      .prepare('SELECT data FROM invitations')
      .all()
      .map((v) => JSON.parse(String(v.data)) as InviteRow)
      .filter((row) => !row.approved && row.expiresAt > Date.now())
      .map((row) => ({
        inviteId: row.id,
        role: row.role,
        expiresAt: row.expiresAt,
        ...(row.pending?.verified
          ? {
              label: row.pending.member.label,
              endpointId: row.pending.member.id,
              comparison: row.pending.comparison,
            }
          : {}),
      }));
  });
}
export function cancelWorkspaceInvite(dir: string, id: string): void {
  transaction(dir, (db) => {
    activeWriter(db);
    if (read(db, id).approved) throw new Error('Use revoke for an approved device');
    db.prepare('DELETE FROM invitations WHERE id=?').run(id);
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
