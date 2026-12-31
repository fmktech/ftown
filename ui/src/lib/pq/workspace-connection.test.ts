// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { INVITATION_WAIT_MS, openDeviceSession, openPair, refreshDeviceRoster, rosterArrived, rosterAwaited } from './workspace-connection';
import { BrokerCooldownError } from '../../../../bridge/src/workspace/pq/broker-gate';
import { RelayAuthorizationError, RelayUnavailableError } from '../../../../bridge/src/workspace/pq/relay-client';
import type { StoredDevice } from './device-store';
import { ML_DSA_87_PUBLIC_BYTES, ML_DSA_87_SPKI_PREFIX } from '../../../../bridge/src/workspace/pq/ledger-core';

const connectSession = vi.hoisted(() => vi.fn());
const begin = vi.hoisted(() => vi.fn((_tls: unknown, pins: unknown) => ({ first: new Uint8Array([1, 2, 3]), pins, engine: {}, end: vi.fn() })));
const openStream = vi.hoisted(() => vi.fn(async (_first?: Uint8Array) => ({})));
const accept = vi.hoisted(() => vi.fn());
const acceptStored = vi.hoisted(() => vi.fn());
const receive = vi.hoisted(() => vi.fn());
const receiveEcho = vi.hoisted(() => vi.fn());
const relayClosed = vi.hoisted(() => vi.fn());
const publications: ((data: unknown) => void)[] = [];
const relayPeers: string[] = [];
const relayFailure = vi.fn<(peer: string) => Error | undefined>();
const relayReady = vi.fn<() => Promise<void> | undefined>();
/** The socket to the relay. */
const relayOpen = vi.fn<() => Promise<void> | undefined>();
const local = vi.hoisted(() => ({ way: null as unknown, dials: [] as number[], webSilent: false, suspected: 0 }));
vi.mock('./web-reach', () => ({ askWeb: async () => {}, suspectOutage: () => { local.suspected++; }, webSilent: () => local.webSilent }));
vi.mock('./local-dial', () => ({ localWay: () => local.way, noteLocalTry() {}, dialLocal: async () => { local.dials.push(Date.now()); return { kind: 'direct', close() {} }; } }));
const early = vi.hoisted(() => ({ next: undefined as undefined | { drop(): void }, asked: 0 }));
const dials: string[] = [];
vi.mock('./early-socket', () => ({ earlySocket: () => { early.asked++; const socket = early.next; early.next = undefined; return socket; } }));
vi.mock('./wasm', () => ({ loadPageWasm: async () => ({}) }));
vi.mock('./device-signer', () => ({ deviceSigner: () => ({ memberId: 'browser', sign: async () => new Uint8Array() }) }));
vi.mock('../../../../bridge/src/workspace/pq/relay-identity', () => ({ relayAddress: (_wasm: unknown, _workspace: string, id: string) => id, inviteRelayId: (id: string) => id, inviteRelaySecret: () => 'secret' }));
vi.mock('../../../../bridge/src/workspace/pq/session-client', () => ({ connectBrowserSession: connectSession, connectPairingSession: connectSession,
  beginTls: begin }));
vi.mock('../../../../bridge/src/workspace/pq/relay-client', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../bridge/src/workspace/pq/relay-client')>(),
  RelayClient: class {
    async connected() { await relayOpen(); }
    constructor(readonly options: { peers: string[] }) { dials.push(options.peers[0]); }
    async connect() {
      const [peer] = this.options.peers;
      relayPeers.push(peer);
      await relayReady();
      const failure = relayFailure(peer);
      if (failure) throw failure;
      return [{ ready: async () => {}, onPublication(listener: (data: unknown) => void) { publications.push(listener); } }];
    }
    close() {}
  },
}));
vi.mock('../../../../bridge/src/workspace/pq/relay-stream', () => ({
  RelayStreamMux: class { receive = receive; receiveEcho = receiveEcho; openWhenReady = openStream; close() { relayClosed(); } },
  relayCarrier: () => ({}),
}));
vi.mock('./ledger-store', () => ({
  loadRoster: async () => cached, acceptRosterUpdate: accept, acceptStoredRoster: acceptStored, RosterQuarantinedError: class extends Error {},
}));

const publicKey = Buffer.concat([ML_DSA_87_SPKI_PREFIX, new Uint8Array(ML_DSA_87_PUBLIC_BYTES)]).toString('base64url');
const bridge = (id: string) => ({ id, role: 'bridge', publicKey, certFingerprint: 'AB'.repeat(32),
  rendezvousGrantDigest: id, endpoint: { publicKey } });
