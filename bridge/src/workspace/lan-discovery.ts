import type { PeerLanAddress } from '../peer-lan-address.js';
import type { LedgerBridge } from '../security/ledger/protocol.js';
import { startLanDiscoveryNetwork, type LanDiscoveryLink } from './lan-discovery-network.js';
import {
  createLanAnswer, createLanQuery, decodeLanPairSecret, deriveLanDiscoveryKeys, deriveLanPairKeys, LAN_QUERY_REPLAY_MS, lanAnswerNonce,
  matchesLanQuery, openLanAnswer, parseLanQuery, type LanDiscoverySource,
} from './lan-discovery-wire.js';

const DISCOVERY_TIMEOUT_MS = 600;
const MAX_ACTIVE_QUERIES = 8;
const MAX_CANDIDATES = 4;
const MAX_REQUESTS_PER_SECOND = 32;
const MAX_REPLAY_ENTRIES = 256;
const MAX_PEERS = 512;

export interface WorkspaceLanDiscoveryOptions {
  workspaceId: string;
  identity: { endpointId: string; keyPair: { privateKey: CryptoKey } };
  /** Current bridge membership from the verified local ledger. */
  peers: () => readonly LedgerBridge[];
  /** Strict policy supplies a key established over pinned post-quantum TLS for each eligible peer. */
  pairSecret?: (peer: LedgerBridge) => string | undefined;
  port: number;
}

export interface WorkspaceLanDiscovery {
  find(peer: LedgerBridge): Promise<PeerLanAddress[]>;
  close(): void;
}

type DiscoveryKeys = Awaited<ReturnType<typeof deriveLanDiscoveryKeys>>;
interface Member { bridgeId: string; endpointId: string; publicKey: string; secret?: string; keys: Promise<DiscoveryKeys | undefined> }
interface PendingQuery { member: Member; result: Promise<PeerLanAddress[]>; finish(): void }
interface Probe { receive(frame: Buffer, source: LanDiscoverySource, link: LanDiscoveryLink): void }

