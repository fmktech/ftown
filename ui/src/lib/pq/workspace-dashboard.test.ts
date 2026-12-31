// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { generateEndpoint } from '@security/crypto';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import type { StoredDevice } from './device-store';
import { acceptRosterUpdate } from './ledger-store';
import { openDeviceSession, rosterArrived, rosterAwaited, type DeviceConnection } from './workspace-connection';
import { CHECKING_AFTER_MS, WorkspaceDashboard } from './workspace-dashboard';
import { LocalBrowserClient } from '../local-browser-client';
import { SecureEndpointRuntime } from '../secure-endpoint-runtime';
import { openDirectCarrier } from './direct-carrier';
import { BESIDE_AFTER_MS, LEAD_MS, REST_ASK_MS, STILL_MS } from './dashboard-transport';
import { forgetLocalWays, rememberLocalWay } from './local-dial';

vi.mock('./direct-carrier', () => ({ openDirectCarrier: vi.fn(() => new Promise(() => {})) }));

vi.mock('./workspace-connection', async actual => ({ ...await actual<typeof import('./workspace-connection')>(), openDeviceSession: vi.fn(), rosterAwaited: vi.fn(() => false), rosterArrived: vi.fn() }));
vi.mock('./ledger-store', async actual => ({ ...await actual<typeof import('./ledger-store')>(), acceptRosterUpdate: vi.fn() }));
vi.mock('./wasm', () => ({ loadPageWasm: async () => ({}) }));

it('retires an enrollment when a signed roster replaces a computer while its unlock prompt is open', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const browser = await generateEndpoint(workspaceId, 'browser');
  const device = { workspaceId, endpoint: browser } as StoredDevice;
  async function member(label: string): Promise<WorkspaceMember> {
    const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
    return { label, bridgeId: 'laptop', id: endpoint.id, role: 'bridge', endpoint,
      publicKey: endpoint.publicKey, rendezvousGrantDigest: endpoint.id };
  }
  const original = await member('Laptop');
  const replacement = await member('New laptop');
  const roster: WorkspaceSnapshot = { workspaceId, head: 'first', generation: 1, revision: 1, policy: 'strict',
    writerId: original.id, leaseUntil: Date.now() + 30_000, accounts: [], members: [original], revoked: [], delegationVersion: 4 };
  const dashboard = new WorkspaceDashboard(device, roster);
  const close = vi.fn();
  const stale = { snapshot: roster, session: { unlockState: { unlocked: true } }, close } as unknown as DeviceConnection;
  try {
    dashboard.updateRoster({ ...roster, revision: 2, head: 'replacement', members: [replacement], revoked: [original.id] });
    await expect(dashboard.attach(original, stale, new AbortController())).rejects.toThrow(/roster changed/);
    expect(close).toHaveBeenCalledOnce();
    expect(dashboard.snapshot()).toMatchObject([{ bridgeId: 'laptop', label: 'New laptop', online: false }]);
    expect(dashboard.client.securityRuntime.bridge('laptop')?.endpoint.id).toBe(replacement.endpoint.id);
  } finally { dashboard.dispose(); }
});

it('lists a fourth private-only bridge, then enables its browser route after a signed grant update', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000002';
  const device = { workspaceId, endpoint: await generateEndpoint(workspaceId, 'browser') } as StoredDevice;
  const members = await Promise.all(['Laptop', 'Build', 'Server', 'Mac Studio'].map(async (label, index) => {
    const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
    return { role: 'bridge' as const, bridgeId: label, label, id: endpoint.id, endpoint, publicKey: endpoint.publicKey,
      rendezvousGrantDigest: index < 3 ? endpoint.id : undefined };
  }));
  const roster: WorkspaceSnapshot = { workspaceId, head: 'initial', generation: 1, revision: 1, policy: 'strict',
    writerId: members[0].id, leaseUntil: Date.now() + 30_000, accounts: [], members: members.slice(0, 3), revoked: [], delegationVersion: 4 };
  const dashboard = new WorkspaceDashboard(device, roster);
  try {
    dashboard.updateRoster({ ...roster, members, head: 'added', revision: 2 });
    expect(dashboard.snapshot()).toHaveLength(4);
    expect(dashboard.snapshot()[3]).toMatchObject({ label: 'Mac Studio', online: false, privateOnly: true });
    rememberLocalWay(members[1].id, { port: 47001, fingerprint: Array(32).fill('AB').join(':'), addresses: ['192.168.1.20'], ticket: 'A'.repeat(43) });
    dashboard.updateRoster({ ...roster, members: [...members.slice(0, 3), { ...members[3], rendezvousGrantDigest: members[3].id }],
      head: 'granted', revision: 3 });
    expect(dashboard.snapshot()[3]).toMatchObject({ label: 'Mac Studio', online: false, privateOnly: false });
    expect(dashboard.snapshot().map(computer => computer.nearby)).toEqual([false, true, false, false]);
  } finally { dashboard.dispose(); forgetLocalWays(); }
});

