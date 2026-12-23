import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { TRANSFER_FRAME_BYTES, TRANSFER_LOCAL, type TRANSFER_WIRE } from './folder-transfer-protocol.js';
import { LocalApiServer } from './local-api-server.js';
import { PeerControl, PeerTargetError } from './peer-control.js';
import { append, bridge, computer, world, type Computer } from './peer-fixtures.test.js';
import { PEER_FORWARD_PATH } from './peer-forward.js';
import { attachPeerForwarding } from './peer-forward-links.js';
import { startPeerLan } from './peer-lan.js';
import { PeerLinks } from './peer-link.js';
import { createPeerPqIdentity } from './peer-pq-identity.js';
import { trustPeer } from './peer-pq-trust.js';
import { PeerOutbox } from './peer-outbox.js';
import { loadPeerTlsPolicy } from './peer-tls-policy.js';
import { ProjectBoardStore } from './project-board-store.js';
import { deliverDiscussionMail } from './project-discussion-delivery.js';
import { ProjectStorageMoves } from './project-storage-move.js';
import { PEER_RENDEZVOUS_PATH } from './protocol/peer-routing.js';
import { executeSecurePacket } from './security/bridge/execute.js';
import { generateEndpoint } from './security/crypto.js';
import type { VerifiedApplication } from './security/protocol.js';
import { TicketNotificationInbox, deliverTicketNotifications } from './ticket-notifications.js';

/**
 * Three complete bridges of one signed account on real loopback sockets, with forwarding attached as bridge-runtime.ts does. A and B each know only
 * where C listens, and there is no relay to signal through, so C is their only way to each other.
 */

const host = '127.0.0.1';
const MARKER = 'plaintext-the-carrier-must-not-see';
const options = { timeout: 30_000 };

interface TransferStatus { id: string; state: string; error?: string }
type Bridge = Awaited<ReturnType<typeof trio>>['a'];

