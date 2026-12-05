import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateEndpoint } from '../../security/crypto.js';
import { createSoftPasskey } from '../../security/ledger/testing.js';
import {
  addAccountCredential,
  append,
  canonical,
  challenge,
  createSigningKey,
  digest,
  exportWorkspaceState,
  installWriter,
  readWorkspace,
  revokeAccountCredential,
  signPq,
  transaction,
  validateMember,
  verifyPq,
  verifyWorkspaceState,
  type WorkspaceBundle,
  type WorkspaceMember,
} from '../authority.js';
import {
  advanceWorkspaceView,
  mlDsa87Spki,
  mlKem1024Spki,
  verifyWorkspaceState as verifyCore,
  type LedgerHooks,
} from './ledger-core.js';

const origin = 'https://workspace.example';
const rpId = 'workspace.example';
const b64 = (bytes = 32) => randomBytes(bytes).toString('base64url');

async function workspace(t: { after(fn: () => void): void }, browser = true) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-ledger-core-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = createSigningKey();
  const workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const bridge = await generateEndpoint(workspaceId, 'bridge');
  const writer: WorkspaceMember = {
    role: 'bridge',
    id: bridge.endpoint.id,
    bridgeId: 'writer',
    label: 'Bridge',
    endpoint: bridge.endpoint,
    publicKey: createSigningKey().publicKey,
    authPublicKey: (await createSoftPasskey({ origin, rpId })).publicKey,
    certFingerprint: Array(32).fill('AB').join(':'),
  };
  installWriter(dir, root, writer, 'strict', undefined, undefined, browser ? { browserDevices: { version: 1, origin, rpId } } : {});
  return { dir, root, workspaceId, writer };
}
async function device(workspaceId: string, account: string, overrides: Partial<WorkspaceMember> = {}) {
  const endpoint = (await generateEndpoint(workspaceId, 'browser')).endpoint;
  const key = createSigningKey();
  const member: WorkspaceMember = {
    role: 'pq-browser',
    id: endpoint.id,
    label: 'Phone',
    endpoint,
    publicKey: key.publicKey,
    keyProtection: 'native',
    appContext: 'browser',
    account,
    rendezvousGrantDigest: b64(),
    ...overrides,
  };
  return { key, member };
}
async function credential() {
  const passkey = await createSoftPasskey({ origin, rpId });
  return { credentialId: passkey.credentialId, publicKey: passkey.publicKey };
}
function op(dir: string, value: Parameters<typeof append>[1]) {
  const head = readWorkspace(dir)!.head;
  return transaction(dir, (db) => append(db, value, head));
}
function signed<T>(body: T, privateKey: string) {
  return { body, signature: signPq(privateKey, challenge('record', body)) };
}
function pureHooks() {
  const checks: Array<[string, Uint8Array, string]> = [];
  const hooks: LedgerHooks = {
    sha256: (bytes) => createHash('sha256').update(bytes).digest(),
    signingKey: (spki) => void mlDsa87Spki(spki),
    kemKey: (spki) => void mlKem1024Spki(spki),
    verify: (publicKey, message, signature) => void checks.push([publicKey, message, signature]),
    now: () => Date.now(),
  };
  return {
    hooks,
    verify(value: unknown, workspaceId: string) {
      checks.length = 0;
      const state = verifyCore(value, workspaceId, hooks);
      if (!checks.every(([key, message, signature]) => verifyPq(key, Buffer.from(message), signature)))
        throw new Error('Invalid workspace signature');
      return state;
    },
  };
}

