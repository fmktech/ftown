import { z } from 'zod';
import { isWorkspaceGatewayOrigin } from '../browser-invitation.js';
import { fromBase64Url, fromHex, startsWithBytes, toBase64Url, utf8, type Bytes } from './bytes.js';

/**
 * Signed workspace ledger rules shared by the bridge and the browser. The bridge supplies OpenSSL-backed
 * hooks and verifies each signature inline. A browser supplies WebCrypto or bundled hooks, records the
 * signature checks, and trusts the returned state only after all of them pass.
 */
export interface LedgerHooks {
  sha256(bytes: Uint8Array): Uint8Array;
  /** Throws unless the value is a canonical ML-DSA-87 SubjectPublicKeyInfo. */
  signingKey(spki: string): void;
  /** Throws unless the value is a canonical ML-KEM-1024 SubjectPublicKeyInfo. */
  kemKey(spki: string): void;
  /** Throws on an invalid signature, or records the check for the caller to complete. */
  verify(publicKey: string, message: Uint8Array, signature: string): void;
  now(): number;
}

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
export const workspaceRole = z.enum(['bridge', 'client', 'browser', 'pq-browser']);
const policy = z.enum(['strict', 'standard']);
// The fingerprint binding is checked in validateMember, where the hash implementation is available.
const endpoint = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    ownerId: z.string().min(1).max(200),
    kind: z.enum(['bridge', 'browser', 'local-cli']),
    publicKey: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
  })
  .strict();
const credentialId = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[\w-]+$/);
/** Reported by the enrolling browser and shown to the owner. It is a label, not an attestation. */
export const keyProtection = z.enum(['native', 'wrapped']);
export type KeyProtection = z.infer<typeof keyProtection>;
/** Reported by the enrolling browser: a browser tab or an installed standalone web app. Not attested. */
export const appContext = z.enum(['browser', 'standalone']);
export type AppContext = z.infer<typeof appContext>;
/** A WebAuthn passkey used only for user verification on a workspace account. */
export const accountCredential = z.strictObject({
  credentialId,
  publicKey: point,
});
export type AccountCredential = z.infer<typeof accountCredential>;
export const accountState = z.strictObject({
  id,
  credentials: z.array(accountCredential).max(8),
  revokedCredentials: z.array(credentialId).max(64),
});
export type AccountState = z.infer<typeof accountState>;
export const browserDevices = z.strictObject({
  version: z.literal(1),
  origin: z.string().min(1).max(500),
  rpId: z.string().min(1).max(253),
});
export type BrowserDevices = z.infer<typeof browserDevices>;
export const workspaceMember = z.strictObject({
  id,
  role: workspaceRole,
  approvedAt: stamp.max(8_640_000_000_000_000).optional(),
  label: z.string().trim().min(1).max(120),
  publicKey: key,
  endpoint,
  authPublicKey: point.optional(),
  bridgeId: z
    .string()
    .regex(/^[\w-]{1,200}$/)
    .optional(),
  certFingerprint: z
    .string()
    .regex(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/)
    .optional(),
  lan: z
    .strictObject({
      host: z.string().min(1).max(253),
      port: z.number().int().min(1).max(65535),
    })
    .optional(),
  browserGatewayOrigin: z.string().refine(isWorkspaceGatewayOrigin).optional(),
  rendezvousEncryptionKey: key.optional(),
  rendezvousGrantDigest: id.optional(),
  credentialId: credentialId.optional(),
  origin: z.string().max(500).optional(),
  rpId: z.string().max(253).optional(),
  keyProtection: keyProtection.optional(),
  appContext: appContext.optional(),
  account: id.optional(),
});
export type WorkspaceMember = z.infer<typeof workspaceMember>;
export type WorkspacePolicy = z.infer<typeof policy>;
const delegationV3 = z.strictObject({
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
const delegationV4 = delegationV3.extend({
  version: z.literal(4),
  browserDevices,
  accounts: z.array(accountState).max(512),
});
const delegation = z.discriminatedUnion('version', [delegationV3, delegationV4]);
export type WorkspaceDelegation = z.infer<typeof delegation>;
export const operation = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('add'), member: workspaceMember }),
  z.strictObject({ type: z.literal('revoke'), id }),
  z.strictObject({
    type: z.literal('account-credential'),
    account: id,
    credential: accountCredential,
  }),
  z.strictObject({
    type: z.literal('account-credential-revoke'),
    account: id,
    credentialId,
  }),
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
export const bundleSchema = z.strictObject({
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
  delegationVersion: 3 | 4;
  browserDevices?: BrowserDevices;
  accounts: AccountState[];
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
export function ledgerDigest(hooks: Pick<LedgerHooks, 'sha256'>, value: Uint8Array | string): string {
  return toBase64Url(hooks.sha256(typeof value === 'string' ? utf8(value) : value));
}
export function ledgerChallenge(hooks: Pick<LedgerHooks, 'sha256'>, domain: string, value: unknown): Bytes {
  return new Uint8Array(hooks.sha256(utf8('ftown-workspace-v3/' + domain + '\n' + canonical(value))));
}

export const ML_DSA_87_SPKI_PREFIX = fromHex('30820a32300b060960864801650304031303820a2100');
export const ML_KEM_1024_SPKI_PREFIX = fromHex('30820632300b06096086480165030404030382062100');
export const ML_DSA_87_PUBLIC_BYTES = 2592;
export const ML_KEM_1024_PUBLIC_BYTES = 1568;
export const ML_DSA_87_SIGNATURE_BYTES = 4627;

function spki(value: string, prefix: Uint8Array, publicBytes: number, name: string): Bytes {
  let der: Bytes;
  try {
    der = fromBase64Url(value, prefix.length + publicBytes);
  } catch {
    throw new Error('Expected ' + name + ' public key');
  }
  if (!startsWithBytes(der, prefix)) throw new Error('Expected ' + name + ' public key');
  return der;
}
/** Structural check. The raw public key is the suffix after the fixed algorithm header. */
export function mlDsa87Spki(value: string): Bytes {
  return spki(value, ML_DSA_87_SPKI_PREFIX, ML_DSA_87_PUBLIC_BYTES, 'ML-DSA-87');
}
export function mlKem1024Spki(value: string): Bytes {
  return spki(value, ML_KEM_1024_SPKI_PREFIX, ML_KEM_1024_PUBLIC_BYTES, 'ML-KEM-1024');
}

function signalId(value: unknown): value is string {
  try {
    fromBase64Url(value, 32);
    return true;
  } catch {
    return false;
  }
}
/** An account origin is the dashboard origin that owns the passkey: HTTPS, or the loopback name for development. */
export function validAccountOrigin(origin: string, rpId: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.origin === origin &&
      url.hostname === rpId &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'))
    );
  } catch {
    return false;
  }
}

