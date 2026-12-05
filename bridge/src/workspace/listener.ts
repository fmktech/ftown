import { constants, randomBytes, type X509Certificate } from 'node:crypto';
import { createServer, request } from 'node:https';
import { createServer as createTcpServer, type Socket } from 'node:net';
import type { TLSSocket, SecureContextOptions } from 'node:tls';
import type { IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { isPeerPqCertificate, loadPeerPqIdentity } from '../peer-pq-identity.js';
import { lanAddress, privateHost } from '../peer-lan-address.js';
import { peerLanCachePath, readPeerLanHints } from '../peer-lan-hints.js';
import { MAX_ROSTER_BYTES, sameVersion, workspaceVersion } from './peer-sync.js';
import { bindLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { localWorkspaceMember, defaultWorkspaceLan } from './device.js';
import {
  challenge,
  exportWorkspaceState,
  get,
  importWorkspaceState,
  LEDGER_VERSION,
  put,
  readWorkspace,
  recordPeerLedgerVersion,
  signPq,
  transaction,
  type WorkspaceBundle,
  type WorkspaceMember,
} from './authority.js';
import { BridgeGrantRequired, beginWorkspaceJoin, submitWorkspaceProof, workspaceJoinReceipt } from './enrollment.js';

const profile: SecureContextOptions = {
  minVersion: 'TLSv1.3',
  maxVersion: 'TLSv1.3',
  ciphers: 'TLS_AES_256_GCM_SHA384',
  ecdhCurve: 'SecP384r1MLKEM1024',
  sigalgs: 'mldsa87',
  secureOptions: constants.SSL_OP_NO_TICKET,
};
const MAX_BUNDLE = MAX_ROSTER_BYTES;
const strip = (host: string) => host.replace(/^\[|\]$/g, '');
const printableHost = (host: string) => (host.includes(':') ? '[' + host + ']' : host);
const pin = (fp: string) => fp.replaceAll(':', '').toLowerCase();
export const DEFAULT_ENROLLMENT_PORT = 47642;
interface WriterAddress {
  host: string;
  port: number;
  fingerprint: string;
  workspaceId: string;
}
type JoinRoute = '/begin' | '/proof' | '/receipt';
export type NativeJoinRequest = (route: JoinRoute, body: unknown) => Promise<unknown>;

export function handleNativeJoinRequest(
  dir: string,
  route: JoinRoute,
  input: unknown,
  cert: X509Certificate,
  remote = false,
) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid workspace message');
  const fingerprint = cert.fingerprint256;
  switch (route) {
    case '/begin': {
      const data = input as Parameters<typeof beginWorkspaceJoin>[1];
      if (
        data.member?.certFingerprint !== fingerprint ||
        data.member.role === 'browser' ||
        data.member.role === 'pq-browser' ||
        data.member.publicKey !== cert.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
      )
        throw new Error('Wrong initiating device');
      return beginWorkspaceJoin(dir, data, remote);
    }
    case '/proof':
      return submitWorkspaceProof(
        dir,
        input as Parameters<typeof submitWorkspaceProof>[1],
        fingerprint,
        remote,
      );
    case '/receipt':
      return workspaceJoinReceipt(
        dir,
        input as Parameters<typeof workspaceJoinReceipt>[1],
        fingerprint,
        remote,
      );
  }
}
export function nativeLocator(address: WriterAddress, inviteId: string, format: 'https' | 'cli' = 'https'): string {
  if (!privateHost(address.host) || !Number.isInteger(address.port) || address.port < 1 || address.port > 65535)
    throw new Error('Use a private LAN IP address and port');
  return (
    (format === 'cli' ? 'ftown:' : 'https://') +
    printableHost(address.host) +
    ':' +
    address.port +
    '/join/' +
    address.workspaceId +
    '/' +
    pin(address.fingerprint) +
    '/' +
    inviteId
  );
}
export function parseNativeLocator(value: string): WriterAddress & { inviteId: string } {
  // Terminal invitations are opaque CLI locators. Existing invitations use the original HTTPS spelling.
  const url = new URL(value.startsWith('ftown:') ? 'https://' + value.slice('ftown:'.length) : value);
  const parts = /^\/join\/([\w-]{43})\/([a-f0-9]{64})\/([a-f\d-]{36})$/.exec(url.pathname);
  if (
    url.protocol !== 'https:' ||
    !privateHost(strip(url.hostname)) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !parts
  )
    throw new Error('Invalid private workspace locator');
  return {
    host: strip(url.hostname),
    port: Number(url.port || 443),
    workspaceId: parts[1],
    fingerprint: parts[2].match(/../g)!.join(':').toUpperCase(),
    inviteId: parts[3],
  };
}
async function jsonMessage(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.from(chunk);
    size += b.length;
    if (size > limit) throw new Error('Workspace message too large');
    chunks.push(b);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function startWorkspaceEnrollmentListener(
  dir: string,
  opts: { host?: string; port?: number } = {},
): Promise<{ port: number; close(): void }> {
  const identity = loadPeerPqIdentity(dir);
  if (!identity) throw new Error('Workspace TLS identity unavailable');
  const server = createServer(
    {
      ...profile,
      key: identity.key,
      cert: identity.cert,
      requestCert: true,
      rejectUnauthorized: false,
      handshakeTimeout: 5000,
      headersTimeout: 6000,
      requestTimeout: 10000,
      maxHeaderSize: 4096,
    },
    async (req, res) => {
      try {
        if (
          req.method !== 'POST' ||
          req.headers.origin ||
          !privateHost(req.socket.remoteAddress ?? '') ||
          !['/begin', '/proof', '/receipt', '/state'].includes(req.url ?? '')
        )
          throw new Error('Invalid enrollment route');
        const cert = (req.socket as TLSSocket).getPeerX509Certificate();
        if (!cert || !isPeerPqCertificate(cert)) throw new Error('Device TLS identity required');
        const fingerprint = cert.fingerprint256;
        const input = await jsonMessage(req, 32_768);
        if (!input || typeof input !== 'object' || Array.isArray(input))
          throw new Error('Invalid workspace message');
        let result: unknown;
        if (req.url === '/state') {
          const id = (input as { id?: string }).id;
          const s = readWorkspace(dir);
          if (
            !s ||
            s.leaseUntil <= Date.now() ||
            !s.members.some((m) => m.role === 'bridge' && m.certFingerprint === identity.fingerprint256) ||
            !s.members.some((m) => m.id === id && m.certFingerprint === fingerprint)
          )
            throw new Error('Not a trusted workspace peer');
          try {
            recordPeerLedgerVersion(dir, id!, (input as { ledger?: unknown }).ledger);
          } catch {
            /* An unsigned readiness observation never blocks signed state delivery. */
          }
          // Also supplies signed head and lease to stale, enrolled peers. No application capability is granted here.
          const known = (input as { known?: ReturnType<typeof workspaceVersion> }).known;
          result = known && sameVersion(s, known) ? null : exportWorkspaceState(dir);
        } else {
          result = await handleNativeJoinRequest(dir, req.url as JoinRoute, input, cert);
        }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(error instanceof BridgeGrantRequired ? 422 : 403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end('{"error":"Workspace request refused"}');
      }
    },
  );
  const sockets = new Set<Socket>();
  // Inspect the kernel's addresses before handing any bytes to OpenSSL. A wildcard
  // listener covers private interfaces and loopback but never answers TLS on a public route.
  const ingress = createTcpServer((socket) => {
    if (
      !privateHost(socket.localAddress ?? '') ||
      !privateHost(socket.remoteAddress ?? '') ||
      sockets.size >= 32
    ) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.once('error', () => socket.destroy());
    server.emit('connection', socket);
  });
  ingress.maxConnections = 32;
  server.keepAliveTimeout = 1500;
  const port = opts.port ?? Number(process.env.FTOWN_WORKSPACE_ENROLLMENT_PORT ?? DEFAULT_ENROLLMENT_PORT);
  const host = opts.host ?? '::';
  if (host !== '::' && host !== '0.0.0.0' && !privateHost(host))
    throw new Error('Workspace enrollment listener requires a private interface');
  await new Promise<void>((resolve, reject) => {
    ingress.once('error', reject);
    ingress.listen(port, host, () => {
      ingress.removeListener('error', reject);
      resolve();
    });
  });
  return {
    port: (ingress.address() as { port: number }).port,
    close() {
      ingress.close();
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
    },
  };
}
function remote(
  dir: string,
  address: WriterAddress,
  path: string,
  body: unknown,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const identity = loadPeerPqIdentity(dir);
  if (!identity) throw new Error('No local workspace identity');
  const json = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        ...profile,
        hostname: address.host,
        port: address.port,
        path,
        method: 'POST',
        agent: false,
        rejectUnauthorized: false,
        cert: identity.cert,
        key: identity.key,
        headers: { 'content-type': 'application/json', 'content-length': json.length },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(res.statusCode === 422 ? new BridgeGrantRequired() : new Error('Workspace request refused by peer'));
          return;
        }
        void jsonMessage(res, MAX_BUNDLE).then(resolve, reject);
      },
    );
    req.once('error', reject);
    req.once('socket', (socket) =>
      (socket as TLSSocket).once('secureConnect', () => {
        const cert = (socket as TLSSocket).getPeerX509Certificate();
        if (!cert || cert.fingerprint256 !== address.fingerprint || !isPeerPqCertificate(cert)) {
          req.destroy(new Error('Workspace TLS pin mismatch'));
          return;
        }
        req.end(json);
      }),
    );
  });
}
const syncCursor = new Map<string, number>();
const pendingRefresh = new Map<string, Promise<boolean>>();