const cached = { workspaceId: 'workspace', generation: 1, revision: 2, head: 'head', writerId: 'writer', rendezvousNamespace: 'namespace',
  members: [bridge('replica'), bridge('writer'), { role: 'pq-browser', id: 'browser', publicKey, account: 'account' }],
  browserDevices: { origin: location.origin }, leaseUntil: Date.now() + 60_000 };

it('uses a reachable replica and publishes its verified roster without presenting the saved unlock receipt', async () => {
  relayPeers.length = 0;
  relayFailure.mockImplementation(peer => peer === 'writer' ? new Error('Offline') : undefined);
  const session = { view: { generation: 1, revision: 3, head: 'next' }, fetchRoster: vi.fn(async () => 'signed bundle'), unlock: vi.fn(),
    unlockState: { unlocked: false }, resumeUnlock: vi.fn(), close: vi.fn() };
  connectSession.mockResolvedValue(session);
  const next = { ...cached, members: [...cached.members, bridge('mac-studio')], revision: 3, head: 'next', leaseUntil: Date.now() + 60_000 };
  accept.mockResolvedValue({ snapshot: next, unlockReceipt: { body: { member: 'browser', account: 'account' } } });
  const publish = vi.fn();
  const device = { workspaceId: 'workspace', publicKey, account: { id: 'account' }, endpoint: { endpoint: { id: 'browser' } } } as StoredDevice;
  expect(await refreshDeviceRoster(device, new AbortController().signal, publish)).toBe(true);
  expect(relayPeers).toEqual(['writer', 'replica']);
  expect(accept).toHaveBeenCalledWith('workspace', 'signed bundle', expect.anything());
  expect(publish).toHaveBeenCalledWith(next, 'replica');
  expect(session.unlock).not.toHaveBeenCalled();
  expect(session.resumeUnlock).not.toHaveBeenCalled();
  expect(session.close).toHaveBeenCalledOnce();
  // The bridge's frames are answered; everything else on the channel only counts as an echo.
  const answer = { d: 1 }, echo = { d: 0 };
  publications.at(-1)!(answer);
  publications.at(-1)!(echo);
  expect(receive.mock.calls).toEqual([[answer]]);
  expect(receiveEcho.mock.calls).toEqual([[echo]]);
});

it('says when none of the computers answers', async () => {
  relayFailure.mockImplementation(() => new Error('Offline'));
  const publish = vi.fn();
  const device = { workspaceId: 'workspace', publicKey, account: { id: 'account' }, endpoint: { endpoint: { id: 'browser' } } } as StoredDevice;
  expect(await refreshDeviceRoster(device, new AbortController().signal, publish)).toBe(false);
  expect(publish).not.toHaveBeenCalled();
});

it('automatically opens the writer after its new browser grant becomes available', async () => {
  vi.useFakeTimers();
  try {
    relayPeers.length = 0;
    relayFailure.mockReset()
      .mockImplementation(peer => peer === 'replica' ? new RelayAuthorizationError(401) : undefined)
      .mockReturnValueOnce(new RelayAuthorizationError(401));
    connectSession.mockResolvedValue({ view: { generation: 1, revision: 3, head: 'next' }, fetchRoster: async () => 'signed bundle', close() {} });
    const next = { ...cached, revision: 3, head: 'next', leaseUntil: Date.now() + 60_000 };
    accept.mockResolvedValue({ snapshot: next });
    const publish = vi.fn();
    const device = { workspaceId: 'workspace', publicKey, account: { id: 'account' }, endpoint: { endpoint: { id: 'browser' } } } as StoredDevice;
    const refresh = refreshDeviceRoster(device, new AbortController().signal, publish);
    await vi.advanceTimersByTimeAsync(750);
    await refresh;
    expect(publish).toHaveBeenCalledExactlyOnceWith(next, 'writer');
    expect(relayPeers).toEqual(['writer', 'writer']);
  } finally { vi.useRealTimers(); }
});

const enrolled = { workspaceId: 'workspace', publicKey, account: { id: 'account' }, endpoint: { endpoint: { id: 'browser' } } } as StoredDevice;
function opening(stored: unknown) {
  relayFailure.mockReset();
  accept.mockReset(); acceptStored.mockReset().mockResolvedValue(stored);
  const session = { view: { generation: 1, revision: 2, head: 'head' }, fetchRoster: vi.fn(async () => 'signed bundle'),
    unlockState: { unlocked: true }, close: vi.fn() };
  connectSession.mockResolvedValue(session);
  return { session, open: () => openDeviceSession(enrolled, cached.members[1] as never, new AbortController().signal) };
}