export const BROWSER_DEVICES_UNAUTHORIZED = 'Browser devices are not authorized for this workspace';

export function validateMember(
  input: unknown,
  workspaceId: string,
  mode: WorkspacePolicy,
  hooks: LedgerHooks,
  options: { browserDevices?: boolean } = {},
): WorkspaceMember {
  const m = workspaceMember.parse(input);
  let raw: Uint8Array;
  try {
    raw = fromBase64Url(m.endpoint.publicKey, 65);
  } catch {
    throw new Error('Invalid workspace endpoint binding');
  }
  if (
    m.id !== m.endpoint.id ||
    ledgerDigest(hooks, raw) !== m.id ||
    raw[0] !== 4 ||
    m.endpoint.ownerId !== workspaceId ||
    m.endpoint.kind !== (m.role === 'bridge' ? 'bridge' : 'browser') ||
    m.authPublicKey === m.endpoint.publicKey
  )
    throw new Error('Invalid workspace endpoint binding');
  if (m.browserGatewayOrigin && (m.role !== 'bridge' || mode !== 'standard'))
    throw new Error('Only standard workspace bridges can advertise browser gateways');
  if (m.role === 'pq-browser') {
    if (!options.browserDevices) throw new Error(BROWSER_DEVICES_UNAUTHORIZED);
    if (
      !m.keyProtection ||
      !m.appContext ||
      !signalId(m.account) ||
      !signalId(m.rendezvousGrantDigest) ||
      m.authPublicKey ||
      m.bridgeId ||
      m.certFingerprint ||
      m.lan ||
      m.browserGatewayOrigin ||
      m.rendezvousEncryptionKey ||
      m.credentialId ||
      m.origin ||
      m.rpId
    )
      throw new Error('Post-quantum browser device credential required');
    hooks.signingKey(m.publicKey);
    return m;
  }
  if (m.keyProtection || m.appContext || m.account)
    throw new Error('Device account fields require a post-quantum browser device');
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
    hooks.signingKey(m.publicKey);
    if (
      m.rendezvousGrantDigest &&
      (m.role !== 'bridge' || !m.rendezvousEncryptionKey || !signalId(m.rendezvousGrantDigest))
    )
      throw new Error('Invalid workspace rendezvous grant');
    if (m.rendezvousEncryptionKey) {
      try {
        hooks.kemKey(m.rendezvousEncryptionKey);
      } catch {
        throw new Error('Invalid workspace rendezvous key');
      }
    }
    if (
      !m.authPublicKey ||
      !m.certFingerprint ||
      (m.role === 'bridge') !== !!m.bridgeId ||
      m.origin ||
      m.credentialId ||
      m.rpId
    )
      throw new Error('Invalid native member');
  }
  return m;
}