it('keeps an expired bridge marked for passkey confirmation until a fresh unlock attaches', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000003';
  const device = { workspaceId, endpoint: await generateEndpoint(workspaceId, 'browser') } as StoredDevice;
  const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
  const member: WorkspaceMember = { role: 'bridge', id: endpoint.id, endpoint, bridgeId: 'studio', label: 'Mac Studio',
    publicKey: endpoint.publicKey, rendezvousGrantDigest: endpoint.id };
  const roster: WorkspaceSnapshot = { workspaceId, head: 'first', generation: 1, revision: 1, policy: 'strict',
    writerId: member.id, leaseUntil: Date.now() + 30_000, accounts: [], members: [member], revoked: [], delegationVersion: 4 };
  const dashboard = new WorkspaceDashboard(device, roster);
  const connection = (until: number) => ({ snapshot: roster, close: vi.fn(), session: {
    unlockState: { unlocked: true, until }, onClose() {}, onLocked() {},
  } }) as unknown as DeviceConnection;
  vi.useFakeTimers();
  const handshake = vi.spyOn(SecureEndpointRuntime.prototype, 'handshake').mockResolvedValue();
  const start = vi.spyOn(LocalBrowserClient.prototype, 'start').mockImplementation(() => {});
  try {
    const link = connection(Date.now() + 1000);
    await dashboard.attach(member, link, new AbortController());
    expect(dashboard.snapshot()[0].needsUnlock).toBeFalsy();

    vi.setSystemTime(Date.now() + 1000);
    window.dispatchEvent(new Event('pageshow'));
    expect(dashboard.snapshot()).toMatchObject([{ bridgeId: 'studio', online: false, needsUnlock: true }]);
    expect(link.close).toHaveBeenCalledOnce();

    await dashboard.attach(member, connection(Date.now() + 1000), new AbortController());
    expect(dashboard.snapshot()[0].needsUnlock).toBeFalsy();
  } finally {
    dashboard.dispose();
    handshake.mockRestore();
    start.mockRestore();
    vi.useRealTimers();
  }
});

