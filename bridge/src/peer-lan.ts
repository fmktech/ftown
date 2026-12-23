import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { LAN_HINT_TTL, peerLanCachePath, readPeerLanHints } from './peer-lan-hints.js';
import { lanAddress, privateHost, type PeerLanAddress } from './peer-lan-address.js';
import type { PeerLinks } from './peer-link.js';
import { createPeerLanTls } from './peer-tls-channel.js';
import type { LedgerBridge } from './security/ledger/protocol.js';
import { startWorkspaceLanDiscovery, type WorkspaceLanDiscoveryOptions } from './workspace/lan-discovery.js';
import { openLanDiscoverySecrets } from './workspace/lan-discovery-secrets.js';

export const DEFAULT_PEER_LAN_PORT = 47641;
const MAX_CONNECTIONS = 32;
const MAX_DIALS = 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Options {
  dataDir: string;
  scope: string;
  discoveryIdentity?: WorkspaceLanDiscoveryOptions['identity'];
  strictDiscovery?: boolean;
  links: PeerLinks;
  peers: () => LedgerBridge[];
  bootstrap?: (peer: LedgerBridge) => PeerLanAddress | PeerLanAddress[] | undefined;
  port?: number;
  host?: string;
  statePort?: number;
  discovery?: boolean;
  startDiscovery?: typeof startWorkspaceLanDiscovery;
}

