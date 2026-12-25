import { randomUUID, X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createPeerPqIdentity, isPeerPqCertificate, loadPeerPqIdentity } from '../peer-pq-identity.js';
import { get, put, readWorkspace, transaction } from './authority.js';
import { createPrivateFile } from './device.js';
import { assertRemoteWorkspaceInvite, cancelWorkspaceInvite, createWorkspaceInvite } from './enrollment.js';
import { handleNativeJoinRequest, joinNativeWorkspaceWithTransport, type NativeJoinOptions } from './listener.js';
import { nativeMaxRequestBytes } from './native-client-tls.js';
import { MAX_ROSTER_BYTES } from './peer-sync.js';
import { createRendezvousIdentity, openRendezvousDescription, sealRendezvousDescription, workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import {
  decodeSignalBytes, exactRecord, MAX_RENDEZVOUS_REQUEST_BYTES, newSignalId, parseSignal, rendezvousCapabilityDigest,
  rendezvousNamespace, SIGNAL_TTL_MS, signalId, type SignalFrame,
} from './rendezvous-wire.js';
import { openRemoteEnrollmentTls, remoteEnrollmentPeer } from './remote-enrollment-peer.js';
import { REMOTE_INVITE_PATH, REMOTE_INVITE_TTL_MS, remoteBrokerOrigin, type RemoteInviteSignal } from './remote-enrollment-signal.js';

const maxFileBytes = 16 * 1024;
const credentialKey = 'remote-enrollment-key';
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;

type Role = 'bridge' | 'client';
type SignalIdentity = ReturnType<typeof createRendezvousIdentity>;
type RemoteRequest = { version: 1; certificate: string; kem: string };
interface RemoteInvite {
  version: 1;
  workspaceId: string;
  inviteId: string;
  role: Role;
  secret: string;
  certificate: string;
  applicantPin: string;
  kem: string;
  broker: string;
  slot: string;
  writer: string;
  applicant: string;
  signalKey: string;
  expiresAt: number;
}
interface RemoteOptions { publicIce?: boolean; signal?: AbortSignal }

function requireRemoteCrypto() {
  if (!workspaceRendezvousCryptoAvailable()) throw new Error('Remote enrollment requires native ML-KEM support in Node 24 or newer');
}

function readRemoteFile(path: string, privateMode: boolean): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxFileBytes ||
        (privateMode && process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
      throw new Error('Expected a bounded enrollment file. The invitation file must be owner-only.');
    const bytes = Buffer.alloc(maxFileBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxFileBytes) throw new Error('Remote enrollment file exceeds its size limit');
    return JSON.parse(bytes.subarray(0, size).toString('utf8'));
  } finally { closeSync(fd); }
}

function certificate(value: string): X509Certificate {
  const cert = new X509Certificate(value);
  if (!isPeerPqCertificate(cert)) throw new Error('Expected a native ML-DSA-87 certificate');
  return cert;
}

function signingKey(cert: X509Certificate): string {
  return cert.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
}

function requestFile(path: string) {
  const value = readRemoteFile(path, false);
  if (!exactRecord(value, ['version', 'certificate', 'kem']) || value.version !== 1 ||
      typeof value.certificate !== 'string' || !decodeSignalBytes(value.kem, 1590))
    throw new Error('Invalid native remote enrollment request');
  return { cert: certificate(value.certificate), kem: value.kem as string };
}

function inviteFile(path: string): RemoteInvite {
  const value = readRemoteFile(path, true);
  if (!exactRecord(value, ['version', 'workspaceId', 'inviteId', 'role', 'secret', 'certificate', 'applicantPin', 'kem',
    'broker', 'slot', 'writer', 'applicant', 'signalKey', 'expiresAt']) ||
      value.version !== 1 || !signalId(value.workspaceId) || typeof value.inviteId !== 'string' || !UUID.test(value.inviteId) ||
      (value.role !== 'bridge' && value.role !== 'client') || !signalId(value.secret) || typeof value.certificate !== 'string' ||
      typeof value.applicantPin !== 'string' || !decodeSignalBytes(value.kem, 1590) || typeof value.broker !== 'string' ||
      !signalId(value.slot) || !signalId(value.writer) || !signalId(value.applicant) || !signalId(value.signalKey) ||
      typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)) throw new Error('Invalid native remote enrollment invitation');
  return value as unknown as RemoteInvite;
}

function pendingSignalKeys(dir: string, create: boolean): SignalIdentity | null {
  return transaction(dir, db => {
    const stored = get<SignalIdentity>(db, credentialKey);
    if (stored || !create) return stored;
    const material = createRendezvousIdentity();
    put(db, credentialKey, material);
    return material;
  });
}

