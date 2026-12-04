import { opensslPqSignature } from './pq-provider.js';
import {
  attachContinuity,
  advanceGuard,
  checkStoredHead,
  continuityPath,
  continuityStamp,
  noteFork,
  readGuard,
  frozenHandoff,
  saveFrozenHandoff,
  forkEvidence,
} from './continuity.js';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyPairKeyObjectResult,
} from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { lanAddress, type PeerLanAddress } from '../peer-lan-address.js';
import { endpointSchema } from '../security/bridge/metadata.js';
import { isWorkspaceGatewayOrigin } from './browser-invitation.js';
import { rendezvousAuthority, rendezvousNamespace, signalId } from './rendezvous-wire.js';

const id = z.string().regex(/^[\w-]{43}$/);
const point = z.string().regex(/^[\w-]{87}$/);
const key = z
  .string()
  .min(80)
  .max(6000)
  .regex(/^[\w-]+$/);
const stamp = z.number().int().nonnegative().safe();
// The largest wire envelope is a signed writer handoff with one checkpoint.
export const MAX_ROSTER_BYTES = 32 * 1024 * 1024;
const MAX_CHECKPOINT_BYTES = MAX_ROSTER_BYTES - 64 * 1024;
export const workspaceRole = z.enum(['bridge', 'client', 'browser']);
const policy = z.enum(['strict', 'standard']);
export const workspaceMember = z.strictObject({
  id,
  role: workspaceRole,
  approvedAt: stamp.max(8_640_000_000_000_000).optional(),
  label: z.string().trim().min(1).max(120),
  publicKey: key,
  endpoint: endpointSchema,
  authPublicKey: point,
  bridgeId: z
    .string()
    .regex(/^[\w-]{1,200}$/)
    .optional(),
  certFingerprint: z
    .string()
    .regex(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/)
    .optional(),
  lan: z
    .strictObject({ host: z.string().min(1).max(253), port: z.number().int().min(1).max(65535) })
    .optional(),
  browserGatewayOrigin: z.string().refine(isWorkspaceGatewayOrigin).optional(),
  rendezvousEncryptionKey: key.optional(),
  rendezvousGrantDigest: id.optional(),
  credentialId: z
    .string()
    .min(1)
    .max(2048)
    .regex(/^[\w-]+$/)
    .optional(),
  origin: z.string().max(500).optional(),
  rpId: z.string().max(253).optional(),
});
export type WorkspaceMember = z.infer<typeof workspaceMember>;
export type WorkspacePolicy = z.infer<typeof policy>;
const delegation = z.strictObject({
  version: z.literal(3),
  type: z.literal('writer'),
  workspaceId: id,
  generation: stamp,
  writerId: id,
  writerPublicKey: key,
  policy,
  members: z.array(workspaceMember).min(1).max(512),
  revoked: z.array(id).max(10000),
  previous: z.strictObject({ generation: stamp, revision: stamp, head: id }).nullable(),
  rendezvousNamespace: id.optional(),
});
const operation = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('add'), member: workspaceMember }),
  z.strictObject({ type: z.literal('revoke'), id }),
]);
const transition = z.strictObject({
  type: z.literal('membership'),
  workspaceId: id,
  generation: stamp,
  revision: stamp,
  previous: id,
  op: operation,
});
const lease = z.strictObject({
  type: z.literal('lease'),
  workspaceId: id,
  generation: stamp,
  revision: stamp,
  head: id,
  issuedAt: stamp,
  expiresAt: stamp,
  order: stamp.min(1).optional(),
});
const signed = <T extends z.ZodType>(body: T) =>
  z.strictObject({
    body,
    signature: z
      .string()
      .min(100)
      .max(8200)
      .regex(/^[\w-]+$/),
  });