it('uses the terminal connection that was opened over the direct one, and changes only when it is open', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000005';
  const device = { workspaceId, endpoint: await generateEndpoint(workspaceId, 'browser') } as StoredDevice;
  const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
  const member: WorkspaceMember = { role: 'bridge', id: endpoint.id, endpoint, bridgeId: 'air', label: 'Air',
    publicKey: endpoint.publicKey, rendezvousGrantDigest: endpoint.id };
  const roster: WorkspaceSnapshot = { workspaceId, head: 'h', generation: 1, revision: 1, policy: 'strict',
    writerId: member.id, leaseUntil: Date.now() + 3_600_000, accounts: [], members: [member], revoked: [], delegationVersion: 4 };
  const dashboard = new WorkspaceDashboard(device, roster), opened = Promise.withResolvers<void>(), carrier = Promise.withResolvers<never>();
  const pongs: (() => void)[] = [];
  const heard = { at: 0 };
  const session = (ready: Promise<void>) => ({ get heardAt() { return heard.at; }, ping: () => new Promise<void>(resolve => { pongs.push(resolve); }), unlockState: { unlocked: true, until: Date.now() + 900_000 }, onClose() {}, onLocked() {}, close() {},
    openSocket: vi.fn(async () => { await ready; return { send: async () => {}, onMessage() {}, onClose() {}, close() {} }; }) });
  let endDirect!: () => void;
  const relay = session(Promise.resolve()), direct = { ...session(opened.promise), onClose(ended: () => void) { endDirect = ended; } };
  const spies = [vi.spyOn(SecureEndpointRuntime.prototype, 'handshake').mockResolvedValue(), vi.spyOn(LocalBrowserClient.prototype, 'start').mockImplementation(() => {}),
    vi.spyOn(SecureEndpointRuntime.prototype, 'sealApplication').mockResolvedValue({} as never)];
  vi.mocked(openDirectCarrier).mockReturnValueOnce(carrier.promise);
  vi.useFakeTimers();
  try {
    await dashboard.attach(member, { snapshot: roster, close() {}, session: relay, authenticate: async () => direct } as unknown as DeviceConnection, new AbortController());
    await vi.advanceTimersByTimeAsync(1);
    const first = vi.spyOn(dashboard.terminals, 'terminalFirst'), client = vi.mocked(LocalBrowserClient.prototype.start).mock.contexts[0] as unknown as { terminalFirst(question: string, since: number): Promise<void> };
    void client.terminalFirst('list', 7); expect(first.mock.calls[0].slice(0, 2)).toEqual(['list', 7]);
    carrier.resolve({ onInterrupted() {}, traffic: async () => ({ received: 0 }) } as never); await vi.advanceTimersByTimeAsync(1_000);
    expect(direct.openSocket).toHaveBeenCalledOnce(); expect(dashboard.snapshot()[0]).toMatchObject({ path: 'Encrypted relay', nearby: false });
    opened.resolve(); await vi.advanceTimersByTimeAsync(1);
    expect(dashboard.snapshot()[0]).toMatchObject({ path: 'Direct connection', nearby: true });
    dashboard.terminals.subscribeTerminal('s', 'air', { onScreen() {}, onOutput() {} }); await vi.advanceTimersByTimeAsync(1);
    expect(dashboard.terminals.getMode('s')).toBe('local'); expect(direct.openSocket).toHaveBeenCalledOnce();
    // Back on the page: typed input waits at once, and the line above the terminal says so if there is no quick answer.
    const path = () => dashboard.snapshot()[0].path, silent = vi.spyOn(dashboard.terminals, 'setSilent');
    window.dispatchEvent(new Event('pageshow')); expect(silent.mock.calls).toEqual([['air', true, true]]);
    await vi.advanceTimersByTimeAsync(CHECKING_AFTER_MS - 1); expect(path()).toBe('Direct connection'); pongs.splice(0).forEach(pong => pong()); await vi.advanceTimersByTimeAsync(CHECKING_AFTER_MS);
    expect(silent.mock.calls.at(-1)).toEqual(['air', false, undefined]); expect(path()).toBe('Direct connection');
    await vi.advanceTimersByTimeAsync(1_000); window.dispatchEvent(new Event('pageshow')); await vi.advanceTimersByTimeAsync(CHECKING_AFTER_MS); expect(path()).toBe('Checking connection');
    pongs.splice(0).forEach(pong => pong()); await vi.advanceTimersByTimeAsync(0); expect(path()).toBe('Direct connection');
    // Typed input gets no answer: the connection is asked too, and shown as checked while it owes the answer.
    dashboard.terminals.unanswered!('air', true); await vi.advanceTimersByTimeAsync(STILL_MS); expect(silent.mock.calls.at(-1)).toEqual(['air', true, false]);
    await vi.advanceTimersByTimeAsync(CHECKING_AFTER_MS); expect(path()).toBe('Checking connection');
    pongs.splice(0).forEach(pong => pong()); await vi.advanceTimersByTimeAsync(0); expect(path()).toBe('Direct connection');
    // Only the relay answers: it carries the terminals until the direct one has proved itself again. Not with input that nobody numbers.
    const again = vi.spyOn(dashboard.terminals, 'sizesAgain'), numbers = vi.spyOn(dashboard.terminals, 'numbersInput').mockReturnValue(false);
    const onlyRelay = async () => { dashboard.terminals.unheard!('air'); await vi.advanceTimersByTimeAsync(1); pongs.shift()!(); heard.at = Date.now(); await vi.advanceTimersByTimeAsync(LEAD_MS); };
    await onlyRelay(); expect(path()).toBe('Direct connection'); pongs.splice(0).forEach(pong => pong()); await vi.advanceTimersByTimeAsync(3_000); numbers.mockRestore();
    await onlyRelay(); expect(path()).toBe('Encrypted relay'); expect(again).not.toHaveBeenCalled();
    for (let i = 0; i < 4; i++) { pongs.splice(0).forEach(pong => pong()); await vi.advanceTimersByTimeAsync(REST_ASK_MS); }
    expect(again.mock.calls).toEqual([['air']]); expect(path()).toBe('Direct connection');
    // It ends unproven: the relay is shown, and checked in its turn.
    await vi.advanceTimersByTimeAsync(1_000); window.dispatchEvent(new Event('pageshow')); await vi.advanceTimersByTimeAsync(CHECKING_AFTER_MS); endDirect(); expect(path()).toBe('Encrypted relay');
    await vi.advanceTimersByTimeAsync(CHECKING_AFTER_MS); expect(path()).toBe('Checking connection');
  } finally { dashboard.dispose(); for (const spy of spies) spy.mockRestore(); vi.useRealTimers(); }
});