/** Throws unless the value is a passkey credential with a canonical uncompressed P-256 public key. */
export function validateAccountCredential(input: unknown): AccountCredential {
  const credential = accountCredential.parse(input);
  let raw: Uint8Array;
  try {
    raw = fromBase64Url(credential.publicKey, 65);
  } catch {
    throw new Error('Invalid workspace account credential');
  }
  if (raw[0] !== 4) throw new Error('Invalid workspace account credential');
  return credential;
}

/** Membership and account state while a ledger is replayed. */
interface LedgerState {
  members: WorkspaceMember[];
  revoked: string[];
  /** Undefined when the delegation does not authorize browser devices. */
  accounts?: AccountState[];
}

function credentialConflictsWithMember(credential: AccountCredential, member: WorkspaceMember): boolean {
  return (
    credential.publicKey === member.publicKey ||
    credential.publicKey === member.authPublicKey ||
    credential.publicKey === member.endpoint.publicKey ||
    (member.role === 'browser' && credential.credentialId === member.credentialId)
  );
}
/** A passkey names one account, once. A revoked credential id is never reused. */
export function assertCredentialAvailable(
  accounts: readonly AccountState[],
  members: readonly WorkspaceMember[],
  credential: AccountCredential,
): void {
  if (
    accounts.some(
      (a) =>
        a.revokedCredentials.includes(credential.credentialId) ||
        a.credentials.some((c) => c.credentialId === credential.credentialId || c.publicKey === credential.publicKey),
    ) ||
    members.some((m) => credentialConflictsWithMember(credential, m))
  )
    throw new Error('Workspace account credential already used or revoked');
}
function addCredential(state: LedgerState, accountId: string, input: unknown): void {
  if (!state.accounts) throw new Error(BROWSER_DEVICES_UNAUTHORIZED);
  const credential = validateAccountCredential(input);
  assertCredentialAvailable(state.accounts, state.members, credential);
  let account = state.accounts.find((a) => a.id === accountId);
  if (!account) {
    if (state.accounts.length >= 512) throw new Error('Workspace account limit reached');
    account = { id: accountId, credentials: [], revokedCredentials: [] };
    state.accounts.push(account);
  }
  if (account.credentials.length >= 8) throw new Error('Account credential limit reached');
  account.credentials.push({
    credentialId: credential.credentialId,
    publicKey: credential.publicKey,
  });
}
function revokeCredential(state: LedgerState, accountId: string, credentialId: string): void {
  if (!state.accounts) throw new Error(BROWSER_DEVICES_UNAUTHORIZED);
  const account = state.accounts.find((a) => a.id === accountId);
  const index = account ? account.credentials.findIndex((c) => c.credentialId === credentialId) : -1;
  if (!account || index < 0) throw new Error('Invalid account credential revocation');
  if (account.revokedCredentials.length >= 64) throw new Error('Account credential history is full');
  account.credentials.splice(index, 1);
  account.revokedCredentials.push(credentialId);
}
function loadAccounts(input: readonly AccountState[]): AccountState[] {
  const accounts: AccountState[] = [];
  const state: LedgerState = { members: [], revoked: [], accounts };
  for (const account of input) {
    if (accounts.some((a) => a.id === account.id)) throw new Error('Duplicate workspace account');
    const revokedCredentials = [...account.revokedCredentials];
    if (
      new Set(revokedCredentials).size !== revokedCredentials.length ||
      revokedCredentials.some((revoked) =>
        accounts.some(
          (a) => a.revokedCredentials.includes(revoked) || a.credentials.some((c) => c.credentialId === revoked),
        ),
      )
    )
      throw new Error('Workspace account credential already used or revoked');
    // Revoked ids are recorded first so an active credential can never repeat one.
    accounts.push({ id: account.id, credentials: [], revokedCredentials });
    for (const credential of account.credentials) addCredential(state, account.id, credential);
  }
  return accounts;
}

