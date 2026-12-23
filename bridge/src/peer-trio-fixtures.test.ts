import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { TRANSFER_LOCAL } from './folder-transfer-protocol.js';
import { LocalApiServer } from './local-api-server.js';
import { PeerControl } from './peer-control.js';
import { append, bridge, computer, world, type Computer } from './peer-fixtures.test.js';
import { attachPeerForwarding } from './peer-forward-links.js';
import { startPeerLan } from './peer-lan.js';
import { PeerLinks } from './peer-link.js';
import { attachPortForwarding } from './port-forward-links.js';
import type { PortForwarder } from './port-forward.js';
import { createPeerPqIdentity } from './peer-pq-identity.js';
import { trustPeer } from './peer-pq-trust.js';
import { loadPeerTlsPolicy } from './peer-tls-policy.js';
import { ProjectBoardStore } from './project-board-store.js';
import { executeSecurePacket } from './security/bridge/execute.js';
import { loadOrCreateIdentity } from './security/bridge/identity.js';
import type { VerifiedApplication } from './security/protocol.js';

/**
 * Three complete bridges of one signed account on real loopback sockets, with peer and port forwarding attached as bridge-runtime.ts does. A and B
 * each know only where C listens, and there is no relay to signal through, so C is their only way to each other.
 */

const host = '127.0.0.1';
export const MARKER = 'plaintext-the-carrier-must-not-see';
export const options = { timeout: 30_000 };

export interface TransferStatus { id: string; state: string; error?: string }
export type Bridge = Awaited<ReturnType<typeof trio>>['a'];