it.each([['its own frame, given back by the relay', { d: 0 }], ['a frame of the computer', { d: 1 }]])('knows when the relay last brought something: %s', async (_name, frame) => {
  vi.useFakeTimers();
  try {
    const opened = await opening({ snapshot: { ...cached, head: 'head' } }).open(), from = opened.lineHeardAt!();
    vi.setSystemTime(Date.now() + 5_000); expect(opened.lineHeardAt!()).toBe(from);
    publications.at(-1)!(frame); expect(opened.lineHeardAt!()).toBe(from + 5_000);
  } finally { vi.useRealTimers(); }
});

it('opens a session without downloading a roster the browser already has', async () => {
  const { session, open } = opening({ snapshot: { ...cached, head: 'head' } });
  expect((await open()).session).toBe(session);
  expect(acceptStored).toHaveBeenCalledWith('workspace', session.view, expect.anything());
  expect(session.fetchRoster).not.toHaveBeenCalled();
});

it('the encryption begins with the question for a stream, goes on in the session, and is freed when the stream is refused', async () => {
  const { open } = opening({ snapshot: { ...cached, head: 'head' } });
  begin.mockClear(); openStream.mockClear(); connectSession.mockClear();
  await open();
  expect(begin).toHaveBeenCalledTimes(1);
  const begun = begin.mock.results[0].value, options = connectSession.mock.calls[0][0];
  expect(openStream.mock.calls).toEqual([[begun.first]]);
  expect(openStream.mock.calls[0][0]).toBe(begun.first);
  expect(options.begun).toBe(begun);
  expect(begun.pins).toEqual({ spki: options.bridge.spki, certSha256: options.bridge.certSha256 });
  expect(begun.end).not.toHaveBeenCalled();
  connectSession.mockClear();
  openStream.mockRejectedValueOnce(new Error('refused'));
  await expect(open()).rejects.toThrow('refused');
  expect(begin.mock.results[1].value.end).toHaveBeenCalledTimes(1);
  expect(connectSession).not.toHaveBeenCalled();
});

it('downloads the roster when the stored one does not do', async () => {
  const { session, open } = opening(null);
  accept.mockResolvedValue({ snapshot: { ...cached, head: 'head' } });
  await open();
  expect(session.fetchRoster).toHaveBeenCalledOnce();
  expect(accept).toHaveBeenCalledWith('workspace', 'signed bundle', expect.anything());
});

it('checks device, computer and lease of a stored roster as it does for a downloaded one', async () => {
  const [replica, , browser] = cached.members;
  for (const [snapshot, message] of [
    [{ ...cached, head: 'head', members: [cached.members[1]] }, 'This workspace enrollment is no longer active'],
    [{ ...cached, head: 'head', members: [replica, browser] }, 'The enrollment of the selected computer is no longer active'],
    [{ ...cached, head: 'head', leaseUntil: Date.now() - 1 }, 'The selected computer needs a current workspace roster'],
  ] as const) {
    const { session, open } = opening({ snapshot });
    await expect(open()).rejects.toThrow(message);
    expect(session.fetchRoster).not.toHaveBeenCalled();
  }
});

const HOUR = 3_600_000;
const REVISIONS: Record<string, number> = { head: 2, next: 3, later: 4 };
/** What each computer names in its greeting. `null`: it does not greet. */
function computers(greetings: Record<string, { head?: string; lease?: number } | null>, stored = { head: 'head', lease: 20 * HOUR }) {
  relayPeers.length = 0; relayFailure.mockReset(); connectSession.mockReset();
  const now = Date.now(), log: string[] = [];
  const snapshot = (head: string, lease: number) => ({ ...cached, revision: REVISIONS[head], head, leaseUntil: now + lease });
  const unlockReceipt = { body: { member: 'browser', account: 'account' } };
  const sessions = new Map<string, { close: ReturnType<typeof vi.fn> }>();
  acceptStored.mockReset().mockImplementation(async (_id, view) => view.head === stored.head
    ? { snapshot: snapshot(stored.head, stored.lease), unlockReceipt } : null);
  accept.mockReset().mockImplementation(async (_id, bundle) => { log.push('stored ' + bundle.head); return { snapshot: snapshot(bundle.head, bundle.lease), unlockReceipt }; });
  connectSession.mockImplementation(async ({ bridge }: { bridge: { memberId: string } }) => {
    const id = bridge.memberId, greeting = greetings[id];
    // The session ends with the relay it runs over.
    if (!greeting) return new Promise((_, reject) => { relayClosed.mockImplementationOnce(() => reject(new Error('Carrier closed'))); });
    const { head = 'head', lease = 20 * HOUR } = greeting;
    log.push('greeted by ' + id);
    const session = { view: { generation: 1, revision: REVISIONS[head], head, leaseUntil: now + lease }, unlockState: { unlocked: false }, unlock: vi.fn(), close: vi.fn(),
      fetchRoster: vi.fn(async () => { log.push('roster from ' + id); return { head, lease }; }),
      resumeUnlock: vi.fn(async () => { log.push('unlock to ' + id); }) };
    sessions.set(id, session);
    return session;
  });
  return { log, sessions };
}
it('fetches no roster when the writer names the stored one with the same lease', async () => {
  const { log } = computers({ writer: {} }), publish = vi.fn();
  expect(await refreshDeviceRoster(enrolled, new AbortController().signal, publish)).toBe(true);
  expect(log).toEqual(['greeted by writer']);
  expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ head: 'head' }), 'writer');
});