async function trio(t: TestContext, carries = true) {
  const dir = await mkdtemp(join(tmpdir(), 'ftown-forward-'));
  const started: { api: LocalApiServer; links: PeerLinks }[] = [];
  // Registered before the security services exist, so it also runs before they close.
  t.after(async () => {
    await Promise.all(started.map(({ api }) => api.closeTransfers()));
    for (const { links } of started) links.closeAll();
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
    const security = await bridge(t, w, who, chain);
    const api = new LocalApiServer();
    api.setSecurity(security, { protocolVersion: 1, ownerId: w.root.accountId, bridgeId: who.id, endpoint: security.endpoint,
      relayUserId: w.root.accountId }, async () => null);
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
    started.push({ api, links });
    const board = new ProjectBoardStore(join(dataDir, 'boards'), who.id);
    api.setBoardCommands({ bridgeId: who.id, security, projectBoards: board, ready: () => true, deliverProject: async () => {} });

    const cli = await generateEndpoint(w.root.accountId, 'local-cli');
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
    return { id: who.id, endpoint: security.endpoint.id, member: who.entry, dataDir, security, api, links, lan, control, forwarder, board, transfer, until, tunnels };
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

async function folder(source: string): Promise<number> {
  const marked = Buffer.from(MARKER.repeat(Math.ceil(1024 ** 2 / MARKER.length)));
  const random = randomBytes(2 * 1024 ** 2);
  await mkdir(join(source, 'nested'), { recursive: true });
  await Promise.all([writeFile(join(source, 'marked'), marked), writeFile(join(source, 'nested', 'random'), random), writeFile(join(source, 'nested', 'none'), '')]);
  return marked.length + random.length;
}

async function digest(root: string): Promise<string> {
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort();
  const hash = createHash('sha256');
  for (const file of files) {
    const content = await readFile(file);
    hash.update(JSON.stringify([relative(root, file), content.length])).update(content);
  }
  return hash.digest('hex');
}

/** Starts a copy as both owners' CLIs do; `ended` settles once the sender's own work has ended. */
async function begin(from: Bridge, to: Bridge, source: string, path: string): Promise<{ id: string; ended: Promise<void> }> {
  const { id } = await to.transfer({ action: 'receive', bridge: from.id, path });
  await from.transfer({ action: 'send', bridge: to.id, path: source, id });
  const { outgoing } = (from.api as unknown as { transfers: { outgoing: Map<string, { operation?: Promise<void> }> } }).transfers;
  return { id, ended: outgoing.get(id)?.operation ?? Promise.resolve() };
}

/** `finished` is the sender's result once its own work has ended. */
async function copy(from: Bridge, to: Bridge, source: string, path: string): Promise<{ finished: Promise<TransferStatus> }> {
  const { id, ended } = await begin(from, to, source, path);
  return { finished: ended.then(() => from.transfer({ action: 'status', id })) };
}

async function openLan(a: Bridge, b: Bridge): Promise<void> {
  a.lan.introduce(b.member, { host, port: b.lan.port });
  // The reconnect loop repeats a dial that a busy machine let expire.
  void a.lan.dial(b.member);
  await Promise.all([[a, b], [b, a]].map(([end, other]) => end.until(() => end.links.channel(other.id, true) !== null)));
}

/** Closes every link between two bridges, as a lost network would. */
async function cut(a: Bridge, b: Bridge): Promise<void> {
  const { links } = a.links as unknown as { links: Set<{ peer: { bridgeId: string }; close(reason: string): void }> };
  for (const link of [...links]) if (link.peer.bridgeId === b.id) link.close('cut');
  await Promise.all([[a, b], [b, a]].map(([end, other]) => end.until(() => end.links.channel(other.id) === null)));
}

/** Runs `action` once, before A hands over transfer frame `count`. */
function atFrame(t: TestContext, from: Bridge, count: number, action: () => Promise<void>) {
  const send = from.links.sendBinary.bind(from.links);
  return t.mock.method(from.links, 'sendBinary', async (...args: Parameters<PeerLinks['sendBinary']>) => {
    if (--count === 0) await action();
    return send(...args);
  }).mock;
}

const createProject = (name: string) => ({ action: 'create_project', projectId: randomUUID(), name });
const BOARD = '/api/project-board/mutate_project_board';

test('a request and a folder copy reach a bridge through a third, which carries them without seeing either', options, async t => {
  const { a, b, c, source, destination, inbox, carried, handledByC } = await trio(t);
  const dispatched = t.mock.method(b.api, 'dispatchSecure').mock, handed = t.mock.method(a.links, 'sendBinary').mock;
  const project = createProject(MARKER);
  const answer = await a.control.http(b.id, 'POST', BOARD, project);
  assert.equal(answer.status, 200);
  assert.deepEqual((answer.body as { project: unknown }).project, b.board.read(project.projectId).project);
  assert.equal(b.board.read(project.projectId).project.name, MARKER);
  for (const [end, other] of [[a, b], [b, a]]) {
    assert.deepEqual([end.links.network(other.id), end.links.via(other.id), end.links.protection(other.id)], ['forwarded', c.id, 'pinned-pq-tls']);
  }
  const listed = (await a.control.list()).find(peer => peer.bridgeId === b.id);
  assert.deepEqual([listed?.network, listed?.via], ['forwarded', c.id]);

  const size = await folder(source);
  const { finished } = await copy(a, b, source, destination);
  const status = await finished;
  assert.equal(status.state, 'installed', status.error);
  assert.equal(await digest(destination), await digest(source));
  assert.deepEqual(await readdir(inbox), ['copy']);
  // B authenticated A end to end; the carrier is the principal of nothing but its own setup request.
  const requests = dispatched.calls.map(({ arguments: [{ principal, application }] }) => ({ from: principal.endpoint, route: application.route }))
    .filter(({ from }) => from.kind === 'bridge');
  assert.deepEqual(requests.filter(({ from }) => from.id !== a.endpoint).map(({ from, route }) => [from.id, route.kind === 'http' && route.path]),
    [[c.endpoint, PEER_FORWARD_PATH]]);
  assert.ok(requests.some(({ from, route }) => from.id === a.endpoint && route.kind === 'http' && route.path === BOARD));
  assert.ok(carried() >= size, `${carried()} of ${size} bytes went through C`);
  assert.ok(handed.calls.some(call => call.arguments[1].includes(MARKER)), 'the frames A hands to its link hold the marker in the clear');
  assert.ok(!handledByC().some(frame => frame.includes(MARKER)), 'C handled plaintext');
});

test('a forwarded link admits neither tunnel setup nor an introduction', options, async t => {
  const { a, b, c } = await trio(t);
  assert.equal(await a.control.connectDirect(b.id), true);
  const channel = a.links.channel(b.id)!;
  const setups = t.mock.method(b.forwarder, 'handle').mock, admit = b.security.acceptApplication.bind(b.security);
  const gate = new EventEmitter();
  t.mock.method(b.security, 'acceptApplication', (...args: Parameters<typeof admit>) => {
    const admitted = admit(...args);
    admitted.catch((error: { code?: string }) => gate.emit('refused', error.code));
    return admitted;
  });
  const unanswered: Promise<void>[] = [];
  for (const path of [PEER_FORWARD_PATH, PEER_RENDEZVOUS_PATH]) {
    const refused = once(gate, 'refused');
    // Sealed for the forwarded link itself: A's own guards would never send either there.
    const request = a.control.directHttp(b.id, path as typeof TRANSFER_WIRE, { type: 'open', tunnelId: randomUUID(), to: c.endpoint }, channel);
    unanswered.push(assert.rejects(request, { reason: 'lost' }));
    assert.deepEqual(await Promise.race([refused, request]), ['wrong_context'], path);
  }
  assert.equal(setups.callCount(), 0);
  assert.deepEqual([a.tunnels(), b.tunnels(), c.tunnels()], [1, 1, 1]);
  // B does not answer what it refuses, so the requests end with the link.
  a.links.closeAll();
  await Promise.all(unanswered);
});

test('a LAN link opening during a forwarded copy leaves the copy where it began and serves the next request', options, async t => {
  const { a, b, c, source, destination, carried } = await trio(t);
  const size = await folder(source);
  const arrived = t.mock.method(b.links, 'receiveBinary').mock, dispatched = t.mock.method(b.api, 'dispatchSecure').mock;
  const count = 10;
  let before = 0;
  const handed = atFrame(t, a, count, async () => {
    assert.equal(a.links.network(b.id), 'forwarded');
    before = carried();
    await openLan(a, b);
    assert.deepEqual([a.links.network(b.id), b.links.network(a.id)], ['lan', 'lan']);
  });
  const { finished } = await copy(a, b, source, destination);
  const status = await finished;
  assert.equal(status.state, 'installed', status.error);
  assert.equal(await digest(destination), await digest(source));
  const frames = arrived.calls.filter(call => call.arguments[0] === a.endpoint);
  assert.equal(frames.length, handed.callCount());
  assert.ok(frames.length > count);
  assert.ok(frames.every(call => call.arguments[3] === false), 'a frame of the copy took the LAN link');
  assert.ok(carried() - before >= size - count * TRANSFER_FRAME_BYTES, 'C carried the rest of the copy');

  assert.equal((await a.control.http(b.id, 'POST', BOARD, createProject('Next'))).status, 200);
  assert.equal(dispatched.calls.at(-1)?.arguments[0].envelope.channel, a.links.channel(b.id, true));
  assert.deepEqual([a.tunnels(), b.tunnels(), c.tunnels()], [1, 1, 1], 'the forwarded link was not closed for it');
});

for (const ending of ['shuts down', 'is lost without a goodbye']) {
  test(`a carrier that ${ending} ends the copy, the forwarded link and further requests`, options, async t => {
    const { a, b, c, source, destination, inbox } = await trio(t);
    await folder(source);
    const handed = atFrame(t, a, 10, async () => {
      // Without CLOSE frames, each end learns it only from its own link to C.
      if (ending !== 'shuts down') t.mock.method(c.forwarder, 'close', () => {});
      c.links.closeAll();
      await Promise.all([[a, b], [b, a]].map(([end, other]) => end.until(() => end.links.channel(other.id) === null)));
    });
    const { finished } = await copy(a, b, source, destination);
    const status = await finished;
    assert.equal(status.state, 'failed');
    assert.equal(handed.callCount(), 10, 'no frame follows the lost one');
    assert.deepEqual([a.tunnels(), b.tunnels(), c.tunnels()], [0, 0, 0]);
    await b.api.closeTransfers();
    assert.deepEqual(await readdir(inbox), [], 'neither a destination nor staged data is left');

    await assert.rejects(a.control.http(b.id, 'POST', BOARD, createProject('Late')), (error: unknown) => error instanceof PeerTargetError
      && error.status === 503 && error.message === 'Desk did not answer. No other bridge could forward either; request not sent.');
    assert.equal(a.control.connectionError(b.id), 'Desk did not answer. No other bridge could forward either.');
    assert.deepEqual(b.board.list(), []);
  });
}

test('a bridge with forwarding turned off carries nothing, and the request fails', options, async t => {
  const { a, b, c, handledByC } = await trio(t, false);
  const asked = t.mock.method(c.forwarder, 'handle').mock, accepted = t.mock.method(b.forwarder, 'handle').mock;
  await assert.rejects(a.control.http(b.id, 'POST', BOARD, createProject('Off')), (error: unknown) => error instanceof PeerTargetError
    && error.status === 503 && error.message === 'Desk did not answer. No other bridge could forward either; request not sent.');
  assert.deepEqual(await Promise.all(asked.calls.map(call => call.result)), [{ status: 403 }]);
  assert.equal(accepted.callCount(), 0);
  assert.deepEqual(handledByC(), []);
  assert.deepEqual([a.tunnels(), b.tunnels(), c.tunnels()], [0, 0, 0]);
});

for (const network of ['lan', 'forwarded'] as const) for (const action of ['status', 'cancel', 'discard'] as const) {
  test(`${action} still reaches the recipient when the ${network} link of the copy is lost after verify`, options, async t => {
    const { a, b, source, destination, inbox } = await trio(t);
    await folder(source);
    if (network === 'lan') await openLan(a, b);
    const send = a.control.directHttp.bind(a.control);
    let began: string | null = null;
    t.mock.method(a.control, 'directHttp', async (...args: Parameters<typeof send>) => {
      if ((args[2] as { action?: string }).action !== 'verify') return send(...args);
      began = a.links.channel(b.id);
      assert.equal(a.links.network(b.id), network);
      // Something at the destination keeps the verified copy from being installed, so it is there to cancel.
      if (action !== 'status') await mkdir(destination);
      await send(...args);
      await cut(a, b);
      throw new Error('The answer was lost with the link');
    });
    const { id, ended } = await begin(a, b, source, destination);
    await ended;
    const settled = action === 'status' ? 'installed' : 'retained';
    while ((await b.transfer({ action: 'status', id })).state !== settled) await new Promise<void>(resolve => { setImmediate(resolve); });

    const answer = await a.transfer({ action, id });
    assert.equal(answer.state, action === 'status' ? 'installed' : 'cancelled', answer.error);
    assert.notEqual(a.links.channel(b.id), null);
    assert.notEqual(a.links.channel(b.id), began);
    if (action === 'status') assert.equal(await digest(destination), await digest(source));
    else {
      assert.equal((await b.transfer({ action: 'status', id })).state, 'cancelled');
      assert.deepEqual([await readdir(inbox), await readdir(destination)], [['copy'], []], 'no staged data is left');
    }
  });
}

test('the instruction timer opens no tunnel and syncs once over one that is open', options, async t => {
  const { a, b, c, inbox } = await trio(t);
  const oldHome = process.env.HOME;
  process.env.HOME = inbox;
  await mkdir(join(inbox, '.ftown'));
  await writeFile(join(inbox, '.ftown', 'global.md'), 'Guidance');
  t.after(() => { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome; });
  const sync = () => (a.api as unknown as { syncInstructions(target: string, periodic: boolean): Promise<{ status: number }> }).syncInstructions(b.id, true);
  await assert.rejects(sync(), /Direct bridge link unavailable/);
  assert.deepEqual([a.tunnels(), b.tunnels(), c.tunnels()], [0, 0, 0]);
  assert.equal(await a.control.connectDirect(b.id), true);
  assert.equal((await sync()).status, 200);
  await assert.rejects(sync(), /Not due over this forwarded link/);
});

test('failed forwarding is held back until a link to the peer opens', options, async t => {
  const { a, b, c } = await trio(t, false);
  const asked = t.mock.method(c.forwarder, 'handle').mock, log = t.mock.method(console, 'log', () => {}).mock;
  assert.deepEqual([await a.control.connectDirect(b.id), await a.control.connectDirect(b.id)], [false, false]);
  assert.equal(asked.callCount(), 1);
  assert.deepEqual(log.calls.map(call => call.arguments), [['[Peers] No other bridge could forward to Desk']]);
  await openLan(b, a);
  await cut(a, b);
  // LAN could answer at once again.
  t.mock.method(a.links, 'ensureLan', async () => false);
  assert.equal(await a.control.connectDirect(b.id), false);
  assert.equal(asked.callCount(), 2);
});

/** What one maintenance tick does for work A keeps for B. `prepare` runs while B is in reach, `queue` once it is away. */
interface Delivery { prepare?(): Promise<void>; queue?(): Promise<unknown>; tick(): Promise<unknown>; delivered(): boolean }

const queued: Record<string, (t: TestContext, a: Bridge, b: Bridge, projectId: string, mailed: () => unknown[]) => Delivery> = {
  mail(t, a, b, _projectId, mailed) {
    const outbox = new PeerOutbox(join(a.dataDir, 'outbox.sqlite'), { peers: a.control, rosterCurrent: () => true, notify: async () => true });
    t.after(() => outbox.close());
    return { queue: async () => assert.equal((await outbox.sendMail(b.id, 'boss', { from: 'kid', type: 'result', body: 'Done' } as never)).state, 'queued'),
      tick: () => outbox.flush(), delivered: () => mailed().length === 1 };
  },
  'ticket notice'(_t, a, b, projectId) {
    const inbox = new TicketNotificationInbox(join(b.dataDir, 'tickets.sqlite'), b.id);
    b.api.setTicketInbox(inbox);
    const deliver = (periodic: boolean) => deliverTicketNotifications(a.board, {} as TicketNotificationInbox, a.id, a.control, projectId, periodic);
    return { async queue() {
      a.board.mutate({ projectId, bridgeId: a.id, action: 'create_ticket', ticketId: randomUUID(), title: 'Inspect', assignee: { kind: 'bridge', bridgeId: b.id } });
      await deliver(false);
    }, tick: () => deliver(true), delivered: () => inbox.list(0, 10).notifications.length === 1 && a.board.pendingNotifications(projectId).length === 0 };
  },
  'discussion notice'(_t, a, b, projectId, mailed) {
    const deliver = (periodic: boolean) => deliverDiscussionMail(a.board, projectId, a.id, a.control, async () => null, async () => ({ ok: true }), periodic);
    return { async queue() {
      const threadId = randomUUID(), user = { name: 'User' };
      a.board.discussion(projectId, { action: 'create_thread', channelId: 'general', threadId, title: 'Builds', postId: randomUUID(), text: 'Who?' }, user, true);
      a.board.discussion(projectId, { action: 'reply', threadId, postId: randomUUID(), text: 'You?', mentions: [{ bridgeId: b.id, sessionId: 'boss' }] }, user, true);
      await deliver(false);
    }, tick: () => deliver(true), delivered: () => mailed().length === 1 && a.board.pendingDiscussionMail(projectId).length === 0 };
  },
  'project move'(t, a, b, projectId) {
    const moves = new ProjectStorageMoves(join(a.dataDir, 'boards'), a.id, a.board, a.control);
    b.api.setBoardCommands({ bridgeId: b.id, security: b.security, projectBoards: b.board, ready: () => true, deliverProject: async () => {},
      storageMoves: new ProjectStorageMoves(join(b.dataDir, 'boards'), b.id, b.board, b.control) });
    return { async prepare() {
      const send = a.control.directHttp.bind(a.control);
      const lost = t.mock.method(a.control, 'directHttp', async (...args: Parameters<typeof send>) => {
        if ((args[2] as { action?: string }).action !== 'commit') return send(...args);
        await send(...args);
        await cut(a, b);
        throw new Error('The answer was lost with the link');
      });
      await assert.rejects(moves.move(projectId, b.id), /answer was lost/);
      lost.mock.restore();
    }, async tick() {
      moves.recover(projectId);
      await Promise.resolve();
      await (moves as unknown as { sending: Map<string, { promise: Promise<unknown> }> }).sending.get(projectId)?.promise.catch(() => undefined);
    }, delivered: () => a.board.list().length === 0 && b.board.list().length === 1 };
  },
};

for (const [name, deliver] of Object.entries(queued)) {
  test(`a queued ${name} reaches a bridge that was away through a third one, with no request from a user`, options, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.method(console, 'log', () => {});
    const { a, b, c } = await trio(t);
    const mailed: unknown[] = [], dispatch = b.api.dispatchSecure.bind(b.api);
    t.mock.method(b.api, 'dispatchSecure', async (message: VerifiedApplication) => {
      const { route } = message.application;
      if (route.kind !== 'http' || !route.path.endsWith('/inbox')) return dispatch(message);
      mailed.push(message.application.data);
      return { status: 201, body: { id: 'stored' } };
    });
    const projectId = randomUUID();
    a.board.mutate({ projectId, bridgeId: a.id, action: 'create_project', name: 'Demo' });
    const work = deliver(t, a, b, projectId, () => mailed);
    const asked = t.mock.method(c.forwarder, 'handle');
    await work.tick();
    assert.deepEqual([asked.mock.callCount(), a.tunnels()], [0, 0], 'nothing queued: no tunnel');
    asked.mock.restore();

    await work.prepare?.();
    const away = t.mock.method(c.forwarder, 'handle', async () => ({ status: 503 as const }));
    await work.queue?.();
    await work.tick();
    await work.tick();
    assert.equal(away.mock.callCount(), 1, 'the backoff applies');
    assert.equal(work.delivered(), false);
    away.mock.restore();
    t.mock.timers.setTime(Date.now() + 60_000);
    await work.tick();
    assert.equal(work.delivered(), true);
    assert.equal(a.links.network(b.id), 'forwarded');
  });
}