/** `portForwardEnv` is the environment port forwarding reads, by bridge id. */
export async function trio(t: TestContext, carries = true, portForwardEnv: Record<string, { FTOWN_PORT_FORWARD?: string }> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-forward-'));
  const started: { api: LocalApiServer; links: PeerLinks; ports(): PortForwarder }[] = [];
  // Registered before the security services exist, so it also runs before they close.
  t.after(async () => {
    await Promise.all(started.map(({ api }) => api.closeTransfers()));
    const stopped = started.map(({ ports }) => ports().close());
    for (const { api, links } of started) { links.closeAll(); api.stop(); }
    await Promise.all(stopped);
    await rm(dir, { recursive: true, force: true });
  });
  const w = await world();
  const hub = await computer(w.root.accountId, 'hub-0001', 'Hub');
  const chain = await append(w.both, w.passkey, { type: 'add_bridge', bridge: hub.entry });
  const roster = await Promise.all([w.studio, w.desk, hub].map(async who => {
    const dataDir = join(dir, who.id);
    return { who, dataDir, pq: await createPeerPqIdentity(dataDir) };
  }));
  for (const local of roster) for (const { who, pq } of roster) {
    if (who !== local.who) trustPeer(local.dataDir, local.who.identity.endpoint.id, who.id, who.identity.endpoint.id, pq.fingerprint256);
  }

  async function start(who: Computer, carrierPort?: number) {
    const { dataDir } = roster.find(item => item.who === who)!;
    // The command line is another process, so its envelopes carry the real time.
    const security = Object.assign(await bridge(t, w, who, chain), { now: Date.now });
    const api = new LocalApiServer();
    api.setSecurity(security, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: who.id, endpoint: security.endpoint,
      relayUserId: w.root.accountId }, async () => null);
    const localApiPort = await api.start();
    const events = new EventEmitter();
    let admission: Promise<void> = Promise.resolve();
    const links: PeerLinks = new PeerLinks({
      hybridTls: loadPeerTlsPolicy(dataDir, security.endpoint.id, 'pinned'),
      bridgeId: who.id, endpointId: security.endpoint.id, peers: () => security.peerBridges(),
      onRevoked: listener => security.onRevoked(listener),
      execute: (packet, route) => executeSecurePacket(security, packet, route, message => api.dispatchSecure(message), accept => {
        const accepted = admission.then(accept);
        admission = accepted.then(() => undefined, () => undefined);
        return accepted;
      }),
      log: () => events.emit('link'),
    });
    links.onOpen(() => events.emit('link'));
    const lan = await startPeerLan({ links, dataDir, scope: w.root.accountId, peers: () => security.peerBridges(), host, port: 0, discovery: false,
      bootstrap: peer => carrierPort && peer.bridgeId === hub.id ? { host, port: carrierPort } : undefined });
    const control = new PeerControl(security, { peerChannel: () => null, peerExchange: () => assert.fail('There is no relay') }, links);
    const forwarder = attachPeerForwarding(security, links, control, api, who === hub && !carries ? { FTOWN_PEER_FORWARD: '0' } : {});
    api.setPeerControl(control, links, join(dataDir, 'folder-transfers'));
    const attachPorts = () => attachPortForwarding({ links, control, api, file: join(dataDir, `port-forwards-${security.endpoint.id}.json`),
      roster: { peers: () => security.peerBridges(), current: () => ['active', 'revoked'].includes(security.ledgerStatus().own) },
      ownPorts: () => [localApiPort, lan.port], env: portForwardEnv[who.id] ?? {} });
    let ports = attachPorts();
    started.push({ api, links, ports: () => ports });
    /** What a restart of this bridge does to its forwards. */
    const restartPorts = async () => {
      await ports.close();
      ports = attachPorts();
      await ports.restore();
      ports.rosterChanged();
    };
    const board = new ProjectBoardStore(join(dataDir, 'boards'), who.id);
    api.setBoardCommands({ bridgeId: who.id, security, projectBoards: board, ready: () => true, deliverProject: async () => {} });

    const cli = await loadOrCreateIdentity(dataDir, w.root.accountId, 'local-cli');
    await security.policy.provisionLocalEndpoint(cli.endpoint);
    const principal = await security.policy.principal(cli.endpoint.id);
    const transfer = async (body: unknown): Promise<TransferStatus> => {
      const answer = await api.dispatchSecure({ principal, application: { route: { kind: 'http', method: 'POST', path: TRANSFER_LOCAL }, data: { body } },
      } as unknown as VerifiedApplication) as { status: number; body: unknown };
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body as TransferStatus;
    };
    /** Resolves when `ready` holds; every opening and closing link re-checks it. Rejects when the test times out. */
    const until = async (ready: () => boolean) => { while (!ready()) await once(events, 'link', { signal: t.signal }); };
    const tunnels = () => (forwarder as unknown as { ts: Map<string, unknown> }).ts.size;
    return { id: who.id, endpoint: security.endpoint.id, member: who.entry, dataDir, security, api, localApiPort, links, lan, control, forwarder,
      get ports() { return ports; }, restartPorts, board, transfer, until, tunnels };
  }

  const c = await start(hub);
  const a = await start(w.studio, c.lan.port);
  const b = await start(w.desk, c.lan.port);
  const inbox = join(dir, 'inbox'), source = join(dir, 'source');
  await mkdir(inbox);
  await Promise.all([a, b].flatMap(end => [end.until(() => end.links.network(c.id) === 'lan'), c.until(() => c.links.network(end.id) === 'lan')]));
  assert.deepEqual([a.links.network(b.id), b.links.network(a.id)], [null, null]);

  // Spies that call through.
  const received = t.mock.method(c.forwarder, 'receive').mock, sent = t.mock.method(c.links, 'sendForward').mock;
  return { a, b, c, source, inbox, destination: join(inbox, 'copy'),
    /** Bytes C passed on to B. */
    carried: () => sent.calls.reduce((sum, { arguments: [to, , frame] }) => sum + (to === b.endpoint ? frame.length : 0), 0),
    handledByC: () => [...received.calls.map(call => call.arguments[2]), ...sent.calls.map(call => call.arguments[2])] };
}

export async function openLan(a: Bridge, b: Bridge): Promise<void> {
  a.lan.introduce(b.member, { host, port: b.lan.port });
  // The reconnect loop repeats a dial that a busy machine let expire.
  void a.lan.dial(b.member);
  await Promise.all([[a, b], [b, a]].map(([end, other]) => end.until(() => end.links.channel(other.id, true) !== null)));
}

/** Closes every link between two bridges, as a lost network would. */
export async function cut(a: Bridge, b: Bridge): Promise<void> {
  const { links } = a.links as unknown as { links: Set<{ peer: { bridgeId: string }; close(reason: string): void }> };
  for (const link of [...links]) if (link.peer.bridgeId === b.id) link.close('cut');
  await Promise.all([[a, b], [b, a]].map(([end, other]) => end.until(() => end.links.channel(other.id) === null)));
}