test('a version 3 ledger keeps its delegation shape and refuses browser devices and account records', async (t) => {
  const w = await workspace(t, false);
  const bundle = exportWorkspaceState(w.dir);
  assert.deepEqual(Object.keys(bundle.delegation.body).sort(), [
    'generation', 'members', 'policy', 'previous', 'rendezvousNamespace', 'revoked', 'type', 'version', 'workspaceId',
    'writerId', 'writerPublicKey',
  ]);
  assert.equal(bundle.delegation.body.version, 3);
  const state = verifyWorkspaceState(bundle, w.workspaceId);
  assert.equal(state.head, digest(canonical(bundle.delegation.body)));
  assert.deepEqual(Object.keys(state).sort(), [
    'accounts', 'delegationVersion', 'generation', 'head', 'leaseOrder', 'leaseUntil', 'members', 'policy',
    'rendezvousNamespace', 'revision', 'revoked', 'workspaceId', 'writerId',
  ]);
  assert.equal(state.delegationVersion, 3);
  assert.deepEqual(state.accounts, []);
  assert.equal(state.browserDevices, undefined);
  const account = b64();
  const { member } = await device(w.workspaceId, account);
  const passkey = await credential();
  assert.throws(() => op(w.dir, { type: 'add', member }), /Browser devices are not authorized for this workspace/);
  assert.throws(() => op(w.dir, { type: 'account-credential', account, credential: passkey }), /Browser devices are not authorized for this workspace/);
  assert.throws(() => op(w.dir, { type: 'account-credential-revoke', account, credentialId: passkey.credentialId }),
    /Browser devices are not authorized for this workspace/);
  assert.throws(() => validateMember(member, w.workspaceId, 'standard'), /Browser devices are not authorized/);
  assert.deepEqual(exportWorkspaceState(w.dir).records, []);
});

test('ledger rules keep device keys and passkeys unique and accounts bounded', async (t) => {
  const w = await workspace(t);
  const accountA = b64(), accountB = b64();
  const first = await credential();
  const spare = await credential();
  const { member: phone } = await device(w.workspaceId, accountA);
  assert.throws(() => op(w.dir, { type: 'add', member: phone }), /Browser device account has no active passkey/);
  op(w.dir, { type: 'account-credential', account: accountA, credential: first });
  op(w.dir, { type: 'add', member: phone });

  const { member: copy } = await device(w.workspaceId, accountA, { publicKey: phone.publicKey });
  assert.throws(() => op(w.dir, { type: 'add', member: copy }), /already used or revoked/);
  const { member: sameGrant } = await device(w.workspaceId, accountA, { rendezvousGrantDigest: phone.rendezvousGrantDigest });
  assert.throws(() => op(w.dir, { type: 'add', member: sameGrant }), /already used or revoked/);
  assert.throws(() => op(w.dir, { type: 'account-credential', account: accountB, credential: first }), /already used or revoked/);
  assert.throws(() => op(w.dir, { type: 'account-credential', account: accountB, credential: { ...spare, credentialId: first.credentialId } }),
    /already used or revoked/);
  assert.throws(() => op(w.dir, { type: 'account-credential', account: accountB, credential: { credentialId: b64(), publicKey: phone.endpoint.publicKey } }),
    /already used or revoked/);
  assert.throws(() => op(w.dir, { type: 'account-credential', account: accountB, credential: { credentialId: b64(), publicKey: w.writer.authPublicKey! } }),
    /already used or revoked/);
  assert.throws(() => op(w.dir, { type: 'account-credential', account: accountB, credential: { credentialId: b64(), publicKey: 'A'.repeat(87) } }),
    /Invalid workspace account credential/);

  for (let i = 1; i < 8; i++) op(w.dir, { type: 'account-credential', account: accountA, credential: await credential() });
  assert.throws(() => op(w.dir, { type: 'account-credential', account: accountA, credential: spare }), /Account credential limit reached/);
  const state = readWorkspace(w.dir)!;
  for (const c of state.accounts[0].credentials) op(w.dir, { type: 'account-credential-revoke', account: accountA, credentialId: c.credentialId });
  assert.equal(readWorkspace(w.dir)!.accounts[0].credentials.length, 0);
  assert.ok(readWorkspace(w.dir)!.members.some((m) => m.id === phone.id));
  assert.throws(() => op(w.dir, { type: 'account-credential-revoke', account: accountA, credentialId: first.credentialId }), /Invalid account credential revocation/);
  assert.throws(() => op(w.dir, { type: 'account-credential', account: accountA, credential: { ...spare, credentialId: first.credentialId } }),
    /already used or revoked/);
  assert.throws(() => op(w.dir, { type: 'account-credential', account: accountB, credential: { ...spare, credentialId: first.credentialId } }),
    /already used or revoked/);
  const { member: tablet } = await device(w.workspaceId, accountA);
  assert.throws(() => op(w.dir, { type: 'add', member: tablet }), /no active passkey/);

  const forbidden: Partial<WorkspaceMember>[] = [
    { authPublicKey: (await credential()).publicKey },
    { bridgeId: 'x' },
    { certFingerprint: Array(32).fill('CD').join(':') },
    { lan: { host: '10.0.0.2', port: 47641 } },
    { browserGatewayOrigin: 'https://gateway.example' },
    { rendezvousEncryptionKey: 'A'.repeat(2120) },
    { credentialId: b64() },
    { origin },
    { rpId },
  ];
  for (const extra of forbidden) {
    const { member } = await device(w.workspaceId, accountA, extra);
    assert.throws(() => validateMember(member, w.workspaceId, 'strict', true), Error, JSON.stringify(Object.keys(extra)));
  }
  for (const missing of ['keyProtection', 'appContext', 'account', 'rendezvousGrantDigest'] as const) {
    const { member } = await device(w.workspaceId, accountA);
    delete member[missing];
    assert.throws(() => validateMember(member, w.workspaceId, 'strict', true), /Post-quantum browser device credential required/);
  }
  for (const extra of [{ keyProtection: 'native' }, { appContext: 'browser' }, { account: accountA }] as Partial<WorkspaceMember>[])
    assert.throws(() => validateMember({ ...w.writer, ...extra }, w.workspaceId, 'strict', true), /require a post-quantum browser device/);
});