it('fetches it for a newer lease, or another head', async () => {
  for (const greeting of [{ lease: 21 * HOUR }, { head: 'next' }]) {
    const { log } = computers({ writer: greeting });
    await refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn());
    expect(log).toEqual(['greeted by writer', 'roster from writer', 'stored ' + (greeting.head ?? 'head')]);
  }
});

it('goes on asking when a computer that is not the writer knows nothing new', async () => {
  // The writer is silent. Two others are left: one that lags behind, and one that knows more.
  cached.members.push(bridge('third'));
  try {
    const { log } = computers({ replica: {}, third: { head: 'next' } });
    relayFailure.mockImplementation(peer => peer === 'writer' ? new Error('Offline') : undefined);
    expect(await refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn())).toBe(true);
    expect(log).toEqual(['greeted by replica', 'greeted by third', 'roster from third', 'stored next']);
  } finally { cached.members.pop(); }
});

it('enters over the connection that asked for the roster, and leaves a later renewal of the lease for afterwards', async () => {
  const { log, sessions } = computers({ writer: { lease: 21 * HOUR } }), enter = vi.fn(() => true);
  await refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn(), enter);
  expect(log).toEqual(['greeted by writer', 'unlock to writer']);
  expect(relayPeers).toEqual(['writer']);
  expect(enter).toHaveBeenCalledExactlyOnceWith('writer', expect.objectContaining({ connection: expect.objectContaining({ session: sessions.get('writer') }) }));
  expect(sessions.get('writer')!.close).not.toHaveBeenCalled();
});

it('fetches the roster first when the stored lease is about to end', async () => {
  const { log } = computers({ writer: { lease: 21 * HOUR } }, { head: 'head', lease: 5 * 60_000 });
  await refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn(), () => true);
  expect(log).toEqual(['greeted by writer', 'roster from writer', 'stored head', 'unlock to writer']);
});

it('asks the next computer when the writer has not greeted for twelve seconds, and not before', async () => {
  vi.useFakeTimers();
  try {
    const { log } = computers({ replica: {} }), entered: string[] = [];
    const refresh = refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn(), id => { entered.push(id); return true; });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(log).toEqual([]);
    expect(relayPeers).toEqual(['writer']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await refresh).toBe(true);
    expect(entered).toEqual(['replica']);
  } finally { vi.useRealTimers(); }
});

/** The writer names a newer roster, and the connection ends before it is here. */
async function interrupted(others: Record<string, { head?: string }>) {
  const lab = computers({ writer: { head: 'next' }, ...others }), greet = connectSession.getMockImplementation()!, line = { broken: true };
  connectSession.mockImplementation(async (options: { bridge: { memberId: string } }) => {
    const session = await greet(options), fetchRoster = session.fetchRoster;
    if (options.bridge.memberId === 'writer') session.fetchRoster = async () => { if (line.broken) throw new Error('line broke'); return fetchRoster(); };
    return session;
  });
  const entered: string[] = [], loading = vi.fn();
  const refresh = () => refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn(), id => { entered.push(id); return true; }, loading);
  return { ...lab, line, entered, loading, refresh };
}

it.each([
  ['Session refused: unknown', undefined, 'refused'], ['Session refused: unknown', {}, true], ['Session refused: expired', undefined, false], ['Carrier closed', undefined, false],
] as const)('tells a refusal from silence: "%s" from the writer, the other computer %o', async (message, replica, result) => {
  computers(replica ? { replica } : {});
  const greet = connectSession.getMockImplementation()!;
  connectSession.mockImplementation(async (options: { bridge: { memberId: string } }) => { if (options.bridge.memberId === 'writer') throw new Error(message); return greet(options); });
  relayFailure.mockImplementation(peer => peer === 'replica' && !replica ? new Error('Offline') : undefined);
  expect(await refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn())).toBe(result);
});