/** Discovers short-lived dial hints. The dial must independently authenticate the peer with the ledger pin. */
export function startWorkspaceLanDiscovery({ workspaceId, identity, peers, pairSecret, port }: WorkspaceLanDiscoveryOptions): WorkspaceLanDiscovery {
  if (!workspaceId || !Number.isInteger(port) || port <= 0 || port > 65535) throw new RangeError('Invalid LAN discovery scope or listener port');
  const members = new Map<string, Member>();
  const active = new Map<string, PendingQuery>();
  const probes = new Map<string, Probe>();
  const replay = new Map<string, number>();
  let closed = false;
  let requestWindow = 0;
  let requests = 0;

  function refreshMembers(): void {
    if (closed) return;
    let roster: readonly LedgerBridge[];
    try { roster = peers(); } catch { members.clear(); return; }
    const seen = new Set<string>();
    for (const peer of roster.slice(0, MAX_PEERS)) {
      const { bridgeId, endpoint } = peer;
      if (endpoint.ownerId !== workspaceId || endpoint.kind !== 'bridge' || endpoint.id === identity.endpointId) continue;
      let secret: string | undefined;
      try { secret = pairSecret?.(peer); } catch { continue; }
      if (pairSecret && !secret) continue;
      const previous = members.get(bridgeId);
      if (previous?.endpointId === endpoint.id && previous.publicKey === endpoint.publicKey && previous.secret === secret) {
        seen.add(bridgeId);
        continue;
      }
      const raw = decodeLanPairSecret(secret);
      if (pairSecret && !raw) continue;
      const keys = raw ? Promise.resolve(deriveLanPairKeys(workspaceId, identity.endpointId, endpoint.id, raw))
        : deriveLanDiscoveryKeys(workspaceId, identity.endpointId, identity.keyPair.privateKey, endpoint).catch(() => undefined);
      raw?.fill(0);
      seen.add(bridgeId);
      members.set(bridgeId, { bridgeId, endpointId: endpoint.id, publicKey: endpoint.publicKey, secret, keys });
    }
    for (const id of members.keys()) if (!seen.has(id)) members.delete(id);
  }

  function isCurrent(member: Member): boolean {
    refreshMembers();
    return !closed && members.get(member.bridgeId) === member;
  }

  async function onQuery(frame: Buffer, source: LanDiscoverySource, link: LanDiscoveryLink): Promise<void> {
    const now = performance.now();
    if (now - requestWindow >= 1_000) { requestWindow = now; requests = 0; }
    if (++requests > MAX_REQUESTS_PER_SECOND) return;
    const query = parseLanQuery(frame, Date.now());
    if (!query) return;
    const nonce = query.nonce.toString('base64url');
    for (const [oldNonce, expires] of replay) {
      if (expires > now) break;
      replay.delete(oldNonce);
    }
    if (replay.has(nonce) || replay.size >= MAX_REPLAY_ENTRIES) return;

    refreshMembers();
    const possible = await Promise.all(Array.from(members.values(), async (member) => ({ member, keys: await member.keys })));
    if (closed || replay.has(nonce) || replay.size >= MAX_REPLAY_ENTRIES || !parseLanQuery(frame, Date.now())) return;
    for (const { member, keys } of possible) {
      if (!keys || !matchesLanQuery(keys, query, member.endpointId, source) || !isCurrent(member)) continue;
      replay.set(nonce, performance.now() + LAN_QUERY_REPLAY_MS);
      link.reply(createLanAnswer(keys, query.nonce, identity.endpointId, link.source, port), source);
      return;
    }
  }

  refreshMembers();
  const network = startLanDiscoveryNetwork(
    (frame, source, link) => { void onQuery(frame, source, link).catch(() => {}); },
    (frame, source, link) => {
      const nonce = lanAnswerNonce(frame);
      if (nonce !== undefined) probes.get(nonce)?.receive(frame, source, link);
    },
  );

  function find(peer: LedgerBridge): Promise<PeerLanAddress[]> {
    refreshMembers();
    const { bridgeId, endpoint } = peer;
    const member = members.get(bridgeId);
    if (!member || endpoint.ownerId !== workspaceId || member.endpointId !== endpoint.id || member.publicKey !== endpoint.publicKey) return Promise.resolve([]);
    const pending = active.get(bridgeId);
    if (pending?.member === member) return pending.result;
    pending?.finish();
    if (active.size >= MAX_ACTIVE_QUERIES) return Promise.resolve([]);

    const nonces: string[] = [];
    const candidates = new Map<string, PeerLanAddress>();
    let resolve!: (addresses: PeerLanAddress[]) => void;
    const result = new Promise<PeerLanAddress[]>(settle => { resolve = settle; });
    const finish = (): void => {
      if (active.get(bridgeId)?.result !== result) return;
      clearTimeout(deadline);
      active.delete(bridgeId);
      for (const nonce of nonces) probes.delete(nonce);
      resolve(isCurrent(member) ? Array.from(candidates.values()) : []);
    };
    const deadline = setTimeout(finish, DISCOVERY_TIMEOUT_MS);
    active.set(bridgeId, { member, result, finish });

    void Promise.all([member.keys, network.links()]).then(([keys, links]) => {
      if (!keys || links.length === 0 || !isCurrent(member)) { finish(); return; }
      if (active.get(bridgeId)?.result !== result) return;
      for (const link of links) {
        const query = createLanQuery(keys, identity.endpointId, link.source, Date.now());
        const nonce = query.nonce.toString('base64url');
        nonces.push(nonce);
        probes.set(nonce, { receive(frame, source, via) {
          if (via !== link) return;
          const remotePort = openLanAnswer(keys, frame, member.endpointId, source);
          if (!remotePort || !isCurrent(member)) return;
          candidates.set(`${source.address}:${remotePort}`, { host: source.address, port: remotePort });
          if (candidates.size === MAX_CANDIDATES) finish();
        } });
        link.query(query.frame);
      }
    }).catch(finish);
    return result;
  }

  return { find, close() {
    if (closed) return;
    closed = true;
    network.close();
    for (const pending of active.values()) pending.finish();
    members.clear();
    replay.clear();
  } };
}