export async function createRemoteEnrollmentRequest(dir: string, file: string): Promise<void> {
  requireRemoteCrypto();
  if (readWorkspace(dir)) throw new Error('Prepare remote enrollment from a new device profile');
  const local = await createPeerPqIdentity(dir);
  const signal = pendingSignalKeys(dir, true)!;
  const request: RemoteRequest = { version: 1, certificate: local.cert, kem: signal.publicKey };
  if (!createPrivateFile(file, JSON.stringify(request))) throw new Error('Remote request file already exists');
}

function signalUntil(expiresAt: number, signal?: AbortSignal): AbortSignal {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) throw new Error('Remote signal slot expired');
  const deadline = AbortSignal.timeout(remaining);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** The broker measures expiry by its own clock and grants no more than its limit. Asking for less leaves room for a clock that is ahead. */
const CLOCK_ROOM_MS = 10_000;
/** An offer lives only 30 seconds: what a clock that is ahead gains here, a clock that is behind loses. */
const OFFER_CLOCK_ROOM_MS = 5_000;

/** The broker answers 400 to a time it does not accept. A slot that was cancelled or has expired gets another answer. */
function clockProblem(response: Response): string | undefined {
  if (response.status !== 400) return undefined;
  const brokerTime = Date.parse(response.headers.get('date') ?? '');
  const ahead = Date.now() - brokerTime;
  if (!(Math.abs(ahead) >= OFFER_CLOCK_ROOM_MS)) return undefined;
  const seconds = Math.round(Math.abs(ahead) / 1000), minutes = Math.round(seconds / 60);
  return `This computer's clock is about ${seconds < 90 ? `${seconds} seconds` : `${minutes} minutes`} ${ahead > 0 ? 'ahead' : 'behind'}. Set it and try again.`;
}

async function broker(origin: string, message: RemoteInviteSignal, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(new URL(REMOTE_INVITE_PATH, origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message),
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]), cache: 'no-store', credentials: 'omit', redirect: 'error',
  }).catch(() => {
    signal.throwIfAborted();
    throw new Error('Remote enrollment signal broker is unreachable');
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(clockProblem(response) ?? 'Remote enrollment signal slot is unavailable');
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RENDEZVOUS_REQUEST_BYTES) {
        await reader.cancel();
        throw new Error('Invalid remote signal response');
      }
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString());
  } finally { reader.releaseLock(); }
}

async function publish(origin: string, request: RemoteInviteSignal, signal: AbortSignal): Promise<void> {
  const response = await broker(origin, request, signal);
  if (!exactRecord(response, ['accepted']) || response.accepted !== true) throw new Error('Remote signal was refused');
}

async function poll(
  invite: RemoteInvite, type: 'read-offer' | 'read-answer', key: string, signal: AbortSignal, check?: () => void,
): Promise<SignalFrame> {
  const kind = type === 'read-offer' ? 'offer' : 'answer';
  const from = kind === 'offer' ? invite.applicant : invite.writer;
  const to = kind === 'offer' ? invite.writer : invite.applicant;
  for (;;) {
    check?.();
    const response = await broker(invite.broker, { type, key, slot: invite.slot }, signal);
    if (!exactRecord(response, ['frame'])) throw new Error('Invalid remote signal response');
    if (response.frame !== null) {
      const frame = parseSignal(response.frame);
      if (frame?.type !== kind || frame.from !== from || frame.to !== to || frame.id !== invite.slot ||
          frame.expiresAt > invite.expiresAt) throw new Error('Remote enrollment received an invalid or expired signal. Check that the clocks of both computers are right.');
      return frame;
    }
    await delay(1000, undefined, { signal });
  }
}

const directTimeout = (publicIce?: boolean) => new Error(publicIce
  ? 'No direct path. Use a private VPN or try again from another network.'
  : 'No direct path. Public ICE is disabled. Use a private VPN or opt in on both devices.');

async function awaitChannel(peer: ReturnType<typeof remoteEnrollmentPeer>, signal: AbortSignal, publicIce?: boolean) {
  const deadline = new AbortController();
  try {
    return await Promise.race([
      peer.channel,
      delay(24_000, undefined, { signal: AbortSignal.any([signal, deadline.signal]) }).then(() => { throw directTimeout(publicIce); }),
    ]);
  } finally { deadline.abort(); }
}