it('loads a newer list of computers before any computer is opened', async () => {
  const { log, line, entered, loading, refresh } = await interrupted({ replica: {} });
  expect(await refresh()).toBe(false);
  expect(log).toEqual(['greeted by writer', 'greeted by replica']);
  expect(entered).toEqual([]);
  expect(loading).toHaveBeenCalled();
  // It holds for the next try too, when the writer is silent, and for a computer picked by hand.
  relayFailure.mockImplementation(peer => peer === 'writer' ? new Error('Offline') : undefined);
  expect(await refresh()).toBe(false);
  await expect(openDeviceSession(enrolled, cached.members[0] as never, new AbortController().signal)).rejects.toThrow('A newer list of your computers is still being loaded.');
  expect(log.filter(entry => entry.startsWith('unlock'))).toEqual([]);
  expect(rosterAwaited('workspace')).toBe(true);
  relayFailure.mockReset(); line.broken = false;
  expect(await refresh()).toBe(true);
  expect(entered).toEqual(['writer']);
  expect(rosterAwaited('workspace')).toBe(false);
});

it.each(['next', 'later'])('takes the newer list from any computer that has it (%s)', async head => {
  const { log, entered, refresh } = await interrupted({ replica: { head } });
  expect(await refresh()).toBe(true);
  expect(log).toEqual(['greeted by writer', 'greeted by replica', 'roster from replica', 'stored ' + head, 'unlock to replica']);
  expect(entered).toEqual(['replica']);
  expect(rosterAwaited('workspace')).toBe(false);
});

it('waits for no list when the writer is silent or knows less than this device', async () => {
  const { log } = computers({ replica: {} }), entered: string[] = [], loading = vi.fn();
  relayFailure.mockImplementation(peer => peer === 'writer' ? new Error('Offline') : undefined);
  const enter = (id: string) => { entered.push(id); return true; };
  expect(await refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn(), enter, loading)).toBe(true);
  expect(entered).toEqual(['replica']);
  REVISIONS.older = 1;
  computers({ writer: { head: 'older' }, replica: {} });
  accept.mockRejectedValue(new Error('older than the stored one'));
  expect(await refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn(), enter, loading)).toBe(true);
  expect(entered).toEqual(['replica', 'replica']);
  expect(loading).not.toHaveBeenCalled(); expect(log).toEqual(['greeted by replica', 'unlock to replica']);
});

it('goes by the last word of the writer, and by any list that has arrived', async () => {
  const { entered, refresh } = await interrupted({ replica: {} });
  expect(await refresh()).toBe(false); expect(rosterAwaited('workspace')).toBe(true);
  // The writer now names the list this device has.
  computers({ writer: {}, replica: {} });
  expect(await refresh()).toBe(true); expect(entered).toEqual(['writer']); expect(rosterAwaited('workspace')).toBe(false);

  // Another computer is the writer meanwhile.
  expect(await (await interrupted({ replica: {} })).refresh()).toBe(false);
  cached.writerId = 'replica';
  try { computers({ replica: {} }); expect(await refresh()).toBe(true); expect(entered).toEqual(['writer', 'replica']); expect(rosterAwaited('workspace')).toBe(false); }
  finally { cached.writerId = 'writer'; }

  expect(await (await interrupted({ replica: {} })).refresh()).toBe(false);
  rosterArrived({ ...cached, workspaceId: 'another', revision: 3, head: 'next' } as never); expect(rosterAwaited('workspace')).toBe(true);
  rosterArrived(cached as never); expect(rosterAwaited('workspace')).toBe(true);
  rosterArrived({ ...cached, revision: 3, head: 'next' } as never); expect(rosterAwaited('workspace')).toBe(false);
});

it('goes on as before when only another computer has named a newer list and the writer is silent', async () => {
  cached.members.push(bridge('third'));
  try {
    const { log, entered, refresh } = await interrupted({ replica: { head: 'next' }, third: {} });
    accept.mockRejectedValue(new Error('line broke'));
    relayFailure.mockImplementation(peer => peer === 'writer' ? new Error('Offline') : undefined);
    expect(await refresh()).toBe(true);
    expect(log).toEqual(['greeted by replica', 'roster from replica', 'greeted by third', 'unlock to third']);
    expect(entered).toEqual(['third']);
  } finally { cached.members.pop(); }
});

it('lets a roster take longer than the greeting may', async () => {
  vi.useFakeTimers();
  try {
    const { log } = computers({ writer: { head: 'next' }, replica: {} }), greet = connectSession.getMockImplementation()!;
    connectSession.mockImplementation(async (options: unknown) => {
      const session = await greet(options), fetchRoster = session.fetchRoster;
      session.fetchRoster = async () => { await new Promise(resolve => setTimeout(resolve, 30_000)); return fetchRoster(); };
      return session;
    });
    const refresh = refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn(), () => true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await refresh).toBe(true);
    expect(log).toEqual(['greeted by writer', 'roster from writer', 'stored next', 'unlock to writer']);
  } finally { vi.useRealTimers(); }
});