test('advanceWorkspaceView keeps the newest bundle and refuses divergent or regressing history', async (t) => {
  const w = await workspace(t);
  const { hooks } = pureHooks();
  const nodeHooks: LedgerHooks = { ...hooks, verify: (key, message, signature) => {
    if (!verifyPq(key, Buffer.from(message), signature)) throw new Error('Invalid workspace signature');
  } };
  const account = b64();
  op(w.dir, { type: 'account-credential', account, credential: await credential() });
  const fork = join(w.dir, '..', 'fork-' + b64(8));
  cpSync(w.dir, fork, { recursive: true });
  t.after(() => rmSync(fork, { recursive: true, force: true }));
  const one = exportWorkspaceState(w.dir);
  const { member } = await device(w.workspaceId, account);
  op(w.dir, { type: 'add', member });
  const two = exportWorkspaceState(w.dir);

  const first = advanceWorkspaceView(null, one, w.workspaceId, nodeHooks);
  assert.equal(first.changed, true);
  const newer = advanceWorkspaceView(one, two, w.workspaceId, nodeHooks);
  assert.equal(newer.changed, true);
  assert.equal(newer.bundle.records.length, 2);
  assert.ok(newer.state.members.some((m) => m.id === member.id));
  const same = advanceWorkspaceView(two, structuredClone(two), w.workspaceId, nodeHooks);
  assert.equal(same.changed, false);
  assert.equal(same.bundle, two);
  const older = advanceWorkspaceView(two, one, w.workspaceId, nodeHooks);
  assert.equal(older.changed, false);
  assert.equal(older.state.revision, 2);

  op(fork, { type: 'account-credential', account: b64(), credential: await credential() });
  op(fork, { type: 'account-credential', account: b64(), credential: await credential() });
  op(fork, { type: 'account-credential', account: b64(), credential: await credential() });
  const divergent = exportWorkspaceState(fork);
  assert.throws(() => advanceWorkspaceView(two, divergent, w.workspaceId, nodeHooks), /Conflicting workspace history/);

  // A root-signed successor generation that forgets a revocation the browser already saw.
  op(w.dir, { type: 'revoke', id: member.id });
  const revoked = exportWorkspaceState(w.dir);
  const state = verifyWorkspaceState(revoked, w.workspaceId);
  const writerKey = createSigningKey();
  const successor = (revocations: string[]): WorkspaceBundle => {
    const d = signed({ ...revoked.delegation.body, generation: 2, writerPublicKey: writerKey.publicKey, members: state.members,
      revoked: revocations, accounts: state.accounts, previous: { generation: 1, revision: state.revision, head: state.head } }, w.root.privateKey);
    const issuedAt = Date.now();
    const lease = signed({ type: 'lease' as const, workspaceId: w.workspaceId, generation: 2, revision: 0, head: digest(canonical(d.body)),
      issuedAt, order: 2 ** 50, expiresAt: issuedAt + 3_600_000 }, writerKey.privateKey);
    return { rootPublicKey: revoked.rootPublicKey, delegation: d, records: [], lease } as WorkspaceBundle;
  };
  assert.throws(() => advanceWorkspaceView(revoked, successor([]), w.workspaceId, nodeHooks), /Recovery omitted known revocation/);
  const recovered = advanceWorkspaceView(revoked, successor([member.id]), w.workspaceId, nodeHooks);
  assert.equal(recovered.changed, true);
  assert.equal(recovered.state.generation, 2);
  assert.throws(() => advanceWorkspaceView(recovered.bundle, revoked, w.workspaceId, nodeHooks), /Stale workspace generation/);
});