export async function startPeerLan(options: Options) {
  const { links, peers } = options;
  const trust = links.hybridTls?.independentTrust;
  if (!trust) throw new Error('LAN peer links require an independently provisioned PQ identity');
  const tls = createPeerLanTls(trust.cert, trust.key);
  const cachePath = peerLanCachePath(options.dataDir, options.scope, links.endpointId);
  mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
  let hints = readPeerLanHints(cachePath);
  const sockets = new Set<Socket>();
  const dialing = new Map<string, Promise<boolean>>();
  const outbound = new Set<string>();
  const backoff = new Map<string, { delay: number; until: number }>();
  const introduced = new Map<string, { address: PeerLanAddress; expires: number }>();
  let stopped = false, cursor = 0;
  const pin = (peer: LedgerBridge) => {
    try {
      const fp = trust.fingerprint(peer.endpoint.id);
      return fp && links.isPeer(peer) && links.permits(peer, 'pinned-pq-tls', fp) ? fp : undefined;
    } catch { return; }
  };
  function remember(peer: LedgerBridge, fingerprint: string, address: PeerLanAddress, statePort?: number) {
    hints = [{ ...address, statePort, endpoint: peer.endpoint.id, fingerprint, at: Date.now() },
      ...hints.filter(row => row.endpoint !== peer.endpoint.id && row.at > Date.now() - LAN_HINT_TTL)].slice(0, 256);
    writeFileSync(cachePath + '.tmp', JSON.stringify(hints), { mode: 0o600 });
    renameSync(cachePath + '.tmp', cachePath);
  }

  let windowStart = 0, accepted = 0;
  const server = createServer(socket => {
    const now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; accepted = 0; }
    if (stopped || sockets.size >= MAX_CONNECTIONS || !privateHost(socket.remoteAddress ?? '')
      || !privateHost(socket.localAddress ?? '') || ++accepted > MAX_CONNECTIONS) { socket.destroy(); return; }
    void handshake(socket);
  });
  const configured = options.port ?? DEFAULT_PEER_LAN_PORT;
  if (!Number.isInteger(configured) || configured < 0 || configured > 65535) throw new Error('Invalid peer LAN listener port');
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: configured, host: options.host }, () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Peer LAN listener unavailable'));
      resolve(address.port);
    });
  });
  server.on('error', err => links.log(`[Peers] LAN listener error: ${err.message}`));
  const discoveryIdentity = options.discovery === false ? undefined : options.discoveryIdentity;
  const pairSecrets = discoveryIdentity && options.strictDiscovery
    ? openLanDiscoverySecrets(dirname(cachePath), options.scope, links.endpointId, trust.fingerprint256) : undefined;
  const discovery = discoveryIdentity && (options.startDiscovery ?? startWorkspaceLanDiscovery)({
    workspaceId: options.scope, identity: discoveryIdentity, peers: () => peers().filter(peer => !!pin(peer)), port,
    ...(pairSecrets ? { pairSecret(peer) {
      const fingerprint = pin(peer);
      if (fingerprint) return pairSecrets.get(peer.endpoint.id, fingerprint);
    } } : {}),
  });

  function handshake(socket: Socket, target?: LedgerBridge, timeoutMs = 1500): Promise<boolean> {
    sockets.add(socket);
    if (target) outbound.add(target.endpoint.id);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 60_000);
    return new Promise(resolve => {
      let done = false;
      let peer: LedgerBridge | undefined, verified: string | undefined;
      let pairId = target ? randomUUID() as string : '';
      const finish = (success: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        if (target) outbound.delete(target.endpoint.id);
        if (!success) socket.destroy();
        resolve(success);
      };
      const timeout = setTimeout(() => finish(false), timeoutMs);
      socket.once('error', () => finish(false));
      socket.once('close', () => { sockets.delete(socket); finish(false); });
      function start() {
        if (done || stopped) return finish(false);
        const host = socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
        try {
          const dc = tls(socket, { server: !target,
            accepts(fingerprint) {
              const matches = (target ? [target] : peers()).filter(p => pin(p) === fingerprint);
              if (matches.length !== 1) return false;
              peer = matches[0]; verified = fingerprint;
              return true;
            },
          });
          dc.onError(() => finish(false));
          dc.onClosed(() => finish(false));
          const hello = (remote: LedgerBridge, fingerprint: string) => JSON.stringify({
            v: 1, id: links.endpointId, to: remote.endpoint.id, pair: pairId, port, statePort: options.statePort,
            discoveryKey: pairSecrets?.offer(remote.endpoint.id, fingerprint),
          });
          dc.onOpen(() => {
            if (target && (!peer || !verified || pin(peer) !== verified
              || (!dc.sendMessage(hello(peer, verified)) && !dc.isOpen()))) finish(false);
          });
          dc.onMessage(frame => {
            if (done) return;
            try {
              if (typeof frame !== 'string' || frame.length > 1024 || !peer || !verified || pin(peer) !== verified) return finish(false);
              const message = JSON.parse(frame);
              const address = { host, port: message.port };
              if (message.v !== 1 || message.id !== peer.endpoint.id || message.to !== links.endpointId || !lanAddress(address)
                || typeof message.pair !== 'string' || !UUID.test(message.pair) || (target && message.pair !== pairId)) return finish(false);
              if (!target) {
                if (links.channel(peer.bridgeId, true) || (outbound.has(peer.endpoint.id) && links.endpointId < peer.endpoint.id)) return finish(false);
                pairId = message.pair;
                if (!dc.sendMessage(hello(peer, verified)) && !dc.isOpen()) return finish(false);
              }
              if (!links.adoptLan(peer, pairId, dc, verified)) return finish(false);
              pairSecrets?.accept(peer.endpoint.id, verified, message.discoveryKey);
              try { remember(peer, verified, address, lanAddress({ host, port: message.statePort }) ? message.statePort : undefined); } catch { links.log('[Peers] Could not persist an authenticated LAN address'); }
              backoff.delete(peer.endpoint.id);
              finish(true);
            } catch { finish(false); }
          });
        } catch { finish(false); }
      }
      if (socket.connecting) socket.once('connect', start);
      else start();
    });
  }

  async function tryAddresses(peer: LedgerBridge): Promise<boolean> {
    const fp = pin(peer);
    if (!fp) return false;
    const cached = hints.find(h => h.endpoint === peer.endpoint.id && h.fingerprint === fp && h.at > Date.now() - LAN_HINT_TTL);
    const transient = introduced.get(peer.endpoint.id);
    const tried = new Set<string>();
    const deadline = performance.now() + 4000;
    const attempt = async (address?: PeerLanAddress) => {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0 || stopped || !lanAddress(address) || sockets.size >= MAX_CONNECTIONS || pin(peer) !== fp) return false;
      const key = JSON.stringify([address.host, address.port]);
      if (tried.has(key)) return false;
      tried.add(key);
      return handshake(connect(address.port, address.host), peer, Math.min(1200, remaining));
    };
    const bootstrap = options.bootstrap?.(peer);
    const candidates = [transient && transient.expires > Date.now() ? transient.address : undefined, cached,
      ...(Array.isArray(bootstrap) ? bootstrap.slice(0, 2) : [bootstrap])];
    // A fresh introduction can recover after both a cached address and an enrollment address went stale.
    for (const candidate of candidates) {
      if (await attempt(candidate) || links.channel(peer.bridgeId, true)) return true;
    }
    if (stopped || !discovery || performance.now() >= deadline) return false;
    for (const candidate of await discovery.find(peer)) {
      if (await attempt(candidate) || links.channel(peer.bridgeId, true)) return true;
    }
    return !!links.channel(peer.bridgeId, true);
  }

  function dial(peer: LedgerBridge): Promise<boolean> {
    if (stopped || !pin(peer)) return Promise.resolve(false);
    try { if (links.channel(peer.bridgeId, true)) return Promise.resolve(true); }
    catch { return Promise.resolve(false); }
    const id = peer.endpoint.id, existing = dialing.get(id);
    if (existing) return existing;
    const last = backoff.get(id);
    if (dialing.size >= MAX_DIALS || (last && Date.now() < last.until)) return Promise.resolve(false);
    const initialHint = introduced.get(id);
    const attempt = async () => {
      if (await tryAddresses(peer)) return true;
      // An introduction can arrive while a startup probe with no candidates is still resolving.
      return !stopped && introduced.get(id) !== initialHint ? tryAddresses(peer) : false;
    };
    const active = attempt().catch(() => false).then(ok => {
      if (!ok) {
        const delay = Math.min((last?.delay ?? 1000) * 2, 60_000);
        backoff.set(id, { delay, until: Date.now() + delay * (0.75 + Math.random() * 0.5) });
      }
      return ok;
    }).finally(() => dialing.delete(id));
    dialing.set(id, active);
    return active;
  }
  function reconnect() {
    if (stopped) return;
    // Advance past attempted peers so an unavailable subnet cannot monopolize the dial slots.
    try {
      const roster = peers();
      for (let scanned = 0; scanned < roster.length && dialing.size < MAX_DIALS; scanned++) {
        const peer = roster[cursor % roster.length];
        cursor = (cursor + 1) % roster.length;
        if (!links.channel(peer.bridgeId, true)) void dial(peer);
      }
    } catch { /* Retry when the local trust view is readable again. */ }
  }
  const timer = setInterval(reconnect, 2000);
  timer.unref();
  const local = {
    port, dial,
    /** A peer-assisted address is an expiring candidate until a fresh mutually authenticated link succeeds. */
    introduce(peer: LedgerBridge, address: PeerLanAddress) {
      if (stopped || !pin(peer) || !lanAddress(address)) return;
      introduced.set(peer.endpoint.id, { address, expires: Date.now() + 60_000 });
      backoff.delete(peer.endpoint.id);
    },
    close() {
      stopped = true;
      clearInterval(timer);
      discovery?.close();
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
  links.setLan(local);
  queueMicrotask(reconnect);
  return local;
}