it('keeps an entered session when the refresh that opened it ends, and closes one that nobody takes', async () => {
  for (const wanted of [true, false]) {
    const { sessions } = computers({ writer: {} }), refresh = new AbortController();
    let opened: { controller: AbortController } | undefined;
    await refreshDeviceRoster(enrolled, refresh.signal, vi.fn(), (_id, session) => { opened = session; return wanted; });
    refresh.abort();
    expect(opened!.controller.signal.aborted).toBe(false);
    expect(sessions.get('writer')!.close).toHaveBeenCalledTimes(wanted ? 0 : 1);
  }
});

it('still enters, by a new connection, when the computer does not accept the stored unlock', async () => {
  const { sessions } = computers({ writer: {} }), greet = connectSession.getMockImplementation()!;
  connectSession.mockImplementation(async (options: unknown) => Object.assign(await greet(options), { resumeUnlock: async () => { throw new Error('refused'); } }));
  const enter = vi.fn(() => true);
  expect(await refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn(), enter)).toBe(true);
  expect(enter).toHaveBeenCalledExactlyOnceWith('writer', undefined);
  expect(sessions.get('writer')!.close).toHaveBeenCalled();
});

const invitation = (minutes: number) => ({ workspaceId: 'workspace', namespace: 'namespace', inviteId: 'invite', secret: 'secret', writerId: 'writer',
  writerKeyDigest: Buffer.alloc(32).toString('base64url'), expiresAt: Date.now() + minutes * 60_000 }) as unknown as Parameters<typeof openPair>[0];

it('waits a minute for the server to learn of a new invitation, and says so', async () => {
  vi.useFakeTimers();
  try {
    const known = Date.now() + 61_000, waiting = vi.fn();
    relayFailure.mockReset().mockImplementation(() => Date.now() < known ? new RelayAuthorizationError(401) : undefined);
    connectSession.mockResolvedValue({ close() {} });
    const opened = openPair(invitation(10), new AbortController().signal, waiting);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(waiting).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(65_000);
    await expect(opened).resolves.toBeTruthy();
    expect(waiting.mock.calls.at(-1)).toEqual([false]);
    expect(waiting.mock.calls.slice(0, -1).every(([value]) => value === true)).toBe(true);
  } finally { vi.useRealTimers(); }
});

it('gives up on an invitation that stays unknown, and earlier if it expires or nobody is told', async () => {
  vi.useFakeTimers();
  try {
    relayFailure.mockReset().mockReturnValue(new RelayAuthorizationError(401));
    const lasted = async (minutes: number, waiting?: () => void) => {
      const started = Date.now();
      const ended = openPair(invitation(minutes), new AbortController().signal, waiting).catch((error: Error) => [error.message, Date.now() - started] as const);
      await vi.advanceTimersByTimeAsync(2 * INVITATION_WAIT_MS);
      const [message, ms] = await ended as readonly [string, number];
      expect(message).toMatch(/The server does not know this invitation/);
      return ms;
    };
    const full = await lasted(10, () => {});
    expect(full).toBeGreaterThanOrEqual(INVITATION_WAIT_MS);
    expect(full).toBeLessThanOrEqual(INVITATION_WAIT_MS + 5_000);
    expect(await lasted(0.5, () => {})).toBeLessThanOrEqual(35_000);
    expect(await lasted(10)).toBeLessThan(10_000);
  } finally { vi.useRealTimers(); }
});

it('goes on waiting while the server takes no requests, but only if someone is told', async () => {
  vi.useFakeTimers();
  try {
    const refusals = [new RelayAuthorizationError(401), new RelayUnavailableError(429), new BrokerCooldownError(Date.now() + 20_000), new RelayUnavailableError(503)];
    relayFailure.mockReset().mockImplementation(() => refusals.shift());
    connectSession.mockResolvedValue({ close() {} });
    const opened = openPair(invitation(10), new AbortController().signal, () => {});
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(opened).resolves.toBeTruthy();
    relayFailure.mockReset().mockReturnValue(new RelayUnavailableError(429));
    await expect(openPair(invitation(10), new AbortController().signal)).rejects.toThrow('unavailable (429)');
    // Any other fault ends the attempt at once.
    relayFailure.mockReset().mockReturnValue(new Error('broken'));
    await expect(openPair(invitation(10), new AbortController().signal, () => {})).rejects.toThrow('broken');
  } finally { vi.useRealTimers(); }
});