it('backs off automatic dials to a bridge that failed or stayed locked instead of redialing on every roster refresh', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000004';
  const device = { workspaceId, endpoint: await generateEndpoint(workspaceId, 'browser') } as StoredDevice;
  const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
  const member: WorkspaceMember = { role: 'bridge', id: endpoint.id, endpoint, bridgeId: 'air', label: 'Air',
    publicKey: endpoint.publicKey, rendezvousGrantDigest: endpoint.id };
  const roster: WorkspaceSnapshot = { workspaceId, head: 'h', generation: 1, revision: 1, policy: 'strict',
    writerId: member.id, leaseUntil: Date.now() + 3_600_000, accounts: [], members: [member], revoked: [], delegationVersion: 4 };
  vi.useFakeTimers();
  const dial = vi.mocked(openDeviceSession).mockRejectedValue(new Error('relay down')), random = vi.spyOn(Math, 'random').mockReturnValue(0);
  const dashboard = new WorkspaceDashboard(device, roster);
  try {
    dashboard.connectAvailable();
    await vi.advanceTimersByTimeAsync(0);
    expect(dial).toHaveBeenCalledTimes(1);
    dashboard.connectAvailable();
    // Nothing speaks for an outage: one more try, then the long pauses. The page keeps the time itself.
    let times = 1;
    for (const pause of [15_000, 60_000, 120_000, 240_000]) {
      await vi.advanceTimersByTimeAsync(pause - 1); dashboard.connectAvailable(); expect(dial).toHaveBeenCalledTimes(times);
      await vi.advanceTimersByTimeAsync(1); expect(dial).toHaveBeenCalledTimes(++times);
    }
  } finally { dashboard.dispose(); random.mockRestore(); vi.useRealTimers(); dial.mockReset(); }
});

it('tries the computers again soon while a newer list is loading, and at once when it is there', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000006';
  const device = { workspaceId, endpoint: await generateEndpoint(workspaceId, 'browser') } as StoredDevice;
  const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
  const member: WorkspaceMember = { role: 'bridge', id: endpoint.id, endpoint, bridgeId: 'air', label: 'Air',
    publicKey: endpoint.publicKey, rendezvousGrantDigest: endpoint.id };
  const roster: WorkspaceSnapshot = { workspaceId, head: 'h', generation: 1, revision: 1, policy: 'strict',
    writerId: member.id, leaseUntil: Date.now() + 3_600_000, accounts: [], members: [member], revoked: [], delegationVersion: 4 };
  vi.useFakeTimers();
  vi.mocked(rosterAwaited).mockReturnValue(true);
  const dial = vi.mocked(openDeviceSession).mockRejectedValue(new Error('still loading'));
  const dashboard = new WorkspaceDashboard(device, roster);
  try {
    dashboard.connectAvailable();
    let times = 1;
    for (const pause of [3_000, 6_000, 12_000, 24_000, 30_000, 30_000]) {
      await vi.advanceTimersByTimeAsync(pause - 1); expect(dial).toHaveBeenCalledTimes(times);
      await vi.advanceTimersByTimeAsync(1); expect(dial).toHaveBeenCalledTimes(++times);
    }
    vi.mocked(rosterAwaited).mockReturnValue(false);
    dashboard.updateRoster({ ...roster, head: 'next', revision: 2 });
    await vi.advanceTimersByTimeAsync(0); expect(dial).toHaveBeenCalledTimes(++times);
    await vi.advanceTimersByTimeAsync(14_000); expect(dial).toHaveBeenCalledTimes(times);
    // A list over a session that is open already counts as well.
    const snapshot = { ...roster, head: 'last', revision: 3 };
    vi.mocked(acceptRosterUpdate).mockResolvedValue({ snapshot } as never);
    Object.assign(dashboard, { openOwners: () => [{ member, terminalGeneration: 1, namesNoList: 1, tunnel: { fetchRoster: async () => 'signed bundle' } }] });
    expect(await dashboard.rosterFromOpenSession(new AbortController().signal)).toBe(snapshot);
    expect(rosterArrived).toHaveBeenCalledExactlyOnceWith(snapshot);
  } finally { dashboard.dispose(); vi.useRealTimers(); dial.mockReset(); vi.mocked(rosterAwaited).mockReturnValue(false); }
});