/** A stale device can read signed membership state from a still-authorized replica. This endpoint accepts no application request. */
async function refreshReplica(dir: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const s = readWorkspace(dir);
  const identity = loadPeerPqIdentity(dir);
  const self = s?.members.find((m) => m.certFingerprint === identity?.fingerprint256);
  if (!s || !self) return false;
  const config = transaction(dir, (db) => get<{ address: WriterAddress; id: string }>(db, 'upstream'));
  const hints = readPeerLanHints(peerLanCachePath(dir, s.workspaceId, self.id));
  const candidates: WriterAddress[] = [];
  const add = (address: WriterAddress) => {
    if (
      !lanAddress(address) ||
      !s.members.some(
        (m) => m.role === 'bridge' && m.id !== self.id && m.certFingerprint === address.fingerprint,
      ) ||
      candidates.some(
        (x) => x.host === address.host && x.port === address.port && x.fingerprint === address.fingerprint,
      )
    )
      return;
    candidates.push(address);
  };
  if (config?.address.workspaceId === s.workspaceId) add(config.address);
  for (const h of hints) {
    if (h.statePort)
      add({ host: h.host, port: h.statePort, workspaceId: s.workspaceId, fingerprint: h.fingerprint });
  }
  for (const m of s.members) {
    if (m.role !== 'bridge' || m.id === self.id || !m.certFingerprint) continue;
    if (m.lan)
      add({
        host: m.lan.host,
        port: DEFAULT_ENROLLMENT_PORT,
        workspaceId: s.workspaceId,
        fingerprint: m.certFingerprint,
      });
  }
  if (!candidates.length) return false;
  const start = (syncCursor.get(dir) ?? 0) % candidates.length;
  // Rotate through up to two peers per sweep. An offline writer cannot starve reachable replicas.
  const count = Math.min(candidates.length, 2);
  syncCursor.set(dir, (start + count) % candidates.length);
  const known = workspaceVersion(s);
  const responses = await Promise.allSettled(
    Array.from({ length: count }, (_, i) =>
      remote(dir, candidates[(start + i) % candidates.length], '/state', { id: self.id, known, ledger: LEDGER_VERSION }, 4000, signal),
    ),
  );
  signal?.throwIfAborted();
  let reached = false;
  for (const result of responses) {
    if (result.status !== 'fulfilled') continue;
    reached = true;
    if (result.value !== null) importWorkspaceState(dir, result.value, s.workspaceId);
  }
  if (!reached) {
    const failure = responses.find((result) => result.status === 'rejected');
    throw new Error('No enrolled workspace replica answered', { cause: failure?.reason });
  }
  const current = readWorkspace(dir);
  return !!current && !sameVersion(current, known);
}