it('the local way waits for the relay a moment; once refused, it waits until the relay has failed', async () => {
  vi.useFakeTimers(); vi.stubGlobal('RTCPeerConnection', class {});
  const device = { workspaceId: 'workspace', publicKey, account: { id: 'account' }, endpoint: { endpoint: { id: 'browser' } } } as StoredDevice;
  const session = (onClose = (_: unknown) => {}) => ({ view: { generation: 1, revision: 2, head: 'head', leaseUntil: cached.leaseUntil }, unlockState: { unlocked: true }, onClose, close: vi.fn(), fetchRoster: vi.fn() });
  acceptStored.mockResolvedValue({ snapshot: cached }); relayFailure.mockReset(); local.way = {}; local.dials = [];
  const refuse = async ({ carrier, device: { sign } }: { carrier: { kind?: string }; device: { sign?: (m: Uint8Array) => Promise<Uint8Array> } }) => {
    if (carrier.kind !== 'direct') return session();
    await sign!(new Uint8Array()).catch(() => {}); throw new Error('Session refused: unknown');
  };
  const attempt = async (relay: Promise<void>) => { relayReady.mockReturnValueOnce(relay); const started = Date.now(); local.dials = []; const link = openDeviceSession(device, cached.members[0] as never, new AbortController().signal);
    link.catch(() => {}); return { link, started }; };
  try {
    // A quick relay: the computer is not even asked over the own network.
    connectSession.mockImplementation(refuse);
    let one = await attempt(new Promise(resolve => { setTimeout(resolve, 1_000); }));
    await vi.advanceTimersByTimeAsync(5_000); expect((await one.link).local).toBe(false); expect(local.dials).toEqual([]);
    // A slow one: the local way is tried and refused, and the relay gets its turn in the same attempt.
    one = await attempt(new Promise(resolve => { setTimeout(resolve, 3_000); }));
    await vi.advanceTimersByTimeAsync(5_000); expect((await one.link).local).toBe(false); expect(local.dials.map(at => at - one.started)).toEqual([1_500]);
    // The next attempt leaves the first turn to the relay, however slow it is.
    one = await attempt(new Promise(resolve => { setTimeout(resolve, 9_000); }));
    await vi.advanceTimersByTimeAsync(10_000); expect((await one.link).local).toBe(false); expect(local.dials).toEqual([]);
    // But without a relay the local way is still there.
    connectSession.mockImplementation(async () => session());
    one = await attempt(new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('no internet')), 2_000); }));
    await vi.advanceTimersByTimeAsync(3_000); expect((await one.link).local).toBe(true); expect(local.dials.map(at => at - one.started)).toEqual([2_000]);
    // Nor does it wait for a socket that opens only after half a minute.
    relayOpen.mockReturnValueOnce(new Promise(() => {}));
    one = await attempt(Promise.resolve());
    await vi.advanceTimersByTimeAsync(11_000); expect((await one.link).local).toBe(true); expect(local.dials.map(at => at - one.started)).toEqual([10_000]);
  } finally { relayOpen.mockReset(); local.way = null; vi.useRealTimers(); vi.unstubAllGlobals(); connectSession.mockReset(); acceptStored.mockReset(); relayReady.mockReset(); }
});

it('a local connection that broke within 30 s leaves the first turn to the relay; one that lasted, or that the page ended, does not', async () => {
  vi.useFakeTimers(); vi.stubGlobal('RTCPeerConnection', class {});
  const device = { workspaceId: 'workspace', publicKey, account: { id: 'account' }, endpoint: { endpoint: { id: 'browser' } } } as StoredDevice;
  const leaseUntil = Date.now() + 3_600_000; // the clock runs for minutes here
  acceptStored.mockResolvedValue({ snapshot: { ...cached, leaseUntil } }); relayFailure.mockReset(); local.way = {};
  let closed: (error?: Error) => void = () => {};
  connectSession.mockImplementation(async () => ({ view: { generation: 1, revision: 2, head: 'head', leaseUntil }, unlockState: { unlocked: true },
    onClose(listener: typeof closed) { closed = listener; }, close: vi.fn(), fetchRoster: vi.fn() }));
  // The relay gives up after 8 s, so the local way always connects; the question is when it is dialled.
  const dialledAfter = async () => {
    relayReady.mockReturnValueOnce(new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('no answer')), 8_000); }));
    local.dials = []; const started = Date.now(), link = openDeviceSession(device, cached.members[0] as never, new AbortController().signal);
    link.catch(() => {});
    await vi.advanceTimersByTimeAsync(9_000); expect((await link).local).toBe(true);
    return local.dials.map(at => at - started);
  };
  try {
    await vi.advanceTimersByTimeAsync(120_000); // nothing left of the tests before
    expect(await dialledAfter()).toEqual([1_500]);
    await vi.advanceTimersByTimeAsync(10_000); closed(); // the page ended it
    expect(await dialledAfter()).toEqual([1_500]);
    await vi.advanceTimersByTimeAsync(31_000); closed(new Error('broken')); // it had lasted
    expect(await dialledAfter()).toEqual([1_500]);
    await vi.advanceTimersByTimeAsync(10_000); closed(new Error('broken'));
    expect(await dialledAfter()).toEqual([8_000]);
    local.webSilent = true; // no internet: there is no relay to wait for
    expect(await dialledAfter()).toEqual([1_500]);
    local.webSilent = false; await vi.advanceTimersByTimeAsync(60_000);
    expect(await dialledAfter()).toEqual([1_500]);
  } finally { local.way = null; local.webSilent = false; vi.useRealTimers(); vi.unstubAllGlobals(); connectSession.mockReset(); acceptStored.mockReset(); relayReady.mockReset(); }
});