/** Device keys are never shared, and a passkey is never also a device or endpoint key. */
function deviceConflict(existing: WorkspaceMember, member: WorkspaceMember): boolean {
  if (existing.role !== 'pq-browser' && member.role !== 'pq-browser') return false;
  return !!existing.rendezvousGrantDigest && existing.rendezvousGrantDigest === member.rendezvousGrantDigest;
}
function add(state: LedgerState, member: WorkspaceMember, requireActiveCredential: boolean): void {
  const { members, revoked } = state;
  if (
    members.length >= 512 ||
    revoked.includes(member.id) ||
    members.some(
      (m) =>
        m.id === member.id ||
        m.publicKey === member.publicKey ||
        (!!m.authPublicKey && m.authPublicKey === member.authPublicKey) ||
        (!!m.bridgeId && m.bridgeId === member.bridgeId) ||
        (!!m.certFingerprint && m.certFingerprint === member.certFingerprint) ||
        deviceConflict(m, member),
    ) ||
    state.accounts?.some((a) => a.credentials.some((c) => credentialConflictsWithMember(c, member)))
  )
    throw new Error('Workspace member already used or revoked');
  if (member.role === 'pq-browser') {
    const account = state.accounts?.find((a) => a.id === member.account);
    if (!account || (requireActiveCredential && !account.credentials.length))
      throw new Error('Browser device account has no active passkey');
  }
  members.push(member);
}

function authenticate<T>(record: { body: T; signature: string }, publicKey: string, hooks: LedgerHooks): T {
  hooks.verify(publicKey, ledgerChallenge(hooks, 'record', record.body), record.signature);
  return record.body;
}