async function serveEnrollment(
  dir: string, invite: RemoteInvite, connection: Awaited<ReturnType<typeof openRemoteEnrollmentTls>>,
) {
  const { wire, cert } = connection;
  let expected: '/begin' | '/proof' | '/receipt' | 'done' = '/begin';
  for (let requests = 0; requests < 800; requests++) {
    const request = await wire.receive(nativeMaxRequestBytes);
    if (expected === 'done' && exactRecord(request, ['type']) && request.type === 'done') return;
    if (!exactRecord(request, ['route', 'body']) || request.route !== expected || expected === 'done' ||
        !request.body || typeof request.body !== 'object' || (request.body as { inviteId?: string }).inviteId !== invite.inviteId)
      throw new Error('Unexpected remote enrollment request');
    const result = await handleNativeJoinRequest(dir, expected, request.body, cert, true);
    await wire.send(result, MAX_ROSTER_BYTES);
    if (expected === '/begin') expected = '/proof';
    else if (expected === '/proof') expected = '/receipt';
    else if ((result as { status?: string }).status === 'approved') expected = 'done';
  }
  throw new Error('Remote enrollment request limit exceeded');
}

export async function serveRemoteWorkspaceInvite(
  dir: string,
  options: RemoteOptions & { request: string; out: string; origin: string; role?: Role; resume?: string; onReady(inviteId: string, expiresAt: number): void },
): Promise<void> {
  requireRemoteCrypto();
  const origin = remoteBrokerOrigin(options.origin);
  const applicant = requestFile(options.request);
  const local = loadPeerPqIdentity(dir);
  if (!local) throw new Error('Enrollment writer has no native TLS identity');
  const applicantPin = applicant.cert.fingerprint256;
  const previous = options.resume ? inviteFile(options.resume) : undefined;
  const snapshot = readWorkspace(dir);
  if (!snapshot || !snapshot.members.some(member => member.id === snapshot.writerId && member.certFingerprint === local.fingerprint256))
    throw new Error('Remote invitation requires the enrollment writer');
  if (previous && (previous.workspaceId !== snapshot.workspaceId || previous.applicantPin !== applicantPin ||
      (options.role && options.role !== previous.role))) throw new Error('The prior invitation belongs to another device, role or workspace');
  const writerSignal = createRendezvousIdentity();
  const adminKey = newSignalId();
  const membership = previous ?? createWorkspaceInvite(dir, { role: options.role ?? 'bridge', remoteFingerprint: applicantPin });
  const invite: RemoteInvite = {
    version: 1, role: previous?.role ?? options.role ?? 'bridge', broker: origin,
    workspaceId: membership.workspaceId, inviteId: membership.inviteId,
    certificate: local.cert, applicantPin, kem: writerSignal.publicKey, secret: membership.secret,
    expiresAt: Math.min(previous ? Infinity : membership.expiresAt, Date.now() + REMOTE_INVITE_TTL_MS - CLOCK_ROOM_MS), signalKey: newSignalId(),
    slot: rendezvousNamespace(adminKey), writer: newSignalId(), applicant: newSignalId(),
  };
  const revoked = new AbortController();
  const signal = AbortSignal.any([signalUntil(invite.expiresAt, options.signal), revoked.signal]);
  const slot = { key: adminKey, slot: invite.slot };
  let opened = false;
  let peer: ReturnType<typeof remoteEnrollmentPeer> | undefined;
  let connection: Awaited<ReturnType<typeof openRemoteEnrollmentTls>> | undefined;
  const check = () => assertRemoteWorkspaceInvite(dir, invite.inviteId, applicantPin, Boolean(previous));
  const monitor = setInterval(() => {
    try { check(); }
    catch (error) { revoked.abort(error); }
  }, 1000);
  const closeSlot = async () => {
    if (!opened) return;
    try {
      await publish(origin, { type: 'cancel', ...slot }, AbortSignal.timeout(2500));
      opened = false;
    } catch { /* A spent slot cannot accept another offer and expires at the broker. */ }
  };
  try {
    check();
    await publish(origin, { type: 'open', key: adminKey, writer: invite.writer, applicant: invite.applicant,
      digest: rendezvousCapabilityDigest(invite.signalKey), expiresAt: invite.expiresAt }, signal);
    opened = true;
    check();
    if (!createPrivateFile(options.out, JSON.stringify(invite))) throw new Error('Remote invitation file already exists');
    options.onReady(invite.inviteId, invite.expiresAt);
    const offer = await poll(invite, 'read-offer', adminKey, signal, check);
    const description = openRendezvousDescription(invite.workspaceId, offer, writerSignal.privateKey, signingKey(applicant.cert));
    if (!description) throw new Error('Remote applicant signal authentication failed');
    check();
    peer = remoteEnrollmentPeer(invite.slot, true, options.publicIce === true, signal);
    const answer = peer.gather('answer');
    void answer.catch(() => {});
    peer.pc.setRemoteDescription(description.sdp, 'offer');
    const sdp = await answer;
    check();
    const frame = sealRendezvousDescription(invite.workspaceId, {
      type: 'answer', from: invite.writer, to: invite.applicant, id: invite.slot, expiresAt: offer.expiresAt,
    }, { pairId: description.pairId, sdp }, local.key, applicant.kem);
    await publish(origin, { type: 'answer', ...slot, frame }, signal);
    connection = await openRemoteEnrollmentTls(await awaitChannel(peer, signal, options.publicIce), local, invite.applicantPin, true, signal);
    await closeSlot();
    check();
    await serveEnrollment(dir, invite, connection);
  } finally {
    clearInterval(monitor);
    connection?.close();
    peer?.close();
    try { cancelWorkspaceInvite(dir, invite.inviteId); } catch { /* Approved or already cancelled. */ }
    await closeSlot();
  }
}