it('a relay that gives no answer, or is not even asked because of that, points to an outage; an answer with an error does not', async () => {
  const device = { workspaceId: 'workspace', publicKey, account: { id: 'account' }, endpoint: { endpoint: { id: 'browser' } } } as StoredDevice;
  const suspected = async (error: Error, reach?: 'any' | 'local') => {
    local.suspected = 0; relayFailure.mockReset().mockReturnValue(error); relayPeers.length = 0;
    await expect(openDeviceSession(device, cached.members[0] as never, new AbortController().signal, reach)).rejects.toThrow();
    return local.suspected;
  };
  try {
    for (const silence of [new DOMException('late', 'TimeoutError'), new TypeError('Failed to fetch'), new BrokerCooldownError(Date.now() + 60_000)]) expect(await suspected(silence)).toBe(1);
    expect(await suspected(new RelayAuthorizationError(401))).toBe(0);
    // Only the own network, and no address is known: the relay is not asked.
    expect(await suspected(new TypeError('Failed to fetch'), 'local')).toBe(0); expect(relayPeers).toEqual([]);
  } finally { relayFailure.mockReset(); }
});

describe('the socket that is dialled before the permission', () => {
  const enrolled = { workspaceId: 'workspace', publicKey, account: { id: 'account' }, endpoint: { endpoint: { id: 'browser' } } } as StoredDevice;
  beforeEach(() => { dials.length = 0; early.asked = 0; early.next = undefined; local.way = null; relayFailure.mockReset(); relayReady.mockReset(); });

  it('stays for the next computer when the first one cannot be reached', async () => {
    const drop = vi.fn(); early.next = { drop };
    relayFailure.mockImplementation(() => new Error('Offline'));
    expect(await refreshDeviceRoster(enrolled, new AbortController().signal, vi.fn())).toBe(false);
    expect(dials).toHaveLength(2); expect(drop).not.toHaveBeenCalled();
  });

  it('is dropped once the relay is reached, if it was not needed for that', async () => {
    const drop = vi.fn(); early.next = { drop };
    await openDeviceSession(enrolled, cached.members[1] as never, new AbortController().signal).catch(() => {});
    expect(drop).toHaveBeenCalled();
  });

  it('ends the attempt at once when it is given up while the permission is on its way', async () => {
    const drop = vi.fn(), controller = new AbortController(); early.next = { drop };
    relayReady.mockImplementation(() => new Promise<void>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason))));
    const opened = openDeviceSession(enrolled, cached.members[1] as never, controller.signal).catch(() => 'ended');
    await vi.waitFor(() => expect(dials).toHaveLength(1));
    controller.abort(); expect(await opened).toBe('ended');
  });

  it('is not asked for without the relay, nor when a device is paired', async () => {
    await expect(openDeviceSession(enrolled, cached.members[1] as never, new AbortController().signal, 'local')).rejects.toThrow(); expect(early.asked).toBe(0);
    relayFailure.mockImplementation(() => new Error('Offline'));
    await expect(openPair({ workspaceId: 'workspace', namespace: 'namespace', inviteId: 'invite', secret: 'secret', writerId: 'writer',
      writerKeyDigest: Buffer.alloc(32).toString('base64url'), expiresAt: Date.now() + 60_000 } as unknown as Parameters<typeof openPair>[0], new AbortController().signal)).rejects.toThrow('Offline');
    expect(dials).toHaveLength(1); expect(early.asked).toBe(0);
  });
});