export function refreshWorkspaceFromWriter(dir: string, signal?: AbortSignal): Promise<boolean> {
  // The runtime owns its one active refresh, separately from explicit CLI callers that may outlive it.
  if (signal) return refreshReplica(dir, signal);
  const running = pendingRefresh.get(dir);
  if (running) return running;
  const refresh = refreshReplica(dir).finally(() => pendingRefresh.delete(dir));
  pendingRefresh.set(dir, refresh);
  return refresh;
}
export interface NativeJoinOptions {
  lanOnly?: boolean;
  label?: string;
  role?: 'bridge' | 'client';
  lan?: { host: string; port: number };
  onPending?(comparison: string, inviteId: string): void;
  signal?: AbortSignal;
}
export function joinNativeWorkspace(
  dir: string,
  locator: string,
  secret: string,
  options: NativeJoinOptions = {},
) {
  const address = parseNativeLocator(locator);
  return joinNativeWorkspaceWithTransport(
    dir,
    { ...address, address },
    secret,
    (route, body) => remote(dir, address, route, body, undefined, options.signal),
    options,
  );
}

export async function joinNativeWorkspaceWithTransport(
  dir: string,
  invite: { workspaceId: string; inviteId: string; address?: WriterAddress },
  secret: string,
  send: NativeJoinRequest,
  options: NativeJoinOptions = {},
) {
  const { address } = invite;
  const existing = readWorkspace(dir);
  if (existing && existing.workspaceId !== invite.workspaceId)
    throw new Error('This device already belongs to a different workspace');
  const lan = options.role === 'client' ? undefined : (options.lan ?? (await defaultWorkspaceLan(address)));
  const member = await localWorkspaceMember(dir, invite.workspaceId, { ...options, lan,
    browserGatewayOrigin: options.role === 'client' ? undefined : process.env.FTOWN_WORKSPACE_BROWSER_ORIGIN });
  // The client nonce and applicant label live across a process interruption; the same invocation can recover a lost approval response.
  const k = 'join:' + invite.inviteId;
  const proposed = { nonce: randomBytes(32).toString('base64url'), member };
  const saved = transaction(dir, (db) => {
    const old = get<typeof proposed>(db, k);
    if (old) return old;
    put(db, k, proposed);
    return proposed;
  });
  if (options.lanOnly && saved.member.rendezvousGrantDigest)
    throw new Error('A previous attempt already requested hosted access. Use a new invitation to enroll LAN-only.');
  const query = { inviteId: invite.inviteId, secret };
  const begin = (await send('/begin', { ...query, ...saved, ...(options.lanOnly ? { lanOnly: true } : {}) }).catch(error => {
    // The writer declined this request before binding a pending membership. An updated runtime
    // can retry the same invitation with a newly available KEM key and capability.
    if (error instanceof BridgeGrantRequired) transaction(dir, db => {
      if (get<typeof proposed>(db, k)?.nonce === saved.nonce) put(db, k, null);
    });
    throw error;
  })) as {
    generation: number;
    writerId: string;
    writerPublicKey: string;
    writerNonce: string;
    requestId: string;
    workspaceId: string;
    challenge: string;
    comparison: string;
  };
  const bytes = Buffer.from(begin.challenge, 'base64url');
  const expected = challenge('enroll', {
    workspaceId: invite.workspaceId,
    generation: begin.generation,
    writerId: begin.writerId,
    writerPublicKey: begin.writerPublicKey,
    inviteId: invite.inviteId,
    role: saved.member.role,
    writerNonce: begin.writerNonce,
    nonce: saved.nonce,
    member: saved.member,
    requestId: begin.requestId,
  });
  if (
    !bytes.equals(expected) ||
    begin.workspaceId !== invite.workspaceId ||
    bytes.length !== 32 ||
    begin.comparison !== bytes.subarray(0, 5).toString('hex').toUpperCase()
  )
    throw new Error('Invalid workspace pairing response');
  const proof = signPq(loadPeerPqIdentity(dir)!.key, bytes);
  await send('/proof', { ...query, requestId: begin.requestId, proof });
  options.onPending?.(begin.comparison, invite.inviteId);
  const deadline = Date.now() + 600_000;
  while (Date.now() <= deadline) {
    options.signal?.throwIfAborted();
    const result = (await send('/receipt', { ...query, requestId: begin.requestId })) as {
      status: string;
      memberId?: string;
      state?: WorkspaceBundle;
    };
    if (result.status === 'approved' && result.state && result.memberId === member.id) {
      const snapshot = importWorkspaceState(dir, result.state, invite.workspaceId);
      if (!snapshot.members.some((m) => m.id === member.id && m.certFingerprint === member.certFingerprint))
        throw new Error('Workspace receipt did not enroll this device');
      await bindLedgerIdentity(dir, invite.workspaceId);
      if (address) transaction(dir, (db) => put(db, 'upstream', { address, id: member.id }));
      return snapshot;
    }
    if (result.status !== 'pending') throw new Error('Invalid workspace receipt');
    await delay(800, undefined, { signal: options.signal });
  }
  throw new Error('Workspace invitation expired');
}
