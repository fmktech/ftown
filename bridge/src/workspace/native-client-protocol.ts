import { X509Certificate } from 'node:crypto';
import type { Socket } from 'node:net';
import { createServer } from 'node:tls';
import { z } from 'zod';
import { privateHost, type PeerLanAddress } from '../peer-lan-address.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { exportWorkspaceState, importWorkspaceState, readWorkspace, type WorkspaceBundle, type WorkspaceMember, type WorkspaceSnapshot } from './authority.js';
import {
  connectNativeTls, NativeWire, nativeClientAlpn, nativeMaxRequestBytes, nativeMaxResultBytes, nativeMaxRosterBytes,
  nativePeerCertificate, nativeTlsProfile,
} from './native-client-tls.js';

const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const pageOffset = z.int().min(0).max(1_000_000);
export const nativeOperation = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('sessions'), offset: pageOffset.optional() }),
  z.strictObject({ operation: z.literal('screen'), sessionId, offset: pageOffset.optional() }),
  z.strictObject({ operation: z.literal('message'), sessionId, text: z.string().trim().min(1).max(2000) }),
]);
export type NativeOperation = z.infer<typeof nativeOperation>;
export const DEFAULT_NATIVE_CLIENT_PORT = 47644;
export const NATIVE_SESSION_PAGE = 200;
export const NATIVE_SCREEN_PAGE = 100;

export const nativeResult = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('sessions'), sessions: z.array(z.object({
    id: sessionId, name: z.string().max(200), status: z.enum(['pending', 'running', 'completed', 'error']),
  })).max(NATIVE_SESSION_PAGE), totalSessions: z.int().nonnegative(), offset: pageOffset }),
  z.strictObject({ operation: z.literal('screen'), lines: z.array(z.string().max(400)).max(NATIVE_SCREEN_PAGE),
    totalLines: z.int().nonnegative(), offset: z.int().nonnegative() }),
  z.strictObject({ operation: z.literal('message'), queued: z.literal(true), messageId: z.string().min(1).max(200) }),
]);
export type NativeResult = z.infer<typeof nativeResult>;

const greeting = z.strictObject({ version: z.literal(1), operation: z.literal('roster') });
const roster = z.strictObject({ version: z.literal(1), state: z.unknown() });
const refusalCode = z.enum(['bridge_unavailable', 'session_unavailable', 'mail_unavailable']);
const reply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), result: nativeResult }),
  z.strictObject({ status: z.literal('refused'), code: refusalCode }),
]);
const refusalMessages = {
  bridge_unavailable: 'The bridge could not serve this request.',
  session_unavailable: 'The requested session is unavailable.',
  mail_unavailable: 'Session mail is unavailable on this bridge.',
} as const;

/** An explicit refusal means the bridge can prove it did not enqueue a message. */
export class NativeRequestRefusal extends Error {
  constructor(readonly code: z.infer<typeof refusalCode>) { super(refusalMessages[code]); }
}

function matchesCertificate(member: WorkspaceMember | undefined, cert: X509Certificate): member is WorkspaceMember {
  return !!member && member.certFingerprint === cert.fingerprint256
    && member.publicKey === cert.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
}

function currentWorkspace(dataDir: string, requireFresh = true): WorkspaceSnapshot {
  const state = readWorkspace(dataDir);
  if (!state || requireFresh && state.leaseUntil <= Date.now()) throw new Error('Workspace authorization expired or unavailable');
  return state;
}