test('the core with pure hooks matches the bridge verifier and rejects the same tampered bundles', async (t) => {
  const w = await workspace(t);
  const pure = pureHooks();
  const account = b64();
  const passkey = await credential();
  op(w.dir, { type: 'account-credential', account, credential: passkey });
  const devices = [await device(w.workspaceId, account), await device(w.workspaceId, account, { keyProtection: 'wrapped', appContext: 'standalone' })];
  for (const { member } of devices) op(w.dir, { type: 'add', member });
  op(w.dir, { type: 'account-credential', account, credential: await credential() });
  op(w.dir, { type: 'account-credential-revoke', account, credentialId: passkey.credentialId });
  op(w.dir, { type: 'revoke', id: devices[0].member.id });
  const bundle = exportWorkspaceState(w.dir);
  const expected = verifyWorkspaceState(bundle, w.workspaceId);
  assert.deepEqual(pure.verify(bundle, w.workspaceId), expected);
  assert.equal(expected.delegationVersion, 4);
  assert.deepEqual(expected.browserDevices, { version: 1, origin, rpId });
  assert.equal(expected.accounts.length, 1);
  assert.deepEqual(expected.accounts[0].revokedCredentials, [passkey.credentialId]);

  const tampered: WorkspaceBundle[] = [];
  const signature = structuredClone(bundle);
  const sig = signature.records[1].signature;
  signature.records[1].signature = sig.slice(0, 10) + (sig[10] === 'A' ? 'B' : 'A') + sig.slice(11);
  tampered.push(signature);
  const label = structuredClone(bundle);
  const record = label.records[1].body;
  if (record.op.type === 'add') record.op.member.label = 'Attacker';
  tampered.push(label);
  const dropped = structuredClone(bundle);
  dropped.records.splice(3, 1);
  tampered.push(dropped);
  const accounts = structuredClone(bundle);
  if (accounts.delegation.body.version === 4) accounts.delegation.body.accounts.push({ id: b64(), credentials: [], revokedCredentials: [] });
  tampered.push(accounts);
  for (const value of tampered) {
    assert.throws(() => verifyWorkspaceState(value, w.workspaceId));
    assert.throws(() => pure.verify(value, w.workspaceId));
  }
});