export function verifyWorkspaceState(
  value: unknown,
  expectedWorkspaceId: string,
  hooks: LedgerHooks,
): WorkspaceSnapshot {
  const b = bundleSchema.parse(value);
  const d = authenticate(b.delegation, b.rootPublicKey, hooks);
  let root: Uint8Array;
  try {
    root = fromBase64Url(b.rootPublicKey, 60, 4500);
  } catch {
    throw new Error('Invalid workspace trust anchor or generation');
  }
  if (
    d.workspaceId !== expectedWorkspaceId ||
    ledgerDigest(hooks, root) !== expectedWorkspaceId ||
    d.generation < 1 ||
    (d.generation === 1) !== (d.previous === null) ||
    (d.previous && d.previous.generation + 1 !== d.generation)
  )
    throw new Error('Invalid workspace trust anchor or generation');
  hooks.signingKey(d.writerPublicKey);
  if (d.version === 4 && !validAccountOrigin(d.browserDevices.origin, d.browserDevices.rpId))
    throw new Error('Invalid browser device origin');
  const browserDevices = d.version === 4;
  const state: LedgerState = {
    members: [],
    revoked: [...d.revoked],
    ...(d.version === 4 ? { accounts: loadAccounts(d.accounts) } : {}),
  };
  // A delegation carries devices across generations even after their account's last passkey was revoked.
  for (const m of d.members) add(state, validateMember(m, d.workspaceId, d.policy, hooks, { browserDevices }), false);
  if (!state.members.some((m) => m.id === d.writerId && m.role === 'bridge'))
    throw new Error('Unknown enrollment bridge');
  let head = ledgerDigest(hooks, canonical(d));
  let revision = 0;
  for (const record of b.records) {
    const r = authenticate(record, d.writerPublicKey, hooks);
    if (
      r.workspaceId !== d.workspaceId ||
      r.generation !== d.generation ||
      r.previous !== head ||
      r.revision !== ++revision
    )
      throw new Error('Invalid workspace ledger ancestry');
    const op = r.op;
    if (op.type === 'add')
      add(
        state,
        validateMember(op.member, d.workspaceId, d.policy, hooks, {
          browserDevices,
        }),
        true,
      );
    else if (op.type === 'revoke') {
      const removed = op.id;
      const index = state.members.findIndex((m) => m.id === removed);
      if (index < 0 || removed === d.writerId) throw new Error('Invalid workspace revocation');
      state.members.splice(index, 1);
      state.revoked.push(removed);
    } else if (op.type === 'account-credential') addCredential(state, op.account, op.credential);
    else revokeCredential(state, op.account, op.credentialId);
    head = ledgerDigest(hooks, canonical(r));
  }
  const l = authenticate(b.lease, d.writerPublicKey, hooks);
  if (
    l.workspaceId !== d.workspaceId ||
    l.generation !== d.generation ||
    l.head !== head ||
    l.revision !== revision ||
    l.issuedAt > hooks.now() + 30_000 ||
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
    members: state.members,
    revoked: state.revoked,
    leaseUntil: l.expiresAt,
    ...(l.order !== undefined ? { leaseOrder: l.order } : {}),
    ...(d.rendezvousNamespace ? { rendezvousNamespace: d.rendezvousNamespace } : {}),
    delegationVersion: d.version,
    ...(d.version === 4 ? { browserDevices: { ...d.browserDevices } } : {}),
    accounts: state.accounts ?? [],
  };
}

export function leaseOrdering(state: { leaseOrder?: number; leaseUntil: number }): number {
  return state.leaseOrder ?? state.leaseUntil;
}

/**
 * Chooses which of two verified bundles a browser keeps, with the same ancestry rules a bridge applies on
 * import. A newer bundle must extend the stored history or, for a new generation, keep every known revocation.
 */
export function advanceWorkspaceView(
  previous: WorkspaceBundle | null,
  next: unknown,
  workspaceId: string,
  hooks: LedgerHooks,
): { bundle: WorkspaceBundle; state: WorkspaceSnapshot; changed: boolean } {
  const bundle = bundleSchema.parse(next);
  const state = verifyWorkspaceState(bundle, workspaceId, hooks);
  if (!previous) return { bundle, state, changed: true };
  const old = verifyWorkspaceState(previous, workspaceId, {
    ...hooks,
    verify: () => {},
  });
  if (state.generation < old.generation) throw new Error('Stale workspace generation');
  if (state.generation === old.generation) {
    const common = Math.min(state.revision, old.revision);
    const priorBody = common ? previous.records[common - 1].body : previous.delegation.body;
    const nextBody = common ? bundle.records[common - 1].body : bundle.delegation.body;
    if (ledgerDigest(hooks, canonical(priorBody)) !== ledgerDigest(hooks, canonical(nextBody)))
      throw new Error('Conflicting workspace history');
    if (
      state.revision < old.revision ||
      (state.revision === old.revision && leaseOrdering(state) <= leaseOrdering(old))
    )
      return { bundle: previous, state: old, changed: false };
    return { bundle, state, changed: true };
  }
  if (omitsKnownRevocation(old, state)) throw new Error('Recovery omitted known revocation');
  return { bundle, state, changed: true };
}

/** A later generation keeps every revoked member, and every revoked passkey while it still admits browser devices. */
export function omitsKnownRevocation(
  old: Pick<WorkspaceSnapshot, 'revoked' | 'accounts'>,
  next: Pick<WorkspaceSnapshot, 'revoked' | 'accounts' | 'delegationVersion'>,
): boolean {
  if (old.revoked.some((id) => !next.revoked.includes(id))) return true;
  if (next.delegationVersion !== 4) return false;
  const revoked = new Set(next.accounts.flatMap((account) => account.revokedCredentials));
  return old.accounts.some((account) => account.revokedCredentials.some((credentialId) => !revoked.has(credentialId)));
}
