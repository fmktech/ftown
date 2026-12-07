import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRendezvousIdentity, workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { generateEndpoint } from '../security/crypto.js';
import { createSoftPasskey, type SoftPasskey } from '../security/ledger/testing.js';
import type { PasskeySignature } from '../security/ledger/protocol.js';
import {
  addAccountCredential,
  canonical,
  createSigningKey,
  digest,
  exportWorkspaceState,
  importWorkspaceState,
  installWriter,
  peerLedgerVersions,
  readWorkspace,
  revokeAccountCredential,
  revokeWorkspaceMember,
  signPq,
  verifyWorkspaceState,
  type WorkspaceMember,
} from './authority.js';
import { createBrowserSessionApplication } from './browser-application.js';
import { ENROLLMENT_CAPABILITY_REQUEST, type EnrollmentChallenge, type EnrollmentCreated, type EnrollmentRequest, type EnrollmentReview } from './pq/enrollment-rpc.js';
import { parseWorkspacePairingLink } from './pq/pairing-link.js';
import { approveBridgeGrantRequest, authorizeBrowserDevices, initializeWorkspace, loadWorkspaceRendezvousKey, writeBridgeGrantRequest } from './device.js';
import {
  approveWorkspaceJoin,
  beginWorkspaceJoin,
  cancelWorkspaceInvite,
  browserInviteGrants,
  createWorkspaceInvite,
  listWorkspaceInvites,
  submitWorkspaceProof,
  setBrowserEnrollmentGrant,
  workspaceJoinReceipt,
} from './enrollment.js';
import {
  handleNativeJoinRequest,
  joinNativeWorkspace,
  nativeLocator,
  refreshWorkspaceFromWriter,
  startWorkspaceEnrollmentListener,
} from './listener.js';

const origin = 'https://workspace.example';
const rpId = 'workspace.example';
const phrase = 'disposable fixture passphrase';
const b64 = (bytes = 32) => randomBytes(bytes).toString('base64url');

