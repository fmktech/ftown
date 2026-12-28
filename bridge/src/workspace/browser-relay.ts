import { peerHybridTlsAvailable } from '../peer-tls-channel.js';
import { activeWriter, leaseOrdering, transaction } from './authority.js';
import { createBrowserSessionAuthority } from './browser-authority.js';
import { BrowserSessionServer, type BrowserSessionApplication } from './browser-session.js';
import { loadWorkspaceRendezvousKey } from './device.js';
import { browserInviteGrants } from './enrollment.js';
import { BrokerCooldownError } from './pq/broker-gate.js';
import { RelayClient, RelayAuthorizationError, RELAY_MAX_PEERS, type RelayChannel } from './pq/relay-client.js';
import { inviteRelayId } from './pq/relay-identity.js';
import { RelayStreamMux, relayCarrier, type RelayFrame } from './pq/relay-stream.js';
import { proxyFromEnvironment, RelayLineWatch, watchedWebSocket, type RelayLineWatchOptions } from './relay-line-watch.js';
import { RendezvousBroker, RendezvousBrokerError } from './rendezvous-client.js';
import { rendezvousAddress, rendezvousAuthority, rendezvousCapabilityDigest, rendezvousNamespace, sharedDelay } from './rendezvous-wire.js';

const MAX_RETRY_MS = 10 * 60_000;
/** A refusal only changes with the roster, and a new roster revision ends the wait at once. */
const MAX_REFUSED_RETRY_MS = 30 * 60_000;
/**
 * Ended invitations told to the broker per minute. It takes 90 messages a minute from a workspace; most stay free for an
 * invitation that someone is waiting for. A late notice opens nothing: this bridge refuses an ended invitation by itself.
 */
export const ENDED_PER_MINUTE = 30;
const jitter = (ms: number) => Math.round(ms * (0.8 + Math.random() * 0.4));

type Expected = { mode: 'session'; memberId: string } | { mode: 'pair'; inviteId: string };

/**
 * The streams that one page opens over its channel. One more than a device may have sessions over the relay: the one that comes on top must be
 * able to prove itself before anybody makes room for it. If even that one is taken, an opening that takes longer than usual gives way.
 */
export function pageStreams(sessions: BrowserSessionServer, publish: (frame: RelayFrame) => Promise<void>, expected: () => Expected | undefined, opened = () => {}): RelayStreamMux {
  return new RelayStreamMux({ publish, maxInboundStreams: sessions.limits.sessionsPerMemberEachWay + 1,
    makeRoom() { const expect = expected(); return !!expect && sessions.giveWay(expect); },
    accept(stream) {
      const expect = expected();
      if (!expect) return void stream.close();
      opened();
      sessions.accept(relayCarrier(stream), expect);
    } });
}
interface Options {
  dataDir: string; memberId: string; brokerOrigin: string; application: BrowserSessionApplication; pairingOnly?: boolean;
  refreshMemberGrants?(): Promise<void>;
  /** For tests: what the watch of the relay line sees. */
  line?: Pick<RelayLineWatchOptions, 'second' | 'interfaces' | 'now' | 'uptime'>;
}