it.each(['typed input gets no answer', 'the page comes back'])('%s over a dead relay: the terminal goes over to the second connection, and the computer never leaves the list', async how => {
  const workspaceId = '00000000-0000-4000-8000-000000000015';
  const device = { workspaceId, endpoint: await generateEndpoint(workspaceId, 'browser') } as StoredDevice;
  const members: WorkspaceMember[] = await Promise.all(['air', 'studio'].map(async bridgeId => { const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
    return { role: 'bridge' as const, id: endpoint.id, endpoint, bridgeId, label: bridgeId, publicKey: endpoint.publicKey, rendezvousGrantDigest: endpoint.id }; }));
  const roster: WorkspaceSnapshot = { workspaceId, head: 'h', generation: 1, revision: 1, policy: 'strict',
    writerId: members[0].id, leaseUntil: Date.now() + 3_600_000, accounts: [], members, revoked: [], delegationVersion: 4 };
  const dashboard = new WorkspaceDashboard(device, roster);
  const connection = () => { const session = { heardAt: 0, ping: vi.fn(() => new Promise<void>(() => {})), unlockState: { unlocked: true, until: Date.now() + 900_000 }, onClose() {}, onLocked() {}, close: vi.fn(),
    openSocket: vi.fn(() => new Promise(() => {})) }; return { session, link: { snapshot: roster, close: () => session.close(), session, authenticate: vi.fn() } as unknown as DeviceConnection }; };
  const old = connection(), other = connection(), next = connection();
  const spies = [vi.spyOn(SecureEndpointRuntime.prototype, 'handshake').mockResolvedValue(), vi.spyOn(LocalBrowserClient.prototype, 'start').mockImplementation(() => {})];
  const removed = vi.spyOn(dashboard.terminals, 'remove'), added = vi.spyOn(dashboard.terminals, 'add');
  vi.useFakeTimers(); vi.mocked(openDeviceSession).mockReset().mockResolvedValueOnce(next.link).mockReturnValue(new Promise(() => {}));
  try {
    await dashboard.attach(members[0], old.link, new AbortController()); await dashboard.attach(members[1], other.link, new AbortController());
    const before = dashboard.snapshot()[0]; added.mockClear();
    if (how === 'the page comes back') {
      vi.spyOn(dashboard.terminals, 'shows').mockImplementation(id => id === 'air'); await vi.advanceTimersByTimeAsync(2_000);
      window.dispatchEvent(new Event('pageshow')); await vi.advanceTimersByTimeAsync(CHECKING_AFTER_MS); expect(dashboard.snapshot()[0].path).toBe('Checking connection'); other.session.ping.mockClear();
      await vi.advanceTimersByTimeAsync(BESIDE_AFTER_MS - CHECKING_AFTER_MS);
    } else { dashboard.terminals.unheard!('air'); await vi.advanceTimersByTimeAsync(BESIDE_AFTER_MS); }
    expect(dashboard.snapshot()[0].path).toBe('Encrypted relay');
    expect(vi.mocked(openDeviceSession).mock.calls.map(call => [call[1].bridgeId, call[3]])).toEqual([['air', 'relay']]);
    expect(added).toHaveBeenCalledExactlyOnceWith('air', expect.anything()); expect(old.session.close).toHaveBeenCalled();
    expect(dashboard.snapshot()[0]).toMatchObject({ path: before.path, online: before.online }); expect(removed.mock.calls.filter(([id]) => id === 'air' && !added.mock.calls.length)).toEqual([]);
    expect(other.session.ping).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000); expect(other.session.ping).toHaveBeenCalledOnce(); expect(next.session.ping).not.toHaveBeenCalled();
  } finally { dashboard.dispose(); for (const spy of spies) spy.mockRestore(); vi.useRealTimers(); }
});