function scratch(t: { after(fn: () => void): void }) {
  const base = mkdtempSync(join(tmpdir(), 'ftown-browser-device-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}
async function browserWorkspace(t: { after(fn: () => void): void }) {
  const dir = scratch(t);
  const root = createSigningKey();
  const workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const bridge = await generateEndpoint(workspaceId, 'bridge');
  installWriter(dir, root, {
    role: 'bridge', id: bridge.endpoint.id, bridgeId: 'writer', label: 'Bridge', endpoint: bridge.endpoint,
    publicKey: createSigningKey().publicKey, authPublicKey: (await createSoftPasskey({ origin, rpId })).publicKey,
    certFingerprint: Array(32).fill('AB').join(':'),
  }, 'strict', undefined, undefined, { browserDevices: { version: 1, origin, rpId } });
  return { dir, workspaceId, root };
}
async function device(workspaceId: string, account: string) {
  const endpoint = (await generateEndpoint(workspaceId, 'browser')).endpoint;
  const key = createSigningKey();
  const member: WorkspaceMember = {
    role: 'pq-browser', id: endpoint.id, label: 'Phone', endpoint, publicKey: key.publicKey,
    keyProtection: 'wrapped', appContext: 'standalone', account, rendezvousGrantDigest: b64(),
  };
  return { key, member };
}
const credentialOf = (passkey: SoftPasskey) => ({ credentialId: passkey.credentialId, publicKey: passkey.publicKey });
function begin(dir: string, member: WorkspaceMember, credential?: { credentialId: string; publicKey: string }) {
  const invite = createWorkspaceInvite(dir, { role: 'pq-browser' });
  const secret = { inviteId: invite.inviteId, secret: invite.secret };
  const nonce = b64();
  const started = beginWorkspaceJoin(dir, { ...secret, member, nonce, ...(credential ? { credential } : {}) });
  return { invite, started, nonce, bytes: Buffer.from(started.challenge, 'base64url'), receipt: { ...secret, requestId: started.requestId } };
}
function prove(dir: string, flow: ReturnType<typeof begin>, proof: { device?: string; account?: PasskeySignature; credentialId: string }) {
  return submitWorkspaceProof(dir, { ...flow.receipt, proof: proof as never });
}

test('authorizing browser devices waits for replicas, reissues the delegation, and records versions only for members', async (t) => {
  const base = scratch(t);
  const writer = join(base, 'writer'), peer = join(base, 'peer'), stale = join(base, 'stale'), kit = join(base, 'kit');
  await initializeWorkspace(writer, kit, phrase, 'strict', { label: 'Writer' });
  const server = await startWorkspaceEnrollmentListener(writer, { host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  const pin = loadPeerPqIdentity(writer)!.fingerprint256;
  const join_ = async (dir: string, label: string) => {
    const invite = createWorkspaceInvite(writer, { role: 'bridge' });
    const locator = nativeLocator({ host: '127.0.0.1', port: server.port, workspaceId: invite.workspaceId, fingerprint: pin }, invite.inviteId);
    return joinNativeWorkspace(dir, locator, invite.secret, { label, lan: { host: '127.0.0.1', port: 47641 },
      onPending: (code, id) => void approveWorkspaceJoin(writer, id, code) });
  };
  await join_(peer, 'Laptop');
  await join_(stale, 'Old desktop');
  const laptop = readWorkspace(writer)!.members.find((m) => m.label === 'Laptop')!;
  const old = readWorkspace(writer)!.members.find((m) => m.label === 'Old desktop')!;
  revokeWorkspaceMember(writer, old.id, readWorkspace(writer)!.head);
  await assert.rejects(refreshWorkspaceFromWriter(stale), /No enrolled workspace replica answered/);
  assert.equal(peerLedgerVersions(writer)[old.id], undefined);

  const missing = join(base, 'missing-kit');
  await assert.rejects(authorizeBrowserDevices(writer, missing, phrase, { origin }), (error: Error) =>
    error.message.includes('Laptop (' + laptop.id + ')') && error.message.includes('--acknowledge') && !error.message.includes(old.id));
  await assert.rejects(authorizeBrowserDevices(writer, kit, phrase, { origin, acknowledge: [old.id] }), /Not an enrolled bridge or client/);
  await assert.rejects(authorizeBrowserDevices(writer, missing, phrase, { origin, acknowledge: [laptop.id] }), (error: Error) =>
    !/have not confirmed/.test(error.message));
  await assert.rejects(authorizeBrowserDevices(writer, kit, 'not the passphrase', { origin, acknowledge: [laptop.id] }), /Could not unlock/);
  await assert.rejects(authorizeBrowserDevices(writer, kit, phrase, { origin: 'http://workspace.example' }), /HTTPS origin/);
  assert.equal(readWorkspace(writer)!.delegationVersion, 3);

  await refreshWorkspaceFromWriter(peer);
  assert.equal(peerLedgerVersions(writer)[laptop.id]?.version, 4);
  const before = readWorkspace(writer)!;
  const after = await authorizeBrowserDevices(writer, kit, phrase, { origin });
  assert.equal(after.generation, before.generation + 1);
  assert.equal(after.delegationVersion, 4);
  assert.deepEqual(after.browserDevices, { version: 1, origin, rpId });
  assert.deepEqual(after.accounts, []);
  assert.equal(canonical(after.members), canonical(before.members));
  assert.deepEqual(after.revoked, before.revoked);
  assert.ok(after.revoked.includes(old.id));
  assert.equal(after.writerId, before.writerId);

  const replica = importWorkspaceState(peer, exportWorkspaceState(writer), before.workspaceId);
  assert.equal(replica.generation, after.generation);
  assert.equal(replica.delegationVersion, 4);
  const again = await authorizeBrowserDevices(writer, kit, phrase, { origin });
  assert.equal(again.generation, after.generation);
  assert.equal(again.head, after.head);
  await assert.rejects(authorizeBrowserDevices(writer, kit, phrase, { origin: 'https://other.example' }), /already authorized for a different origin/);
  assert.equal(readWorkspace(writer)!.generation, after.generation);
});

test('a LAN-only bridge gains hosted access in place through its signed request and the writer’s recovery authority',
  { skip: !workspaceRendezvousCryptoAvailable() }, async t => {
    const base = scratch(t), writer = join(base, 'writer'), replica = join(base, 'replica'), kit = join(base, 'kit');
    await initializeWorkspace(writer, kit, phrase, 'strict');
    const before = await authorizeBrowserDevices(writer, kit, phrase, { origin });
    const listener = await startWorkspaceEnrollmentListener(writer, { host: '127.0.0.1', port: 0 });
    t.after(() => listener.close());
    const enroll = async (dir: string, lanOnly: boolean) => {
      const invite = createWorkspaceInvite(writer, { role: 'bridge' });
      const locator = nativeLocator({ host: '127.0.0.1', port: listener.port, workspaceId: before.workspaceId,
        fingerprint: loadPeerPqIdentity(writer)!.fingerprint256 }, invite.inviteId);
      return joinNativeWorkspace(dir, locator, invite.secret, { lanOnly, label: lanOnly ? 'Studio' : 'Laptop',
        onPending: (code, id) => void approveWorkspaceJoin(writer, id, code) });
    };
    const joined = await enroll(replica, true);
    const member = joined.members.find(m => m.label === 'Studio')!;
    assert.equal(member.rendezvousGrantDigest, undefined);
    const standard = await enroll(join(base, 'laptop'), false);
    assert.ok(standard.members.find(m => m.label === 'Laptop')?.rendezvousGrantDigest);
    const invite = createWorkspaceInvite(writer, { role: 'bridge' });
    assert.throws(() => beginWorkspaceJoin(writer, { inviteId: invite.inviteId, secret: invite.secret, nonce: b64(), member }), /--lan-only/);

    // A pre-capability installation can already have a private KEM key with no broker secret.
    const original = createRendezvousIdentity();
    writeFileSync(join(replica, 'security', 'workspace-rendezvous-key.json'), JSON.stringify({
      privateKey: original.privateKey, publicKey: original.publicKey }), { mode: 0o600 });
    const file = join(base, 'request.json');
    await writeBridgeGrantRequest(replica, file);
    chmodSync(file, 0o644); // The request is signed public material suitable for copying.
    const request = JSON.parse(readFileSync(file, 'utf8'));
    const local = loadWorkspaceRendezvousKey(replica)!;
    assert.equal(local.publicKey, original.publicKey);
    assert.ok(local.secret && !JSON.stringify(request).includes(local.secret));
    assert.equal(request.body.rendezvousGrantDigest, local.digest);
    const altered = join(base, 'altered.json');
    writeFileSync(altered, JSON.stringify({ ...request, body: { ...request.body, memberId: before.writerId } }));
    assert.throws(() => approveBridgeGrantRequest(writer, altered, kit, phrase), /Invalid bridge grant/);
    assert.equal(readWorkspace(writer)!.head, standard.head);
    const repaired = approveBridgeGrantRequest(writer, file, kit, phrase);
    assert.equal(repaired.generation, before.generation + 1);
    assert.equal(repaired.rendezvousNamespace, before.rendezvousNamespace);
    assert.deepEqual(repaired.members, standard.members.map(m => m.id === member.id
      ? { ...m, rendezvousEncryptionKey: original.publicKey, rendezvousGrantDigest: local.digest } : m));
    assert.equal(approveBridgeGrantRequest(writer, file, kit, phrase).head, repaired.head);
    await refreshWorkspaceFromWriter(replica);
    assert.equal(readWorkspace(replica)!.head, repaired.head);
  });

test('a v3 workspace refuses browser device invitations', async (t) => {
  const base = scratch(t);
  const writer = join(base, 'writer');
  await initializeWorkspace(writer, join(base, 'kit'), phrase, 'standard');
  assert.throws(() => createWorkspaceInvite(writer, { role: 'pq-browser' }), /browser-devices authorize/);
  const strict = join(base, 'strict');
  await initializeWorkspace(strict, join(base, 'kit2'), phrase, 'strict');
  assert.throws(() => createWorkspaceInvite(strict, { role: 'browser', origin }), /browser-devices authorize/);
});

test('a new account enrolls its first device with a device signature and a passkey assertion', async (t) => {
  const w = await browserWorkspace(t);
  const passkey = await createSoftPasskey({ origin, rpId });
  const account = b64();
  const phone = await device(w.workspaceId, account);
  assert.throws(() => createWorkspaceInvite(w.dir, { role: 'pq-browser', remoteFingerprint: Array(32).fill('CD').join(':') }), /Remote enrollment/);
  const flow = begin(w.dir, phone.member, credentialOf(passkey));
  assert.equal(flow.invite.origin, origin);
  const other = await createSoftPasskey({ origin, rpId });
  assert.throws(() => beginWorkspaceJoin(w.dir, { ...flow.receipt, member: phone.member, nonce: b64(), credential: credentialOf(passkey) }), /already bound/);
  assert.throws(() => beginWorkspaceJoin(w.dir, { ...flow.receipt, member: phone.member, nonce: flow.nonce, credential: credentialOf(other) }), /already bound/);
  assert.equal(beginWorkspaceJoin(w.dir, { ...flow.receipt, member: phone.member, nonce: flow.nonce, credential: credentialOf(passkey) }).requestId,
    flow.started.requestId);
  await assert.rejects(Promise.resolve().then(() => handleNativeJoinRequest(w.dir, '/begin', {
    ...flow.receipt, member: phone.member, nonce: b64() }, { fingerprint256: undefined } as never)), /Wrong initiating device/);
  const result = await prove(w.dir, flow, { device: signPq(phone.key.privateKey, flow.bytes), account: await passkey.sign(flow.bytes),
    credentialId: passkey.credentialId });
  assert.equal(result.comparison, flow.started.comparison);
  const listed = listWorkspaceInvites(w.dir).find((row) => row.inviteId === flow.invite.inviteId)!;
  assert.deepEqual(
    { deviceKey: listed.deviceKey, keyProtection: listed.keyProtection, appContext: listed.appContext, account: listed.account },
    { deviceKey: digest(Buffer.from(phone.member.publicKey, 'base64url')), keyProtection: 'wrapped', appContext: 'standalone',
      account: { id: account, status: 'new', devices: 0 } },
  );
  const head = readWorkspace(w.dir)!;
  approveWorkspaceJoin(w.dir, flow.invite.inviteId, flow.started.comparison);
  const receipt = workspaceJoinReceipt(w.dir, flow.receipt);
  assert.equal(receipt.status, 'approved');
  assert.equal(receipt.state!.records.length, head.revision + 2);
  assert.deepEqual(receipt.state!.records.slice(-2).map((r) => r.body.op.type), ['account-credential', 'add']);
  const state = verifyWorkspaceState(receipt.state, w.workspaceId);
  assert.ok(state.members.some((m) => m.id === phone.member.id && m.account === account));
  assert.deepEqual(state.accounts, [{ id: account, credentials: [credentialOf(passkey)], revokedCredentials: [] }]);
});

test('further devices on an account need its active passkey, and credentials rotate without touching device records', async (t) => {
  const w = await browserWorkspace(t);
  const passkey = await createSoftPasskey({ origin, rpId });
  const intruder = await createSoftPasskey({ origin, rpId });
  const account = b64();
  const phone = await device(w.workspaceId, account);
  const first = begin(w.dir, phone.member, credentialOf(passkey));
  await prove(w.dir, first, { device: signPq(phone.key.privateKey, first.bytes), account: await passkey.sign(first.bytes), credentialId: passkey.credentialId });
  approveWorkspaceJoin(w.dir, first.invite.inviteId, first.started.comparison);

  const unknown = await device(w.workspaceId, b64());
  assert.throws(() => begin(w.dir, unknown.member), /Unknown workspace account/);
  const laptop = await device(w.workspaceId, account);
  assert.throws(() => begin(w.dir, laptop.member, credentialOf(intruder)), /account already exists/);

  // Every proof needs both signatures; the attempt limit allows five tries per invitation.
  const flow = begin(w.dir, laptop.member);
  const device_ = signPq(laptop.key.privateKey, flow.bytes);
  const assertion = await passkey.sign(flow.bytes);
  await assert.rejects(prove(w.dir, flow, { device: device_, account: await intruder.sign(flow.bytes), credentialId: passkey.credentialId }), /Invalid enrollment proof/);
  await assert.rejects(prove(w.dir, flow, { device: signPq(phone.key.privateKey, flow.bytes), account: assertion, credentialId: passkey.credentialId }), /Invalid enrollment proof/);
  await assert.rejects(prove(w.dir, flow, { account: assertion, credentialId: passkey.credentialId }), /Invalid enrollment proof/);
  await assert.rejects(prove(w.dir, flow, { device: device_, credentialId: passkey.credentialId }), /Invalid enrollment proof/);
  assert.equal(listWorkspaceInvites(w.dir).find((row) => row.inviteId === flow.invite.inviteId)!.comparison, undefined);
  await prove(w.dir, flow, { device: device_, account: assertion, credentialId: passkey.credentialId });
  assert.deepEqual(listWorkspaceInvites(w.dir).find((row) => row.inviteId === flow.invite.inviteId)!.account, { id: account, status: 'existing', devices: 1 });
  approveWorkspaceJoin(w.dir, flow.invite.inviteId, flow.started.comparison);
  const two = readWorkspace(w.dir)!;
  assert.deepEqual(two.members.filter((m) => m.account === account).map((m) => m.id).sort(), [phone.member.id, laptop.member.id].sort());
  const records = () => readWorkspace(w.dir)!.members.filter((m) => m.role === 'pq-browser').map((m) => canonical(m)).sort();
  const devicesBefore = records();

  const replacement = await createSoftPasskey({ origin, rpId });
  addAccountCredential(w.dir, account, credentialOf(replacement), readWorkspace(w.dir)!.head);
  revokeAccountCredential(w.dir, account, passkey.credentialId, readWorkspace(w.dir)!.head);
  assert.deepEqual(records(), devicesBefore);
  assert.deepEqual(readWorkspace(w.dir)!.accounts, [{ id: account, credentials: [credentialOf(replacement)], revokedCredentials: [passkey.credentialId] }]);
  const tablet = await device(w.workspaceId, account);
  const stale = begin(w.dir, tablet.member);
  await assert.rejects(prove(w.dir, stale, { device: signPq(tablet.key.privateKey, stale.bytes), account: await passkey.sign(stale.bytes),
    credentialId: passkey.credentialId }), /Invalid enrollment proof/);
  await prove(w.dir, stale, { device: signPq(tablet.key.privateKey, stale.bytes), account: await replacement.sign(stale.bytes),
    credentialId: replacement.credentialId });

  // A passkey revoked between verification and approval no longer admits the device.
  const watch = await device(w.workspaceId, account);
  const late = begin(w.dir, watch.member);
  await prove(w.dir, late, { device: signPq(watch.key.privateKey, late.bytes), account: await replacement.sign(late.bytes), credentialId: replacement.credentialId });
  const spare = await createSoftPasskey({ origin, rpId });
  addAccountCredential(w.dir, account, credentialOf(spare), readWorkspace(w.dir)!.head);
  approveWorkspaceJoin(w.dir, stale.invite.inviteId, stale.started.comparison);
  revokeAccountCredential(w.dir, account, replacement.credentialId, readWorkspace(w.dir)!.head);
  const pinned = readWorkspace(w.dir)!.head;
  assert.throws(() => approveWorkspaceJoin(w.dir, late.invite.inviteId, late.started.comparison), /passkey that verified this device was revoked/);
  assert.equal(readWorkspace(w.dir)!.head, pinned);

  revokeWorkspaceMember(w.dir, phone.member.id, readWorkspace(w.dir)!.head);
  const final = readWorkspace(w.dir)!;
  assert.ok(!final.members.some((m) => m.id === phone.member.id));
  assert.ok(final.members.some((m) => m.id === laptop.member.id));
  assert.equal(canonical(final.members.find((m) => m.id === laptop.member.id)), canonical(two.members.find((m) => m.id === laptop.member.id)));
  assert.equal(final.accounts.length, 1);
  assert.deepEqual(final.accounts[0].credentials, [credentialOf(spare)]);
});

test('an approval that would break the ledger rules changes nothing', async (t) => {
  const w = await browserWorkspace(t);
  const passkey = await createSoftPasskey({ origin, rpId });
  const account = b64();
  const phone = await device(w.workspaceId, account);
  const flow = begin(w.dir, phone.member, credentialOf(passkey));
  await prove(w.dir, flow, { device: signPq(phone.key.privateKey, flow.bytes), account: await passkey.sign(flow.bytes), credentialId: passkey.credentialId });
  // Another approval claims the same passkey for a different account first.
  addAccountCredential(w.dir, b64(), credentialOf(passkey), readWorkspace(w.dir)!.head);
  const head = readWorkspace(w.dir)!.head;
  assert.throws(() => approveWorkspaceJoin(w.dir, flow.invite.inviteId, flow.started.comparison), /already used or revoked/);
  assert.equal(readWorkspace(w.dir)!.head, head);
  assert.ok(!readWorkspace(w.dir)!.members.some((m) => m.id === phone.member.id));
});

test('cancelling a verified browser request prevents later approval and retires its grant', async t => {
  const w = await browserWorkspace(t);
  const pk = await createSoftPasskey({ origin, rpId });
  const phone = await device(w.workspaceId, b64());
  const flow = begin(w.dir, phone.member, credentialOf(pk));
  await prove(w.dir, flow, { device: signPq(phone.key.privateKey, flow.bytes), account: await pk.sign(flow.bytes), credentialId: pk.credentialId });
  const before = readWorkspace(w.dir)!;
  assert.equal(browserInviteGrants(w.dir)[0].active, true);
  cancelWorkspaceInvite(w.dir, flow.invite.inviteId);
  assert.equal(listWorkspaceInvites(w.dir).length, 0);
  assert.equal(browserInviteGrants(w.dir)[0].active, false);
  assert.throws(() => approveWorkspaceJoin(w.dir, flow.invite.inviteId, flow.started.comparison, before.head), /review the current request/);
  const after = readWorkspace(w.dir)!;
  assert.deepEqual([after.head, after.accounts, after.members], [before.head, before.accounts, before.members]);
});

test('encrypted enrollment RPC only adds a device to the approving installation’s existing account', async (t) => {
  const { dir, workspaceId, root } = await browserWorkspace(t);
  const passkey = await createSoftPasskey({ origin, rpId });
  const accountId = b64();
  const enroll = async (account: string, passkey: SoftPasskey, fresh: boolean) => {
    const browser = await device(workspaceId, account);
    const flow = begin(dir, browser.member, fresh ? credentialOf(passkey) : undefined);
    await prove(dir, flow, { device: signPq(browser.key.privateKey, flow.bytes), account: await passkey.sign(flow.bytes),
      credentialId: passkey.credentialId });
    approveWorkspaceJoin(dir, flow.invite.inviteId, flow.started.comparison);
    return browser;
  };
  const approver = await enroll(accountId, passkey, true);
  const sameAccount = await enroll(accountId, passkey, false);
  const otherAccountId = b64();
  await enroll(otherAccountId, await createSoftPasskey({ origin, rpId }), true);
  const writer = readWorkspace(dir)!.members.find(m => m.id === readWorkspace(dir)!.writerId)!;
  const app = (writerId = writer.id) => createBrowserSessionApplication({
    localApi: { secureSessionRpc: async () => assert.fail('Enrollment went to the packet API') },
    loopback: { acceptSessionSocket: () => null },
    enrollment: { dataDir: dir, writerId },
  });
  const session = { memberId: approver.member.id, accountId, carrier: 'relay' as const, sessionId: b64() };
  const signal = new AbortController().signal;
  const rpc = (request: EnrollmentRequest, context = session, application = app()) =>
    application.rpc(context, 'enrollment', request, signal);

  assert.deepEqual(await app().rpc(session, 'envelope', ENROLLMENT_CAPABILITY_REQUEST, signal),
    { status: 200, body: { enrollment: 1 } });
  assert.equal((await app(sameAccount.member.id).rpc(session, 'envelope', ENROLLMENT_CAPABILITY_REQUEST, signal)).status, 403);
  assert.equal((await rpc({ op: 'create' })).status, 403);
  assert.throws(() => setBrowserEnrollmentGrant(dir, writer.id, true), /current browser installation/);
  setBrowserEnrollmentGrant(dir, approver.member.id, true);
  setBrowserEnrollmentGrant(dir, sameAccount.member.id, true);
  assert.equal((await rpc({ op: 'create' }, session, app(sameAccount.member.id))).status, 403);
  assert.equal((await rpc({ op: 'create' }, { ...session, accountId: otherAccountId })).status, 403);
  assert.equal((await app().rpc(session, 'enrollment', { op: 'create', accountId: otherAccountId }, signal)).status, 400);

  const created = await rpc({ op: 'create' });
  assert.equal(created.status, 200);
  const invite = created.body as EnrollmentCreated;
  assert.deepEqual(Object.keys(invite).sort(), ['expiresAt', 'inviteId', 'url']);
  const parseLink = (created: EnrollmentCreated) => parseWorkspacePairingLink(new URL(created.url).hash, origin);
  const pairing = parseLink(invite);
  const { inviteId, secret } = pairing;
  assert.equal(pairing.workspaceId, workspaceId);
  assert.equal(pairing.writerId, writer.id);
  assert.deepEqual(await rpc({ op: 'review', inviteId }), { status: 200, body: { status: 'waiting' } });
  const sibling = { ...session, memberId: sameAccount.member.id };
  for (let i = 0; i < 8; i++) assert.equal((await rpc({ op: 'create' }, sibling)).status, 200);
  assert.equal((await rpc({ op: 'create' }, sibling)).status, 429);
  assert.equal((await rpc({ op: 'review', inviteId }, sibling)).status, 403);
  assert.equal((await rpc({ op: 'cancel', inviteId }, sibling)).status, 403);

  const wrong = await device(workspaceId, otherAccountId);
  assert.throws(() => beginWorkspaceJoin(dir, { inviteId, secret, member: wrong.member, nonce: b64() }), /existing workspace account/);
  const joining = await device(workspaceId, accountId);
  assert.throws(() => beginWorkspaceJoin(dir, { inviteId, secret, member: joining.member, nonce: b64(),
    credential: credentialOf(passkey) }), /existing workspace account/);
  const started = beginWorkspaceJoin(dir, { inviteId, secret, member: joining.member, nonce: b64() });
  const receipt = { inviteId, secret, requestId: started.requestId };
  const phoneChallenge = Buffer.from(started.challenge, 'base64url');
  const phoneAssertion = await passkey.sign(phoneChallenge);
  const phoneDeviceProof = signPq(joining.key.privateKey, phoneChallenge);
  const targetBeforeProof = { inviteId, requestId: started.requestId, comparison: started.comparison, head: readWorkspace(dir)!.head };
  assert.equal((await rpc({ op: 'challenge', ...targetBeforeProof })).status, 403);
  await submitWorkspaceProof(dir, { ...receipt, proof: { credentialId: passkey.credentialId, device: phoneDeviceProof, account: phoneAssertion } });
  assert.throws(() => approveWorkspaceJoin(dir, inviteId, started.comparison), /review the current request/);
  assert.equal(workspaceJoinReceipt(dir, receipt).status, 'pending');

  const review = async () => {
    const response = await rpc({ op: 'review', inviteId });
    assert.equal(response.status, 200);
    const body = response.body as EnrollmentReview;
    assert.equal(body.status, 'ready');
    assert.equal(body.member.id, joining.member.id);
    return { inviteId, requestId: body.requestId, comparison: body.comparison, head: body.head };
  };
  let target = await review();
  const getChallenge = async () => {
    const response = await rpc({ op: 'challenge', ...target });
    assert.equal(response.status, 200);
    const body = response.body as EnrollmentChallenge;
    assert.ok(body.credentialIds.includes(passkey.credentialId));
    return body;
  };
  const approval = (challengeId: string, assertion: PasskeySignature) =>
    ({ op: 'approve' as const, ...target, challengeId, assertion, credentialId: passkey.credentialId });
  const sign = (c: EnrollmentChallenge, uv = true) => passkey.sign(Buffer.from(c.challenge, 'base64url'), { uv });
  assert.equal((await rpc({ op: 'challenge', ...target, comparison: 'ABCDEFABCD' === target.comparison ? '1234567890' : 'ABCDEFABCD' })).status, 403);

  const reuse = await getChallenge();
  assert.equal((await rpc(approval(reuse.challengeId, phoneAssertion))).status, 403);
  assert.equal((await rpc(approval(reuse.challengeId, await sign(reuse)))).status, 403);
  const noUv = await getChallenge();
  assert.equal((await rpc(approval(noUv.challengeId, await sign(noUv, false)))).status, 403);

  const expired = await getChallenge();
  const expiredApproval = approval(expired.challengeId, await sign(expired));
  t.mock.timers.enable({ apis: ['Date'], now: expired.expiresAt });
  assert.equal((await rpc(expiredApproval)).status, 403);
  t.mock.timers.reset();

  const stale = await getChallenge();
  const staleApproval = approval(stale.challengeId, await sign(stale));
  const backup = await createSoftPasskey({ origin, rpId });
  addAccountCredential(dir, accountId, credentialOf(backup), target.head);
  assert.equal((await rpc(staleApproval)).status, 403);
  target = await review();

  const final = await getChallenge();
  const finalApproval = approval(final.challengeId, await sign(final));
  assert.equal((await rpc(finalApproval, { ...session, sessionId: b64() })).status, 403);
  const approvals = await Promise.all([rpc(finalApproval), rpc(finalApproval)]);
  assert.deepEqual(approvals.map(a => a.status).sort(), [200, 403]);
  assert.deepEqual(approvals.find(a => a.status === 200)?.body, { memberId: joining.member.id });
  assert.equal((await rpc(finalApproval)).status, 403);
  assert.deepEqual(await rpc({ op: 'review', inviteId }), { status: 200, body: { status: 'approved', memberId: joining.member.id } });
  assert.equal((await rpc({ op: 'review', inviteId }, sibling)).status, 403);
  assert.equal((await rpc({ op: 'cancel', inviteId })).status, 403);
  const joined = workspaceJoinReceipt(dir, receipt);
  assert.equal(joined.status, 'approved');
  assert.equal(joined.state!.records.at(-1)?.body.op.type, 'add');
  assert.equal(verifyWorkspaceState(joined.state, workspaceId).revision, readWorkspace(dir)!.revision);

  // A phone can keep its installation key but lose the first receipt before it saves enrollment.
  const retry = async (member: WorkspaceMember) => {
    const link = parseLink((await rpc({ op: 'create' })).body as EnrollmentCreated);
    const started = beginWorkspaceJoin(dir, { ...link, nonce: b64(), member });
    const bytes = Buffer.from(started.challenge, 'base64url');
    const request = { inviteId: link.inviteId, secret: link.secret, requestId: started.requestId };
    await submitWorkspaceProof(dir, { ...request, proof: { credentialId: passkey.credentialId,
      device: signPq(joining.key.privateKey, bytes), account: await passkey.sign(bytes) } });
    return { request, target: { inviteId: link.inviteId, requestId: started.requestId, comparison: started.comparison, head: readWorkspace(dir)!.head } };
  };
  const beforeRetry = readWorkspace(dir)!.head;
  const lostReceipt = await retry(joining.member);
  target = lostReceipt.target;
  assert.equal(workspaceJoinReceipt(dir, lostReceipt.request).status, 'pending');
  const reapproval = await getChallenge();
  assert.equal((await rpc(approval(reapproval.challengeId, await sign(reapproval)))).status, 200);
  assert.equal(workspaceJoinReceipt(dir, lostReceipt.request).memberId, joining.member.id);
  assert.equal(readWorkspace(dir)!.head, beforeRetry);
  const changed = await retry({ ...joining.member, rendezvousGrantDigest: b64() });
  assert.equal((await rpc({ op: 'challenge', ...changed.target })).status, 409);
  assert.equal(workspaceJoinReceipt(dir, changed.request).status, 'pending');

  const cancellable = (await rpc({ op: 'create' })).body as EnrollmentCreated;
  assert.equal((await rpc({ op: 'cancel', inviteId: cancellable.inviteId })).status, 200);
  assert.throws(() => beginWorkspaceJoin(dir, { ...parseLink(cancellable), nonce: b64(), member: joining.member }), /Invitation unavailable/);
  const revoked = (await rpc({ op: 'create' })).body as EnrollmentCreated;
  setBrowserEnrollmentGrant(dir, approver.member.id, false);
  assert.equal((await rpc({ op: 'create' })).status, 403);
  assert.throws(() => beginWorkspaceJoin(dir, { ...parseLink(revoked), nonce: b64(), member: joining.member }), /authority unavailable/);
  setBrowserEnrollmentGrant(dir, approver.member.id, true);
  assert.equal((await rpc({ op: 'review', inviteId: revoked.inviteId })).status, 403);
  assert.throws(() => beginWorkspaceJoin(dir, { ...parseLink(revoked), nonce: b64(), member: joining.member }), /authority unavailable/);

  installWriter(dir, root, writer, 'strict', exportWorkspaceState(dir), undefined, {
    reissue: true, browserDevices: { version: 1, origin, rpId },
  });
  assert.equal((await rpc({ op: 'create' })).status, 403);
  setBrowserEnrollmentGrant(dir, approver.member.id, true);
  revokeWorkspaceMember(dir, approver.member.id, readWorkspace(dir)!.head);
  assert.equal((await rpc({ op: 'create' })).status, 403);
});