/** One relay connection per bridge. Each subscribed channel fixes the identity allowed on every stream. */
export function startBrowserRelay(options: Options) {
  const { dataDir, memberId, brokerOrigin } = options;
  const abort = new AbortController();
  const broker = new RendezvousBroker(brokerOrigin);
  const listeners = new Set<() => void>();
  const authority = createBrowserSessionAuthority(dataDir, memberId, fn => { listeners.add(fn); return () => listeners.delete(fn); });
  const sessions = new BrowserSessionServer(authority, options.application);
  const published = new Map<string, string>();
  const publishing = new Map<string, 'open' | 'ended'>();
  const publicationRetry = new Map<string, number>();
  let endedSent: number[] = [];
  let publicationRefused = false;
  const muxes = new Map<string, RelayStreamMux>();
  const probeIndividually = new Set<string>();
  const denied = new Map<string, { revision: string; retryAt: number; delay: number }>();
  // A refused or lost channel is retried with growing delays until the roster revision changes.
  const deny = (peer: string, at: string, first: number) => {
    const previous = denied.get(peer);
    const wait = previous?.revision === at ? Math.min(previous.delay * 2, MAX_REFUSED_RETRY_MS) : first;
    denied.set(peer, { revision: at, retryAt: Date.now() + sharedDelay(wait), delay: wait });
  };
  let endpoints = new Map<string, Expected>();
  let client: RelayClient | undefined, namespace: string | undefined;
  let refreshing = false;
  let busy = false, retryAt = 0, delay = 1000, revision = '';
  // A pause the relay's broker asked for. A new address of this computer does not end it.
  let coolUntil = 0;
  const retiring = new Map<string, Promise<void>>();
  // Every failure path here is otherwise silent; log each distinct state once so a stuck relay is visible.
  let lastNote = '';
  const note = (message: string, warn = false) => {
    if (message === lastNote) return;
    lastNote = message;
    (warn ? console.warn : console.log)(`[Bridge] Browser relay: ${message}`);
  };
  const short = (peer: string) => peer.split('.').pop()?.slice(0, 8) ?? peer;
  const dropMux = (peer: string) => {
    const mux = muxes.get(peer);
    muxes.delete(peer);
    if (!mux) return retiring.get(peer) ?? Promise.resolve();
    const source = client;
    const done = mux.close().finally(() => {
      source?.removePeer(peer);
      if (retiring.get(peer) === done) retiring.delete(peer);
    });
    retiring.set(peer, done);
    return done;
  };
  const networkEvents = new EventTarget();
  const connectAnew = () => { networkEvents.dispatchEvent(new Event('offline')); networkEvents.dispatchEvent(new Event('online')); };
  const watch = proxyFromEnvironment() ? undefined : new RelayLineWatch({ ...options.line,
    startOver: connectAnew,
    tryNow() { retryAt = coolUntil; delay = 1000; connectAnew(); tick(); },
    log: message => console.log(`[Bridge] Browser relay: ${message}`) });
  const websocket = watch && watchedWebSocket(watch);
  const reset = () => {
    const old = client;
    if (!old) return;
    for (const peer of muxes.keys()) dropMux(peer);
    client = undefined;
    const deadline = setTimeout(() => old.close(), 2000);
    deadline.unref();
    void Promise.all(retiring.values()).finally(() => { clearTimeout(deadline); old.close(); });
  };
  function attach(channel: RelayChannel, source: RelayClient) {
    if (client !== source || !endpoints.has(channel.peer)) { source.removePeer(channel.peer); return; }
    const mux = pageStreams(sessions, data => channel.publish(data), () => client === source ? endpoints.get(channel.peer) : undefined,
      () => console.log(`[Bridge] Browser relay: stream opened by ${short(channel.peer)}`));
    muxes.set(channel.peer, mux);
    note(`serving ${muxes.size}/${endpoints.size} browser channel(s): ${[...muxes.keys()].map(short).join(', ')}`);
    channel.onPublication(data => mux.receive(data));
  }
  const tick = () => {
    if (abort.signal.aborted) return;
    for (const listener of listeners) listener();
    try {
      const roster = authority.snapshot();
      const ns = roster.rendezvousNamespace;
      const self = roster.members.find(m => m.id === memberId && m.role === 'bridge');
      const key = loadWorkspaceRendezvousKey(dataDir);
      if (!ns || !roster.browserDevices || !self || roster.leaseUntil <= Date.now() || !key?.secret ||
          self.rendezvousGrantDigest !== rendezvousCapabilityDigest(key.secret)) {
        note(`idle: ${!ns ? 'no rendezvous namespace' : !roster.browserDevices ? 'browser devices disabled' : !self ? 'this bridge is not a roster member'
          : roster.leaseUntil <= Date.now() ? 'workspace lease expired' : !key?.secret ? 'missing rendezvous key' : 'rendezvous key does not match the roster grant'}`, true);
        endpoints.clear(); reset(); return;
      }
      if (ns !== namespace) { reset(); published.clear(); denied.clear(); probeIndividually.clear(); namespace = ns; }
      const writer = authority.isWriter();
      const address = (id: string) => rendezvousAddress(roster.workspaceId, id);
      const own = address(memberId);
      const next = new Map<string, Expected>();
      if (!options.pairingOnly) for (const m of roster.members) {
        if (m.role === 'pq-browser' && m.rendezvousGrantDigest) next.set(address(m.id), { mode: 'session', memberId: m.id });
      }
      const order = leaseOrdering(roster);
      if (writer) {
        const invites = browserInviteGrants(dataDir);
        const present = new Set<string>();
        const writerAuthority = invites.length ? rendezvousAuthority(transaction(dataDir, activeWriter), roster.workspaceId) : '';
        if (invites.length && rendezvousNamespace(writerAuthority) !== ns) throw new Error('Writer namespace mismatch');
        // The record of what was published is lost on restart, and all of it is sent again. Open and ended invitations have
        // a share each, so neither waits for the other. The newest goes first: someone may be waiting for it.
        endedSent = endedSent.filter(at => at > performance.now() - 60_000);
        const inFlight = (kind: 'open' | 'ended') => [...publishing.values()].filter(value => value === kind).length;
        for (const row of invites) {
          const peer = address(inviteRelayId(row.inviteId));
          present.add(peer);
          if (row.over) continue; // The broker has dropped its grant by itself.
          const kind = row.active ? 'open' : 'ended';
          const grant = row.active ? { digest: row.relayDigest, expiresAt: row.expiresAt, only: own } : null;
          const state = grant ? String(row.expiresAt) : 'spent';
          if (row.active && published.has(peer) && published.get(peer) !== 'spent') next.set(peer, { mode: 'pair', inviteId: row.inviteId });
          if (published.get(peer) === state || publishing.has(peer) || inFlight(kind) >= 4 ||
              Date.now() < (publicationRetry.get(peer) ?? 0) || (kind === 'ended' && endedSent.length >= ENDED_PER_MINUTE)) continue;
          publishing.set(peer, kind);
          if (kind === 'ended') endedSent.push(performance.now());
          void broker.grant({ type: 'grant', peer, authority: writerAuthority, revision: order, grant }, abort.signal)
            .then(() => { publicationRefused = false; if (namespace === ns) { published.set(peer, state); publicationRetry.delete(peer); } })
            .catch(error => {
              // During a pause nothing is sent and the next look costs nothing, so the end of the pause is not missed.
              if (error instanceof BrokerCooldownError) { if (kind === 'ended') endedSent.pop(); return; }
              publicationRetry.set(peer, Date.now() + (error instanceof RendezvousBrokerError && error.status === 429 ? 0 : 5000));
              if (publicationRefused || abort.signal.aborted) return;
              publicationRefused = true;
              console.warn(`[Bridge] Browser relay: the server did not take a change of an invitation (${error instanceof RendezvousBrokerError
                ? error.status === 429 ? 'too many requests' : `status ${error.status}` : 'no answer'}). New invitations work once it does; trying again.`);
            })
            .finally(() => publishing.delete(peer));
        }
        for (const peer of published.keys()) if (!present.has(peer)) published.delete(peer);
      }
      endpoints = next;
      revision = String(order);
      for (const peer of muxes.keys()) if (!next.has(peer)) void dropMux(peer);
      for (const peer of denied.keys()) if (!next.has(peer)) denied.delete(peer);
      for (const peer of probeIndividually) if (!next.has(peer)) probeIndividually.delete(peer);
      if (!next.size) { note('idle: no browser devices in the roster'); reset(); return; }
      if (busy || Date.now() < retryAt) return;
      // A replica can receive the signed roster before the writer publishes its broker grants.
      const missing = [...next.keys()].filter(peer => {
        const refusal = denied.get(peer);
        return !muxes.has(peer) && !retiring.has(peer) && (!refusal || refusal.revision !== revision || Date.now() >= refusal.retryAt);
      });
      if (!missing.length) return;
      busy = true;
      const unchecked = missing.filter(peer => !probeIndividually.has(peer));
      const peers = unchecked.length ? unchecked.slice(0, RELAY_MAX_PEERS) : missing.slice(0, 1);
      const attemptRevision = revision;
      const source: RelayClient = client ?? new RelayClient({ brokerOrigin, fetch, identity: { namespace: ns, peer: own, secret: key.secret },
        ...(websocket ? { websocket, networkEvents } : {}), peers, onChannelLost(lost) { dropMux(lost); deny(lost, revision, 30_000); },
        onState(state) {
          if (client !== source) return;
          if (state === 'connecting' && muxes.size) {
            // With relay history disabled a dropped WebSocket invalidates all in-flight TLS streams.
            for (const mux of muxes.values()) mux.disconnect();
          }
          if (state === 'connected') { delay = 1000; for (const mux of muxes.values()) mux.reconnected(); }
          if (state !== 'connected' && state !== 'connecting') note(`relay connection ${state}`, true);
          if (state === 'disconnected' || state === 'unauthorized') {
            retryAt = Date.now() + jitter(delay); delay = Math.min(MAX_RETRY_MS, 2 * delay);
            reset();
          }
        } });
      const existing = !!client;
      client = source;
      const connect = async () => {
        if (writer && options.refreshMemberGrants && !refreshing) {
          refreshing = true;
          void options.refreshMemberGrants().catch(() => {}).finally(() => { refreshing = false; });
        }
        if (client !== source) return;
        const channels = existing ? await source.addPeers(peers) : await source.connect();
        for (const channel of channels) { attach(channel, source); denied.delete(channel.peer); probeIndividually.delete(channel.peer); }
      };
      void connect().catch(error => {
        if (error instanceof RelayAuthorizationError) {
          if (peers.length > 1) {
            // The broker rejects a whole batch when one grant is pending.
            for (const peer of peers) probeIndividually.add(peer);
          } else {
            const [peer] = peers;
            if (!denied.has(peer)) console.warn(`[Bridge] Browser relay grant pending or refused for ${short(peer)}`);
            deny(peer, attemptRevision, 5000);
          }
        }
        else if (error instanceof BrokerCooldownError) {
          note('waiting for the relay broker to recover', true);
          coolUntil = retryAt = error.retryAt + Math.random() * 5_000;
        }
        else { note(`connect failed (${error instanceof Error ? error.message : String(error)}); retrying in ${delay / 1000}s`, true); retryAt = Date.now() + jitter(delay); delay = Math.min(MAX_RETRY_MS, 2 * delay); }
        if (!existing && client === source) reset();
      }).finally(() => { busy = false; });
    } catch (error) { note(`stopped: ${error instanceof Error ? error.message : String(error)}`, true); endpoints.clear(); reset(); }
  };
  tick();
  return { tick, sessions, close() { abort.abort(); watch?.stop(); endpoints.clear(); reset(); sessions.close(); } };
}

export function browserRelayAvailable() { return peerHybridTlsAvailable(true); }