/** The dedicated listener admits only signed native members and these typed dashboard operations. */
export async function startNativeClientListener(options: {
  dataDir: string;
  bridgeEndpointId: string;
  host: string;
  port: number;
  dispatch: (member: WorkspaceMember, operation: NativeOperation) => Promise<NativeResult>;
}): Promise<{ port: number; close(): Promise<void> }> {
  if (!privateHost(options.host) || !Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error('The native listener requires a private bind address');
  }
  const local = loadPeerPqIdentity(options.dataDir);
  if (!local) throw new Error('Workspace bridge certificate unavailable');
  const ownCertificate = new X509Certificate(local.cert);
  const workspaceId = currentWorkspace(options.dataDir, false).workspaceId;

  function verifyBridge(requireFresh = true): WorkspaceSnapshot {
    const state = currentWorkspace(options.dataDir, requireFresh);
    const bridge = state.members.find(member => member.id === options.bridgeEndpointId && member.role === 'bridge');
    if (state.workspaceId !== workspaceId || !matchesCertificate(bridge, ownCertificate)) throw new Error('Bridge authorization unavailable');
    return state;
  }

  verifyBridge(false);
  const server = createServer({ ...nativeTlsProfile, cert: local.cert, key: local.key,
    ALPNProtocols: [nativeClientAlpn], requestCert: true, rejectUnauthorized: false, handshakeTimeout: 5000 }, socket => {
    async function serve() {
      const cert = nativePeerCertificate(socket);
      function authorizedClient(): WorkspaceMember {
        const state = verifyBridge();
        const member = state.members.find(candidate => candidate.role === 'client' && candidate.certFingerprint === cert.fingerprint256);
        if (!matchesCertificate(member, cert)) throw new Error('Native client is unavailable or revoked');
        return member;
      }
      authorizedClient();
      const wire = new NativeWire(socket);
      greeting.parse(await wire.receive(nativeMaxRequestBytes));
      authorizedClient();
      const state = exportWorkspaceState(options.dataDir);
      await wire.send({ version: 1, state }, nativeMaxRosterBytes);
      const operation = nativeOperation.parse(await wire.receive(nativeMaxRequestBytes));
      const member = authorizedClient();
      let result;
      try { result = nativeResult.parse(await options.dispatch(member, operation)); }
      catch (error) {
        // A failed write with no definitive refusal may already have reached the durable queue.
        if (operation.operation === 'message' && !(error instanceof NativeRequestRefusal)) throw error;
        authorizedClient();
        await wire.send({ status: 'refused', code: error instanceof NativeRequestRefusal ? error.code : 'bridge_unavailable' }, nativeMaxResultBytes);
        return;
      }
      if (result.operation !== operation.operation || authorizedClient().id !== member.id) throw new Error('Invalid native result');
      await wire.send({ status: 'ok', result }, nativeMaxResultBytes);
    }
    socket.on('error', () => socket.destroy());
    if (!privateHost(socket.remoteAddress ?? '') || !privateHost(socket.localAddress ?? '')) { socket.destroy(); return; }
    void serve().then(() => socket.end(), () => socket.destroy());
  });
  const sockets = new Set<Socket>();
  server.maxConnections = 16;
  server.prependListener('connection', socket => {
    if (!privateHost(socket.remoteAddress ?? '') || !privateHost(socket.localAddress ?? '')) { socket.destroy(); return; }
    sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), 15_000);
    socket.once('close', () => { clearTimeout(deadline); sockets.delete(socket); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Native TLS listener unavailable');
  return {
    port: address.port,
    close() {
      return new Promise(resolve => { server.close(() => resolve()); for (const socket of sockets) socket.destroy(); });
    },
  };
}

/** Always verifies the remote TLS pin and latest signed roster before sending an operation. */
export async function requestNativeBridge(options: {
  dataDir: string; address: PeerLanAddress; bridgeId?: string; operation: NativeOperation;
}): Promise<NativeResult & { leaseExpiresAt: number; bridgeLabel: string }> {
  const known = readWorkspace(options.dataDir);
  const local = loadPeerPqIdentity(options.dataDir);
  if (!known || !local) throw new Error('Run ftown client enroll first');
  const certificate = new X509Certificate(local.cert);
  const self = known.members.find(member => member.role === 'client' && member.certFingerprint === local.fingerprint256);
  if (!matchesCertificate(self, certificate)) throw new Error('Native client is unavailable or revoked');
  const bridge = known.members.find(member => member.role === 'bridge' && (options.bridgeId
    ? member.bridgeId === options.bridgeId : member.id === known.writerId));
  if (!bridge?.certFingerprint) throw new Error('Bridge is missing from the signed workspace roster');

  const { socket, peerCertificate: remoteCert } = await connectNativeTls(options.address, local, bridge.certFingerprint);
  let sent = false;
  try {
    if (!matchesCertificate(bridge, remoteCert)) throw new Error('Bridge certificate is outside the signed roster');
    const wire = new NativeWire(socket);
    await wire.send({ version: 1, operation: 'roster' }, nativeMaxRequestBytes);
    const message = roster.parse(await wire.receive(nativeMaxRosterBytes));
    const current = importWorkspaceState(options.dataDir, message.state, known.workspaceId);
    // The import validates the format and signatures before these signed lease fields are used.
    const lease = (message.state as WorkspaceBundle).lease.body;
    const target = current.members.find(member => member.id === bridge.id && member.role === 'bridge');
    const client = current.members.find(member => member.id === self.id && member.role === 'client');
    if (current.generation !== lease.generation || current.revision !== lease.revision || current.head !== lease.head
      || lease.expiresAt <= Date.now() || !matchesCertificate(target, remoteCert) || !matchesCertificate(client, certificate)) {
      throw new Error('Bridge or client authorization is expired, revoked or stale');
    }
    const operation = nativeOperation.parse(options.operation);
    sent = true;
    await wire.send(operation, nativeMaxRequestBytes);
    const response = reply.parse(await wire.receive(nativeMaxResultBytes));
    if (response.status === 'refused') throw new NativeRequestRefusal(response.code);
    if (response.result.operation !== operation.operation) throw new Error('Bridge returned an unexpected dashboard response');
    const latest = currentWorkspace(options.dataDir);
    if (latest.workspaceId !== current.workspaceId || latest.generation !== current.generation || latest.head !== current.head
      || lease.expiresAt <= Date.now()) throw new Error('Workspace authorization changed during the request');
    return { ...response.result, leaseExpiresAt: lease.expiresAt, bridgeLabel: target.label };
  } catch (error) {
    if (sent && options.operation.operation === 'message' && !(error instanceof NativeRequestRefusal)) {
      throw new Error('Message acceptance could not be confirmed. Check the session before sending again.');
    }
    throw error;
  } finally { socket.destroy(); }
}