export async function joinRemoteWorkspace(dir: string, file: string, options: NativeJoinOptions & RemoteOptions = {}) {
  requireRemoteCrypto();
  const invite = inviteFile(file);
  remoteBrokerOrigin(invite.broker);
  if (invite.expiresAt > Date.now() + REMOTE_INVITE_TTL_MS + 30_000) throw new Error(
    "This computer's clock is behind the clock of the computer that issued the invitation. Set it and try again.");
  const local = loadPeerPqIdentity(dir);
  const keys = pendingSignalKeys(dir, false);
  const writer = certificate(invite.certificate);
  if (!local || !keys || local.fingerprint256 !== invite.applicantPin)
    throw new Error('Use the local profile that generated the remote enrollment request');
  if (options.role && options.role !== invite.role) throw new Error('The remote invitation has a different device role');
  const existing = readWorkspace(dir);
  if (existing && existing.workspaceId !== invite.workspaceId) throw new Error('This device already belongs to a different workspace');
  const signal = signalUntil(invite.expiresAt, options.signal);
  const peer = remoteEnrollmentPeer(invite.slot, false, options.publicIce === true, signal);
  let connection: Awaited<ReturnType<typeof openRemoteEnrollmentTls>> | undefined;
  try {
    const sdp = await peer.gather('offer');
    const pairId = randomUUID();
    const expiresAt = Math.min(invite.expiresAt, Date.now() + SIGNAL_TTL_MS - OFFER_CLOCK_ROOM_MS);
    const offer = sealRendezvousDescription(invite.workspaceId, {
      type: 'offer', from: invite.applicant, to: invite.writer, id: invite.slot, expiresAt,
    }, { pairId, sdp }, local.key, invite.kem);
    const slot = { key: invite.signalKey, slot: invite.slot };
    const negotiation = signalUntil(expiresAt, signal);
    await publish(invite.broker, { type: 'offer', ...slot, frame: offer }, negotiation);
    let answer: SignalFrame;
    try { answer = await poll(invite, 'read-answer', invite.signalKey, negotiation); }
    catch (error) {
      if (negotiation.aborted && !signal.aborted) throw directTimeout(options.publicIce);
      throw error;
    }
    const description = openRendezvousDescription(invite.workspaceId, answer, keys.privateKey, signingKey(writer));
    if (!description || description.pairId !== pairId || answer.expiresAt !== offer.expiresAt)
      throw new Error('Remote writer signal authentication failed');
    peer.pc.setRemoteDescription(description.sdp, 'answer');
    connection = await openRemoteEnrollmentTls(await awaitChannel(peer, signal, options.publicIce), local, writer.fingerprint256, false, signal);
    const { wire, closed } = connection;
    const snapshot = await joinNativeWorkspaceWithTransport(dir, invite, invite.secret, async (route, body) => {
      await wire.send({ route, body }, nativeMaxRequestBytes);
      return wire.receive(MAX_ROSTER_BYTES);
    }, { ...options, role: invite.role, signal });
    // The receipt is durable. Give the acknowledgment time to reach the
    // writer, who closes the channel when it arrives.
    const finishing = new AbortController();
    try {
      await Promise.race([
        wire.send({ type: 'done' }, nativeMaxRequestBytes).then(() => closed),
        delay(2_000, undefined, { signal: AbortSignal.any([signal, finishing.signal]) }),
      ]);
    } catch { /* The approved receipt is already imported. */ }
    finally { finishing.abort(); }
    return snapshot;
  } finally {
    connection?.close();
    peer.close();
  }
}