const bundleSchema = z.strictObject({
  rootPublicKey: key,
  delegation: signed(delegation),
  records: z.array(signed(transition)).max(4096),
  lease: signed(lease),
});
export type WorkspaceBundle = z.infer<typeof bundleSchema>;
export interface WorkspaceSnapshot {
  workspaceId: string;
  generation: number;
  revision: number;
  head: string;
  policy: WorkspacePolicy;
  writerId: string;
  leaseUntil: number;
  leaseOrder?: number;
  rendezvousNamespace?: string;
  members: WorkspaceMember[];
  revoked: string[];
}
const DAY = 86_400_000;
export function canonical(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!value || typeof value !== 'object') throw new Error('Invalid workspace record');
  return (
    '{' +
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
      .join(',') +
    '}'
  );
}
export function digest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('base64url');
}
export function challenge(domain: string, value: unknown): Buffer {
  return createHash('sha256')
    .update('ftown-workspace-v3/' + domain + '\n' + canonical(value))
    .digest();
}
export function createSigningKey(): { privateKey: string; publicKey: string } {
  const generate = generateKeyPairSync as unknown as (type: 'ml-dsa-87') => KeyPairKeyObjectResult;
  let privateKey: string;
  try {
    privateKey = generate('ml-dsa-87').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  } catch {
    try {
      privateKey = execFileSync('openssl', ['genpkey', '-algorithm', 'ML-DSA-87'], {
        encoding: 'utf8',
        timeout: 12_000,
        maxBuffer: 32_768,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      throw new Error('Workspace signing requires Node 24.8+ or an OpenSSL 3.5+ executable');
    }
  }
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url');
  publicPq(publicKey);
  if (Number(process.versions.node.split('.')[0]) < 24) {
    const message = challenge('provider-check', publicKey);
    if (!verifyPq(publicKey, message, signPq(privateKey, message)))
      throw new Error('Workspace ML-DSA provider failed its signature check');
  }
  return { privateKey, publicKey };
}
function publicPq(value: string) {
  const pub = createPublicKey({ key: Buffer.from(value, 'base64url'), type: 'spki', format: 'der' });
  const spki = pub.export({ format: 'der', type: 'spki' });
  if (
    spki.length !== 2614 ||
    spki.toString('base64url') !== value ||
    spki.subarray(0, 22).toString('hex') !== '30820a32300b060960864801650304031303820a2100'
  )
    throw new Error('Expected ML-DSA-87 public key');
  return pub;
}
export function signPq(privatePem: string, bytes: Buffer): string {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    return (opensslPqSignature(privatePem, bytes) as Buffer).toString('base64url');
  }
  return sign(null, bytes, createPrivateKey(privatePem)).toString('base64url');
}
export function verifyPq(publicKey: string, bytes: Buffer, signature: string): boolean {
  try {
    if (typeof signature !== 'string' || signature.length !== 6170) return false;
    const sig = Buffer.from(signature, 'base64url'),
      key = publicPq(publicKey);
    if (sig.length !== 4627 || sig.toString('base64url') !== signature) return false;
    if (Number(process.versions.node.split('.')[0]) < 24)
      return opensslPqSignature(key.export({ type: 'spki', format: 'pem' }).toString(), bytes, sig) === true;
    return verify(null, bytes, key, sig);
  } catch {
    return false;
  }
}
function signedRecord<T>(body: T, pem: string) {
  return { body, signature: signPq(pem, challenge('record', body)) };
}
function authenticate<T>(record: { body: T; signature: string }, publicKey: string): T {
  if (!verifyPq(publicKey, challenge('record', record.body), record.signature))
    throw new Error('Invalid workspace signature');
  return record.body;
}
export function validateMember(input: unknown, workspaceId: string, mode: WorkspacePolicy): WorkspaceMember {
  const m = workspaceMember.parse(input);
  const raw = Buffer.from(m.endpoint.publicKey, 'base64url');
  if (
    m.id !== m.endpoint.id ||
    digest(raw) !== m.id ||
    raw.length !== 65 ||
    raw[0] !== 4 ||
    m.endpoint.ownerId !== workspaceId ||
    m.endpoint.kind !== (m.role === 'bridge' ? 'bridge' : 'browser') ||
    m.authPublicKey === m.endpoint.publicKey
  )
    throw new Error('Invalid workspace endpoint binding');
  if (m.browserGatewayOrigin && (m.role !== 'bridge' || mode !== 'standard'))
    throw new Error('Only standard workspace bridges can advertise browser gateways');
  if (m.role === 'browser') {
    if (
      mode !== 'standard' ||
      !m.origin ||
      !m.rpId ||
      !m.credentialId ||
      !point.safeParse(m.publicKey).success ||
      m.authPublicKey !== m.publicKey ||
      m.certFingerprint ||
      m.bridgeId ||
      m.lan ||
      m.rendezvousEncryptionKey ||
      m.rendezvousGrantDigest
    )
      throw new Error('Standard browser credential required');
    const origin = new URL(m.origin);
    if (origin.origin !== m.origin || origin.protocol !== 'https:' || origin.hostname !== m.rpId)
      throw new Error('Invalid WebAuthn relying party');
  } else {
    publicPq(m.publicKey);
    if (
      m.rendezvousGrantDigest &&
      (m.role !== 'bridge' || !m.rendezvousEncryptionKey || !signalId(m.rendezvousGrantDigest))
    )
      throw new Error('Invalid workspace rendezvous grant');
    if (m.rendezvousEncryptionKey) {
      const kem = createPublicKey({
        key: Buffer.from(m.rendezvousEncryptionKey, 'base64url'),
        format: 'der',
        type: 'spki',
      });
      const der = kem.export({ format: 'der', type: 'spki' });
      if (
        der.length !== 1590 ||
        der.subarray(0, 22).toString('hex') !== '30820632300b06096086480165030404030382062100' ||
        der.toString('base64url') !== m.rendezvousEncryptionKey
      )
        throw new Error('Invalid workspace rendezvous key');
    }
    if (!m.certFingerprint || (m.role === 'bridge') !== !!m.bridgeId || m.origin || m.credentialId || m.rpId)
      throw new Error('Invalid native member');
  }
  return m;
}
function add(members: WorkspaceMember[], revoked: string[], member: WorkspaceMember): void {
  if (
    members.length >= 512 ||
    revoked.includes(member.id) ||
    members.some(
      (m) =>
        m.id === member.id ||
        m.publicKey === member.publicKey ||
        m.authPublicKey === member.authPublicKey ||
        (!!m.bridgeId && m.bridgeId === member.bridgeId) ||
        (!!m.certFingerprint && m.certFingerprint === member.certFingerprint),
    )
  )
    throw new Error('Workspace member already used or revoked');
  members.push(member);
}
export function verifyWorkspaceState(value: unknown, expectedWorkspaceId: string): WorkspaceSnapshot {
  const b = bundleSchema.parse(value);
  const d = authenticate(b.delegation, b.rootPublicKey);
  if (
    d.workspaceId !== expectedWorkspaceId ||
    digest(Buffer.from(b.rootPublicKey, 'base64url')) !== expectedWorkspaceId ||
    d.generation < 1 ||
    (d.generation === 1) !== (d.previous === null) ||
    (d.previous && d.previous.generation + 1 !== d.generation)
  )
    throw new Error('Invalid workspace trust anchor or generation');
  publicPq(d.writerPublicKey);
  const members: WorkspaceMember[] = [];
  const revoked = [...d.revoked];
  for (const m of d.members) add(members, revoked, validateMember(m, d.workspaceId, d.policy));
  if (!members.some((m) => m.id === d.writerId && m.role === 'bridge'))
    throw new Error('Unknown enrollment bridge');
  let head = digest(canonical(d));
  let revision = 0;
  for (const record of b.records) {
    const r = authenticate(record, d.writerPublicKey);
    if (
      r.workspaceId !== d.workspaceId ||
      r.generation !== d.generation ||
      r.previous !== head ||
      r.revision !== ++revision
    )
      throw new Error('Invalid workspace ledger ancestry');
    if (r.op.type === 'add') add(members, revoked, validateMember(r.op.member, d.workspaceId, d.policy));
    else {
      const removed = r.op.id;
      const index = members.findIndex((m) => m.id === removed);
      if (index < 0 || removed === d.writerId) throw new Error('Invalid workspace revocation');
      members.splice(index, 1);
      revoked.push(removed);
    }
    head = digest(canonical(r));
  }
  const l = authenticate(b.lease, d.writerPublicKey);
  if (
    l.workspaceId !== d.workspaceId ||
    l.generation !== d.generation ||
    l.head !== head ||
    l.revision !== revision ||
    l.issuedAt > Date.now() + 30_000 ||
    l.expiresAt <= l.issuedAt ||
    l.expiresAt - l.issuedAt > DAY
  )
    throw new Error('Invalid workspace lease');
  return {
    workspaceId: d.workspaceId,
    generation: d.generation,
    revision,
    head,
    policy: d.policy,
    writerId: d.writerId,
    members,
    revoked,
    leaseUntil: l.expiresAt,
    ...(l.order !== undefined ? { leaseOrder: l.order } : {}),
    ...(d.rendezvousNamespace ? { rendezvousNamespace: d.rendezvousNamespace } : {}),
  };
}
// Older checkpoints use the signed expiry as their broker revision. Start new counters
// above all legacy millisecond timestamps and keep the actual authorization deadline independent.
const INITIAL_LEASE_ORDER = 2 ** 50;
export function leaseOrdering(state: { leaseOrder?: number; leaseUntil: number }): number {
  return state.leaseOrder ?? state.leaseUntil;
}
function issueLease(
  bundle: Pick<WorkspaceBundle, 'records' | 'delegation'> & Partial<Pick<WorkspaceBundle, 'lease'>>,
  writer: string,
) {
  const d = bundle.delegation.body,
    last = bundle.records.at(-1)?.body;
  const issuedAt = Date.now();
  const prior = bundle.lease?.body;
  const order = Math.max(INITIAL_LEASE_ORDER, (prior?.order ?? prior?.expiresAt ?? 0) + 1);
  return signedRecord(
    {
      type: 'lease' as const,
      workspaceId: d.workspaceId,
      generation: d.generation,
      revision: last?.revision ?? 0,
      head: digest(canonical(last ?? d)),
      issuedAt,
      order,
      expiresAt: issuedAt + DAY,
    },
    writer,
  );
}
const dbPath = (dir: string) => join(dir, 'workspace-v3', 'trust.sqlite');
function openWorkspaceDatabase(path: string, readOnly = false): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly });
  try {
    // SQLite busy handlers belong to each connection, including the long-lived data_version reader.
    db.exec('PRAGMA busy_timeout=5000');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function workspaceExists(dir: string): boolean {
  // An interrupted join has a durable nonce before it has membership. Only an accepted
  // bundle or an independent retained checkpoint selects workspace mode at startup.
  for (const [path, table, query] of [
    [continuityPath(dir), 'checkpoint', 'SELECT 1 FROM checkpoint WHERE id=1'],
    [dbPath(dir), 'settings', "SELECT 1 FROM settings WHERE k='bundle'"],
  ] as const) {
    if (!existsSync(path)) continue;
    let db: DatabaseSync | undefined;
    try {
      db = openWorkspaceDatabase(path, true);
      if (
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
        db.prepare(query).get()
      )
        return true;
    } catch {
      return true;
    } finally {
      db?.close();
    }
  }
  return false;
}
export function transaction<T>(dir: string, fn: (db: DatabaseSync) => T, repair = false): T {
  mkdirSync(join(dir, 'workspace-v3'), { recursive: true, mode: 0o700 });
  const db = openWorkspaceDatabase(dbPath(dir));
  try {
    chmodSync(dbPath(dir), 0o600);
    attachContinuity(db, dir);
    db.exec(
      'BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS continuity.checkpoint(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS continuity.clock(id INTEGER PRIMARY KEY CHECK(id=1),high INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS continuity.forks(generation INTEGER PRIMARY KEY, a TEXT NOT NULL,b TEXT NOT NULL)',
    );
    db.exec(
      'CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE IF NOT EXISTS invitations(id TEXT PRIMARY KEY, data TEXT NOT NULL)',
    );
    if (!repair) checkStoredHead(db, get<WorkspaceBundle>(db, 'bundle'));
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}
export function get<T>(db: DatabaseSync, k: string): T | null {
  const row = db.prepare('SELECT v FROM settings WHERE k=?').get(k);
  return row ? (JSON.parse(String(row.v)) as T) : null;
}
export function put(db: DatabaseSync, k: string, v: unknown): void {
  // Check the serialized size before committing any head, writer key, invitation approval, or lease.
  const wire = JSON.stringify(v);
  if (k === 'bundle') {
    if (Buffer.byteLength(wire) > MAX_CHECKPOINT_BYTES)
      throw new Error(
        'Workspace checkpoint reached its transport limit. Use workspace transfer-out and transfer-in to start a compact generation, or recover with the offline kit.',
      );
    const b = v as WorkspaceBundle;
    const state = verifyWorkspaceState(b, readGuard(db)?.workspaceId ?? b.delegation.body.workspaceId);
    advanceGuard(db, state, (revision) =>
      digest(canonical(revision ? b.records[revision - 1].body : b.delegation.body)),
    );
  }
  db.prepare('INSERT OR REPLACE INTO settings(k,v) VALUES (?,?)').run(k, wire);
}
export function current(db: DatabaseSync): WorkspaceBundle {
  const b = get<WorkspaceBundle>(db, 'bundle');
  if (!b) throw new Error('Workspace not initialized');
  return b;
}
export function activeWriter(db: DatabaseSync): string {
  const key = get<string>(db, 'writer');
  if (!key || frozenHandoff(db) || readGuard(db)?.quarantined || get(db, 'quarantine') || get(db, 'handoff'))
    throw new Error('Enrollment bridge required');
  return key;
}
function checkClock(db: DatabaseSync): void {
  const high = Math.max(
    get<number>(db, 'clock') ?? 0,
    Number(db.prepare('SELECT high FROM continuity.clock WHERE id=1').get()?.high ?? 0),
  );
  const now = Date.now();
  if (now + 30_000 < high) throw new Error('Workspace clock moved backwards');
  if (now > high + 30_000) {
    put(db, 'clock', now);
    db.prepare('INSERT OR REPLACE INTO continuity.clock(id,high) VALUES(1,?)').run(now);
  }
}
function loadWorkspaceState(db: DatabaseSync): WorkspaceBundle | null {
  const b = get<WorkspaceBundle>(db, 'bundle');
  if (!b) return null;
  checkClock(db);
  if (readGuard(db)?.quarantined || get(db, 'quarantine'))
    throw new Error('Workspace history requires recovery');
  const writer = get<string>(db, 'writer');
  if (writer && !frozenHandoff(db) && !get(db, 'handoff') && b.lease.body.expiresAt < Date.now() + DAY / 2) {
    b.lease = issueLease(b, writer);
    put(db, 'bundle', b);
  }
  return b;
}
export function exportWorkspaceState(dir: string): WorkspaceBundle {
  if (!existsSync(dbPath(dir)) && !existsSync(continuityPath(dir)))
    throw new Error('Workspace not initialized');
  const bundle = transaction(dir, loadWorkspaceState);
  if (!bundle) throw new Error('Workspace not initialized');
  return bundle;
}
interface ReadCache {
  db: DatabaseSync;
  inode: string;
  version: number;
  snapshot: WorkspaceSnapshot | null;
  checkedAt: number;
}
const readers = new Map<string, ReadCache>();
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}
export function readWorkspace(dir: string): WorkspaceSnapshot | null {
  if (!existsSync(dbPath(dir)) && !existsSync(continuityPath(dir))) return null;
  if (!existsSync(dbPath(dir)))
    throw new Error('Missing workspace trust database. Restore the retained checkpoint.');
  const path = dbPath(dir),
    info = statSync(path, { bigint: true }),
    inode = info.dev + '/' + info.ino + '/' + continuityStamp(dir);
  let cache = readers.get(path);
  if (!cache || cache.inode !== inode) {
    const db = openWorkspaceDatabase(path, true);
    cache?.db.close();
    cache = {
      db,
      inode,
      version: -1,
      snapshot: null,
      checkedAt: 0,
    };
    readers.set(path, cache);
  }
  const now = Date.now();
  if (now + 30_000 < cache.checkedAt) throw new Error('Workspace clock moved backwards');
  const version = Number(cache.db.prepare('PRAGMA data_version').get()?.data_version);
  if (cache.snapshot && cache.version === version && now - cache.checkedAt < 30_000) return cache.snapshot;
  // Capture the version before loading: an intervening commit invalidates this snapshot on the next read.
  // Resolve a missing bundle and verify its continuity in the same transaction as the signed state.
  const b = transaction(dir, loadWorkspaceState);
  if (!b) return null;
  cache.snapshot = freeze(verifyWorkspaceState(b, b.delegation.body.workspaceId));
  cache.version = version;
  cache.checkedAt = now;
  return cache.snapshot;
}
export function requireWorkspaceMember(dir: string, id: string): WorkspaceMember {
  const s = readWorkspace(dir);
  const m = s?.members.find((m) => m.id === id);
  if (!s || s.leaseUntil <= Date.now() || !m)
    throw new Error('Workspace device is unavailable, revoked or its lease has expired');
  return m;
}
export function append(
  db: DatabaseSync,
  op: z.infer<typeof operation>,
  expectedHead: string,
): WorkspaceSnapshot {
  checkClock(db);
  const b = current(db);
  const d = b.delegation.body;
  const writer = activeWriter(db);
  if (b.lease.body.head !== expectedHead) throw new Error('Workspace head changed; inspect and approve again');
  if (b.records.length >= 4096)
    throw new Error(
      'Workspace generation is full. Transfer its writer to compact the signed membership history.',
    );
  b.records.push(
    signedRecord(
      {
        type: 'membership',
        workspaceId: d.workspaceId,
        generation: d.generation,
        revision: b.records.length + 1,
        previous: expectedHead,
        // Only the writer establishes the approval time displayed to other devices.
        op: op.type === 'add' ? { ...op, member: { ...op.member, approvedAt: Date.now() } } : op,
      },
      writer,
    ),
  );
  b.lease = issueLease(b, writer);
  const s = verifyWorkspaceState(b, d.workspaceId);
  if (s.members.length > 512)
    throw new Error(
      'Workspace membership limit reached. Revoke unused memberships before approving another device.',
    );
  if (s.revoked.length + s.members.length > 10000)
    throw new Error(
      'Lifetime workspace identity limit reached. Initialize a new workspace before enrolling additional identities.',
    );
  put(db, 'bundle', b);
  return s;
}
export function revokeWorkspaceMember(dir: string, id: string, expectedHead: string): WorkspaceSnapshot {
  return transaction(dir, (db) => {
    const snapshot = append(db, { type: 'revoke', id }, expectedHead);
    db.prepare(
      "DELETE FROM invitations WHERE json_type(data,'$.remoteFingerprint') = 'text' AND COALESCE(json_extract(data,'$.approved'), 0) = 0",
    ).run();
    return snapshot;
  });
}
export function importWorkspaceState(
  dir: string,
  value: unknown,
  expectedWorkspaceId?: string,
): WorkspaceSnapshot {
  const b = bundleSchema.parse(value);
  const outcome = transaction(
    dir,
    (db) => {
      checkClock(db);
      const previous = get<WorkspaceBundle>(db, 'bundle');
      const guard = readGuard(db);
      if (previous && !guard)
        throw new Error('Missing workspace continuity checkpoint. Use offline-root recovery.');
      const anchor = guard?.workspaceId ?? expectedWorkspaceId;
      if (!anchor || (expectedWorkspaceId && anchor !== expectedWorkspaceId))
        throw new Error('Independently verified workspace anchor required');
      const next = verifyWorkspaceState(b, anchor);
      if (previous) {
        const old = verifyWorkspaceState(previous, anchor);
        if (next.generation < old.generation) throw new Error('Stale workspace generation');
        if (next.generation === old.generation) {
          const common = Math.min(next.revision, old.revision);
          const priorBody = common ? previous.records[common - 1].body : previous.delegation.body;
          const nextBody = common ? b.records[common - 1].body : b.delegation.body;
          if (digest(canonical(priorBody)) !== digest(canonical(nextBody))) {
            noteFork(db, next, previous, b);
            put(db, 'quarantine', true);
            return null;
          }
          if (readGuard(db)?.quarantined || get(db, 'quarantine'))
            throw new Error('Conflicting workspace history requires root recovery');
          if (
            next.revision < old.revision ||
            (next.revision === old.revision && leaseOrdering(next) <= leaseOrdering(old))
          ) {
            checkStoredHead(db, previous);
            return old;
          }
        } else {
          if (old.revoked.some((id) => !next.revoked.includes(id)))
            throw new Error('Recovery omitted known revocation');
          put(db, 'writer', null);
          put(db, 'quarantine', false);
          put(db, 'handoff', null);
          db.exec('DELETE FROM invitations');
        }
      }
      put(db, 'bundle', b);
      return next;
    },
    true,
  );
  if (!outcome) throw new Error('Conflicting workspace history quarantined');
  return outcome;
}
export function installWriter(
  dir: string,
  root: { publicKey: string; privateKey: string },
  member: WorkspaceMember,
  mode: WorkspacePolicy,
  previous?: WorkspaceBundle,
  handoff?: WriterHandoff,
): WorkspaceSnapshot {
  const writer = createSigningKey();
  const workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const old = previous ? verifyWorkspaceState(previous, workspaceId) : null;
  return transaction(
    dir,
    (db) => {
      const existing = get<WorkspaceBundle>(db, 'bundle');
      if (handoff && existing && get(db, 'completedHandoff') === digest(canonical(handoffBody(handoff)))) {
        checkStoredHead(db, existing);
        return verifyWorkspaceState(existing, workspaceId);
      }
      const retained = readGuard(db);
      if (retained) {
        if (retained.workspaceId !== workspaceId || !old || !previous || old.generation < retained.generation) {
          throw new Error('Recovery checkpoint predates the retained workspace generation');
        }
        if (old.generation === retained.generation) {
          const ancestor =
            retained.revision === 0 ? previous.delegation.body : previous.records[retained.revision - 1]?.body;
          if (!ancestor || digest(canonical(ancestor)) !== retained.head)
            throw new Error('Recovery checkpoint does not contain the retained workspace head');
        }
      }
      const known = existing ? verifyWorkspaceState(existing, workspaceId) : null;
      if (
        known &&
        (!old ||
          known.generation !== old.generation ||
          known.revision > old.revision ||
          (known.revision === old.revision && known.head !== old.head) ||
          known.revoked.some((id) => !old.revoked.includes(id)))
      )
        throw new Error('Recovery checkpoint is stale or inconsistent');
      if (handoff) {
        if (
          !old ||
          !previous ||
          handoff.successor !== member.id ||
          handoff.workspaceId !== workspaceId ||
          handoff.head !== old.head ||
          handoff.generation !== old.generation ||
          !old.members.some(
            (m) => m.id === member.id && m.role === 'bridge' && m.certFingerprint === member.certFingerprint,
          ) ||
          !verifyPq(
            previous.delegation.body.writerPublicKey,
            challenge('handoff', handoffBody(handoff)),
            handoff.signature,
          )
        ) {
          throw new Error('Invalid workspace writer handoff');
        }
      }
      if (old?.revoked.includes(member.id)) throw new Error('Cannot promote a revoked endpoint');
      const checkpointRevocations = readGuard(db)?.revoked ?? [];
      const revoked =
        handoff && old
          ? [...new Set([...old.revoked, ...checkpointRevocations])]
          : old
            ? [
                ...new Set([
                  ...checkpointRevocations,
                  ...old.revoked,
                  ...old.members.filter((m) => m.id !== member.id).map((m) => m.id),
                ]),
              ]
            : [];
      const d = signedRecord(
        {
          type: 'writer' as const,
          version: 3 as const,
          workspaceId,
          generation: (old?.generation ?? 0) + 1,
          writerId: member.id,
          writerPublicKey: writer.publicKey,
          rendezvousNamespace: rendezvousNamespace(rendezvousAuthority(writer.privateKey, workspaceId)),
          policy: mode,
          members: handoff && old ? old.members : [{ ...member, approvedAt: Date.now() }],
          revoked,
          previous: old ? { generation: old.generation, revision: old.revision, head: old.head } : null,
        },
        root.privateKey,
      );
      const b: WorkspaceBundle = {
        rootPublicKey: root.publicKey,
        delegation: d,
        records: [],
        lease: issueLease({ delegation: d, records: [] }, writer.privateKey),
      };
      const snapshot = verifyWorkspaceState(b, workspaceId);
      put(db, 'bundle', b);
      put(db, 'writer', writer.privateKey);
      put(db, 'upstream', null);
      put(db, 'initializing', null);
      put(db, 'completedHandoff', handoff ? digest(canonical(handoffBody(handoff))) : null);
      put(db, 'quarantine', false);
      put(db, 'handoff', null);
      db.exec('DELETE FROM invitations');
      return snapshot;
    },
    true,
  );
}

export interface WriterHandoff {
  workspaceId: string;
  generation: number;
  head: string;
  successor: string;
  signature: string;
  checkpoint: WorkspaceBundle;
}
function handoffBody(handoff: Pick<WriterHandoff, 'workspaceId' | 'generation' | 'head' | 'successor'>) {
  return {
    workspaceId: handoff.workspaceId,
    generation: handoff.generation,
    head: handoff.head,
    successor: handoff.successor,
  };
}
export function prepareWorkspaceHandoff(dir: string, successor: string): WriterHandoff {
  return transaction(dir, (db) => {
    const frozen = frozenHandoff(db) ?? get<WriterHandoff>(db, 'handoff');
    if (frozen) {
      if (frozen.successor !== successor)
        throw new Error('Enrollment already frozen for a different successor');
      return frozen;
    }
    const key = activeWriter(db),
      checkpoint = current(db);
    const state = verifyWorkspaceState(checkpoint, checkpoint.delegation.body.workspaceId);
    if (successor === state.writerId || !state.members.some((m) => m.id === successor && m.role === 'bridge'))
      throw new Error('Select an enrolled successor bridge');
    const body = handoffBody({
      workspaceId: state.workspaceId,
      generation: state.generation,
      head: state.head,
      successor,
    });
    const handoff = { ...body, signature: signPq(key, challenge('handoff', body)), checkpoint };
    saveFrozenHandoff(db, handoff);
    put(db, 'handoff', handoff);
    return handoff;
  });
}

/** Signed records for restricted recovery/administration. Never grants membership to the caller. */
export function workspaceForkEvidence(dir: string, generation?: number): WorkspaceBundle[] {
  if (!workspaceExists(dir)) return [];
  return transaction(
    dir,
    (db) => {
      const guard = readGuard(db);
      return guard ? forkEvidence(db, generation ?? guard.generation) : [];
    },
    true,
  );
}

/** The enrollment connection supplies the reachable host; its port is from the signed member grant. */
export function workspacePeerBootstrap(dir: string, member: WorkspaceMember): PeerLanAddress | undefined {
  if (member.role !== 'bridge' || !member.lan) return undefined;
  const reader = readers.get(dbPath(dir));
  if (reader) {
    const upstream = get<{ address: { workspaceId: string; host: string; fingerprint: string } }>(
      reader.db,
      'upstream',
    )?.address;
    if (upstream?.workspaceId === member.endpoint.ownerId && upstream.fingerprint === member.certFingerprint) {
      const candidate = { host: upstream.host, port: member.lan.port };
      if (lanAddress(candidate)) return candidate;
    }
  }
  return lanAddress(member.lan) ? member.lan : undefined;
}
