// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateEndpoint, SecurityError } from '@security/crypto';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import type { StoredDevice } from './device-store';
import { acceptRosterUpdate, acceptStoredRoster, RosterQuarantinedError } from './ledger-store';
import { rosterArrived, rosterAwaited } from './workspace-connection';
import { CommandRefused, LocalBrowserClient, type BrowserBootstrap } from '../local-browser-client';
import type { SecureEndpointRuntime } from '../secure-endpoint-runtime';
import { LIST_MARK_WAIT_MS, WorkspaceDashboard } from './workspace-dashboard';

vi.mock('./workspace-connection', async actual => ({ ...await actual<typeof import('./workspace-connection')>(), openDeviceSession: vi.fn(() => new Promise(() => {})), rosterAwaited: vi.fn(() => false), rosterArrived: vi.fn() }));
vi.mock('./ledger-store', async actual => ({ ...await actual<typeof import('./ledger-store')>(), acceptRosterUpdate: vi.fn(), acceptStoredRoster: vi.fn() }));
vi.mock('./wasm', () => ({ loadPageWasm: async () => ({}) }));

const HOUR = 3_600_000, HEAD = 'h'.repeat(43), OTHER = 'o'.repeat(43);
type Answer = unknown | Error | 'silent';
const named = (roster: WorkspaceSnapshot, change: Record<string, unknown> = {}) => {
  const { generation, revision, head, leaseUntil, leaseOrder } = roster;
  return { success: true, data: { bridgeId: 'x', mark: { generation, revision, head, leaseUntil, ...(leaseOrder !== undefined && { leaseOrder }), ...change } } };
};
const signal = () => AbortSignal.timeout(45_000);

/** A dashboard with open connections to `names`. The stored list is `stored`, and `later` is what a computer sends whole. */
async function open(names: string[], answers: Record<string, () => Answer>, change: Partial<WorkspaceSnapshot> = {}) {
  const workspaceId = '00000000-0000-4000-8000-000000000007';
  const device = { workspaceId, endpoint: await generateEndpoint(workspaceId, 'browser') } as StoredDevice;
  const members = await Promise.all(['Air', 'Mini', 'Old'].map(async (label): Promise<WorkspaceMember> => {
    const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
    return { role: 'bridge', id: endpoint.id, endpoint, bridgeId: label, label, publicKey: endpoint.publicKey };
  }));
  const roster: WorkspaceSnapshot = { workspaceId, head: HEAD, generation: 1, revision: 4, policy: 'strict', writerId: members[0].id,
    leaseUntil: Date.now() + HOUR, leaseOrder: 7, accounts: [], members, revoked: [], delegationVersion: 4, ...change };
  const later = { ...roster, head: OTHER, revision: 5 };
  const dashboard = new WorkspaceDashboard(device, roster);
  const asked: string[] = [], fetched: string[] = [];
  const owners = names.map(name => ({ member: members.find(m => m.label === name)!, online: true, controller: new AbortController(), path: 'Encrypted relay', terminalGeneration: 1,
    client: { close() {}, command: vi.fn(async (command: { type: string }) => {
      expect(command.type).toBe('get_member_list_mark'); asked.push(name);
      const answer = answers[name]();
      if (answer === 'silent') return new Promise(() => {});
      if (answer instanceof Error) throw answer;
      return answer;
    }) },
    tunnel: { open: true, close() {}, fetchRoster: vi.fn(async () => { fetched.push(name); return `list of ${name}`; }) } }));
  Object.assign(dashboard, { openOwners: () => [...owners] });
  const stored = { current: roster };
  // As the real one: the place in the history has to be the same, and the lease must still run.
  vi.mocked(acceptStoredRoster).mockImplementation(async (_id, view) => {
    const s = stored.current;
    return s.generation === view.generation && s.revision === view.revision && s.head === view.head && s.leaseUntil > Date.now() ? { snapshot: s } as never : null;
  });
  vi.mocked(acceptRosterUpdate).mockResolvedValue({ snapshot: later } as never);
  return { dashboard, roster, later, stored, asked, fetched, owners, members };
}
beforeEach(() => { vi.mocked(rosterAwaited).mockReturnValue(false); vi.mocked(rosterArrived).mockClear(); });
afterEach(() => { vi.useRealTimers(); });

it('fetches nothing when the computer has the very same list, and verifies the stored one again', async () => {
  const d = await open(['Air', 'Mini'], { Air: () => named(d.roster), Mini: () => named(d.roster) });
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.roster);
  expect(d.fetched).toEqual([]); expect(d.asked).toEqual(['Air']);
  expect(acceptStoredRoster).toHaveBeenCalled(); expect(rosterArrived).toHaveBeenCalledExactlyOnceWith(d.roster);
  d.dashboard.dispose();
});

it.each<[string, Record<string, unknown>]>([
  ['another generation', { generation: 2 }], ['a newer revision', { revision: 5 }], ['an older revision', { revision: 3 }], ['another history', { head: OTHER }],
  ['a newer lease', { leaseOrder: 8 }], ['a newer lease that ends sooner', { leaseOrder: 8, leaseUntil: Date.now() + 1_000 }],
  ['a lease without an order that ends later', { leaseOrder: undefined }],
  ['a broken head', { head: 'short' }], ['a broken revision', { revision: '4' }], ['no lease', { leaseUntil: undefined }], ['a broken order', { leaseOrder: 0 }],
])('fetches the list when the computer names %s', async (_name, change) => {
  const d = await open(['Air'], { Air: () => named(d.roster, change) });
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later);
  expect(d.fetched).toEqual(['Air']);
  d.dashboard.dispose();
});

it('compares the end of the lease where neither has an order', async () => {
  const d = await open(['Air'], { Air: () => named(d.roster, change) }, { leaseOrder: undefined });
  let change = {};
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.roster); expect(d.fetched).toEqual([]);
  change = { leaseUntil: d.roster.leaseUntil - 1 };
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.roster); expect(d.fetched).toEqual([]);
  change = { leaseUntil: d.roster.leaseUntil + 1 };
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later); expect(d.fetched).toEqual(['Air']);
  d.dashboard.dispose();
});

it.each([[{ success: true }], [{ success: true, data: null }], [{ success: true, data: { mark: 'yes' } }]])('fetches the list after an answer without a usable mark: %j', async answer => {
  const d = await open(['Air'], { Air: () => answer });
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later); expect(d.fetched).toEqual(['Air']);
  d.dashboard.dispose();
});

it('asks nothing while a newer list is awaited or the lease ends soon', async () => {
  const d = await open(['Air'], { Air: () => named(d.roster) });
  vi.mocked(rosterAwaited).mockReturnValue(true);
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later);
  d.dashboard.dispose();
  vi.mocked(rosterAwaited).mockReturnValue(false);
  const soon = await open(['Air'], { Air: () => named(soon.roster) }, { leaseUntil: Date.now() + 9 * 60_000 });
  expect(await soon.dashboard.rosterFromOpenSession(signal())).toBe(soon.later);
  expect([d.asked, d.fetched, soon.asked, soon.fetched]).toEqual([[], ['Air'], [], ['Air']]);
  soon.dashboard.dispose();
});

it('fetches the list when the stored one is damaged, and passes on that a history was forked', async () => {
  const d = await open(['Air'], { Air: () => named(d.roster) });
  vi.mocked(acceptStoredRoster).mockRejectedValueOnce(new Error('Invalid signature'));
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later); expect(d.fetched).toEqual(['Air']);
  const forked = Object.assign(Object.create(RosterQuarantinedError.prototype), { message: 'forked' });
  vi.mocked(acceptStoredRoster).mockRejectedValueOnce(forked);
  await expect(d.dashboard.rosterFromOpenSession(signal())).rejects.toBe(forked); expect(d.fetched).toEqual(['Air']);
  d.dashboard.dispose();
});

it.each<[string, () => Answer]>([
  ['refuses an unknown question', () => new CommandRefused('permission_denied')],
  ['says no', () => ({ success: false, error: 'Unknown command type' })],
])('asks a computer that %s once for each connection, and fetches as before', async (_name, answer) => {
  const d = await open(['Old'], { Old: answer });
  for (let i = 0; i < 3; i++) expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later);
  expect(d.asked).toEqual(['Old']); expect(d.fetched).toEqual(['Old', 'Old', 'Old']);
  // Connected again, perhaps after an update.
  d.owners[0].terminalGeneration++;
  await d.dashboard.rosterFromOpenSession(signal()); await d.dashboard.rosterFromOpenSession(signal());
  expect(d.asked).toEqual(['Old', 'Old']);
  d.dashboard.dispose();
});

it.each<[string, () => Answer]>([
  ['the connection was lost', () => new Error('Workspace session unavailable')],
  ['the answer never came back', () => new SecurityError('outcome_unknown', 'The computer failed after it had begun')],
  ['the reply timed out', () => new SecurityError('bridge_offline', 'The encrypted reply from the computer timed out', true)],
  ['the computer refused it for the moment', () => new CommandRefused('expired')],
  ['the computer refused it without a reason', () => new CommandRefused(undefined)],
  ['the computer is starting', () => ({ success: false, error: 'Bridge is starting', data: { code: 'bridge_starting', retryable: true } })],
])('when %s, nothing is fetched and the next round asks again; after three such rounds the list is fetched', async (_name, answer) => {
  let now = answer;
  const d = await open(['Air'], { Air: () => now() });
  for (let i = 0; i < 2; i++) expect(await d.dashboard.rosterFromOpenSession(signal())).toBe('later');
  expect(d.asked).toEqual(['Air', 'Air']); expect(d.fetched).toEqual([]);
  now = () => named(d.roster);
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.roster); expect(d.fetched).toEqual([]);
  // An answer ends the count.
  now = answer;
  for (let i = 0; i < 3; i++) expect(await d.dashboard.rosterFromOpenSession(signal())).toBe('later');
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later); expect(d.fetched).toEqual(['Air']);
  d.dashboard.dispose();
});

it('a lost question does not hold up the renewal of a lease that ends soon', async () => {
  const d = await open(['Air'], { Air: () => new Error('Workspace session unavailable') });
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe('later');
  d.roster.leaseUntil = Date.now() + 9 * 60_000;
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later); expect(d.fetched).toEqual(['Air']);
  d.dashboard.dispose();
});

/** One round, with so much time passing. */
const round = async (dashboard: WorkspaceDashboard, ms: number) => {
  const done = dashboard.rosterFromOpenSession(new AbortController().signal);
  await vi.advanceTimersByTimeAsync(ms);
  return done;
};

it('a list that is named waits for an opening terminal, but only once', async () => {
  vi.useFakeTimers();
  const d = await open(['Air'], { Air: () => named(d.roster, { revision: 5, head: OTHER }) });
  let opening = true;
  vi.spyOn(d.dashboard.terminals, 'opening').mockImplementation(() => opening);
  expect(await round(d.dashboard, 3_100)).toBe('later'); expect(d.fetched).toEqual([]);
  expect(await round(d.dashboard, 3_100)).toBe(d.later); expect(d.fetched).toEqual(['Air']);
  // It opens during the wait.
  const next = d.dashboard.rosterFromOpenSession(new AbortController().signal);
  await vi.advanceTimersByTimeAsync(1_000); expect(d.fetched).toEqual(['Air']);
  opening = false; await vi.advanceTimersByTimeAsync(300); expect(await next).toBe(d.later); expect(d.fetched).toEqual(['Air', 'Air']);
  // Nothing waits for a list that is awaited.
  opening = true; vi.mocked(rosterAwaited).mockReturnValue(true);
  expect(await round(d.dashboard, 0)).toBe(d.later);
  d.dashboard.dispose();
});

const refuses = () => new CommandRefused('permission_denied');

it('an older computer sends nothing when a newer one answers, wherever it stands in the order', async () => {
  // Air is the writer and is asked first.
  const d = await open(['Air', 'Mini'], { Air: refuses, Mini: () => named(d.roster) });
  for (let i = 0; i < 3; i++) expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.roster);
  expect(d.asked).toEqual(['Air', 'Mini', 'Mini', 'Mini']); expect(d.fetched).toEqual([]);
  d.dashboard.dispose();
});

it('a named list comes from the computer that names it, not from an older one before it', async () => {
  const d = await open(['Air', 'Mini'], { Air: refuses, Mini: () => named(d.roster, { revision: 5, head: OTHER }) });
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later); expect(d.fetched).toEqual(['Mini']);
  d.dashboard.dispose();
});

it('while a newer computer is silent or was just lost, an older one sends nothing for now', async () => {
  const d = await open(['Old', 'Air'], { Old: refuses, Air: () => new Error('Workspace session unavailable') });
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe('later'); expect(d.fetched).toEqual([]);
  d.dashboard.dispose();
  // As seen on a slow line: only the older one is open yet when the round comes.
  const lost = await open(['Old'], { Old: refuses });
  const air = { member: lost.members[0], online: false, controller: new AbortController(), path: 'Reconnecting', terminalGeneration: 1, lostAt: Date.now() };
  (lost.dashboard as unknown as { owners: Map<string, unknown> }).owners.set('Air', air);
  expect(await lost.dashboard.rosterFromOpenSession(signal())).toBe('later'); expect(lost.fetched).toEqual([]);
  // It stays away: it is probably switched off.
  air.lostAt = Date.now() - 121_000;
  expect(await lost.dashboard.rosterFromOpenSession(signal())).toBe(lost.later); expect(lost.fetched).toEqual(['Old']);
  // One that is known to be older is not waited for.
  Object.assign(air, { lostAt: Date.now(), namesNoList: 1 });
  expect(await lost.dashboard.rosterFromOpenSession(signal())).toBe(lost.later);
  (lost.dashboard as unknown as { owners: Map<string, unknown> }).owners.delete('Air');
  lost.dashboard.dispose();
});

it('beside a terminal on a line where the list takes long, older computers send it every half hour only, or when the lease ends soon', async () => {
  vi.useFakeTimers();
  const d = await open(['Old'], { Old: refuses });
  vi.spyOn(d.dashboard.terminals, 'used', 'get').mockReturnValue(true);
  let takes = 28_000;
  d.owners[0].tunnel.fetchRoster.mockImplementation(async () => { d.fetched.push('Old'); await new Promise(done => setTimeout(done, takes)); return 'list'; });
  expect(await round(d.dashboard, 28_000)).toBe(d.later); expect(d.fetched).toHaveLength(1);
  for (let i = 0; i < 5; i++) { await vi.advanceTimersByTimeAsync(5 * 60_000); expect(await round(d.dashboard, 0)).toBe(d.dashboard.getRoster()); }
  expect(d.fetched).toHaveLength(1);
  takes = 300;
  await vi.advanceTimersByTimeAsync(5 * 60_000); expect(await round(d.dashboard, 300)).toBe(d.later); expect(d.fetched).toHaveLength(2);
  // The line is quick again: as before.
  await vi.advanceTimersByTimeAsync(5 * 60_000); await round(d.dashboard, 300); expect(d.fetched).toHaveLength(3);
  d.dashboard.dispose();
});

it('a round that is cut off counts as well, so three computers that fail slowly cannot hold the list up for ever', async () => {
  vi.useFakeTimers();
  const slow = () => 'slow';
  const d = await open(['Air', 'Mini', 'Old'], { Air: slow, Mini: slow, Old: slow });
  for (const owner of d.owners) owner.client.command.mockImplementation(async () => { await new Promise(done => setTimeout(done, 16_000)); throw new Error('Workspace session unavailable'); });
  for (let i = 0; i < 3; i++) {
    const abort = new AbortController(), cut = d.dashboard.rosterFromOpenSession(abort.signal).catch(error => error);
    await vi.advanceTimersByTimeAsync(45_000); abort.abort(new Error('45 s')); await vi.advanceTimersByTimeAsync(5_000);
    expect(await cut).toBeInstanceOf(Error);
  }
  expect(d.fetched).toEqual([]);
  expect(await round(d.dashboard, 0)).toBe(d.later); expect(d.fetched).toHaveLength(1);
  d.dashboard.dispose();
});

it('asks the next computer after 20 s of silence, never more than two, and fetches whole after three such rounds, from the silent ones last', async () => {
  expect(2 * LIST_MARK_WAIT_MS).toBeLessThan(45_000); // the limit of a round
  vi.useFakeTimers();
  const d = await open(['Air', 'Mini', 'Old'], { Air: () => 'silent', Mini: () => 'silent', Old: () => named(d.roster) });
  let done: unknown; const abort = new AbortController();
  void d.dashboard.rosterFromOpenSession(abort.signal).then(value => { done = value; });
  await vi.advanceTimersByTimeAsync(LIST_MARK_WAIT_MS - 1); expect(d.asked).toEqual(['Air']);
  await vi.advanceTimersByTimeAsync(1); expect(d.asked).toEqual(['Air', 'Mini']); expect(done).toBeUndefined();
  await vi.advanceTimersByTimeAsync(LIST_MARK_WAIT_MS); expect(done).toBe('later');
  expect(d.asked).toEqual(['Air', 'Mini']); expect(d.fetched).toEqual([]);
  for (let i = 0; i < 2; i++) {
    const again = d.dashboard.rosterFromOpenSession(abort.signal);
    await vi.advanceTimersByTimeAsync(2 * LIST_MARK_WAIT_MS); expect(await again).toBe('later');
  }
  expect(d.fetched).toEqual([]); d.asked.length = 0;
  expect(await d.dashboard.rosterFromOpenSession(abort.signal)).toBe(d.later);
  expect(d.asked).toEqual([]); expect(d.fetched).toEqual(['Old']);
  // Only for that one round.
  void d.dashboard.rosterFromOpenSession(abort.signal); await vi.advanceTimersByTimeAsync(0); expect(d.asked).toEqual(['Air']);
  d.dashboard.dispose();
});

it('takes the answer of the next computer when the first is silent', async () => {
  vi.useFakeTimers();
  const d = await open(['Air', 'Mini'], { Air: () => 'silent', Mini: () => named(d.roster) });
  const round = d.dashboard.rosterFromOpenSession(new AbortController().signal);
  await vi.advanceTimersByTimeAsync(LIST_MARK_WAIT_MS);
  expect(await round).toBe(d.roster); expect(d.fetched).toEqual([]);
  d.dashboard.dispose();
});

it('ends at once when the round is cancelled during the question', async () => {
  const d = await open(['Air', 'Mini'], { Air: () => 'silent', Mini: () => 'silent' });
  const abort = new AbortController(), round = d.dashboard.rosterFromOpenSession(abort.signal);
  await vi.waitFor(() => expect(d.asked).toEqual(['Air']));
  abort.abort(new Error('cancelled'));
  await expect(round).rejects.toThrow('cancelled'); expect(d.asked).toEqual(['Air']); expect(d.fetched).toEqual([]);
  d.dashboard.dispose();
});

it('takes over a newer list another tab has stored, and a removed computer is gone', async () => {
  const d = await open(['Air'], { Air: () => named(d.stored.current) });
  d.stored.current = { ...d.roster, head: OTHER, revision: 5, members: d.members.slice(0, 2), revoked: [d.members[2].id] };
  expect(d.dashboard.member('Old')).toBeTruthy();
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.stored.current);
  expect(d.fetched).toEqual([]); expect(d.dashboard.getRoster().revision).toBe(5); expect(d.dashboard.member('Old')).toBeUndefined();
  expect(d.dashboard.snapshot().map(c => c.bridgeId)).toEqual(['Air', 'Mini']);
  d.dashboard.dispose();
});

it('when a newer list is named but cannot be fetched, the round ends as before and the next one asks again', async () => {
  const d = await open(['Air'], { Air: () => named(d.roster, { revision: 5, head: OTHER }) });
  d.owners[0].tunnel.fetchRoster.mockRejectedValueOnce(new Error('cut'));
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBeNull();
  expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later);
  expect(d.asked).toEqual(['Air', 'Air']);
  d.dashboard.dispose();
});

it('the refusal of an older computer, as it comes through the real client, ends the questions to it', async () => {
  // The body is the one that security.test.ts of the computer gets for an unknown command.
  const request = vi.fn(async () => ({ status: 403, body: { error: 'permission_denied', code: 'permission_denied', outcomeUnknown: false } }));
  const lost = vi.fn(), runtime = { state: () => ({ status: 'ready' }), request, disconnected: lost, epoch: () => 'e' } as unknown as SecureEndpointRuntime;
  const client = new LocalBrowserClient({ port: 1, bridgeId: 'Old' }, { bridgeId: 'Old', ownerId: 'o' } as unknown as BrowserBootstrap, vi.fn(), vi.fn(), undefined, runtime, async () => ({}));
  const d = await open(['Old'], { Old: () => 'silent' });
  Object.assign(d.owners[0], { client });
  for (let i = 0; i < 3; i++) expect(await d.dashboard.rosterFromOpenSession(signal())).toBe(d.later);
  expect(request).toHaveBeenCalledOnce(); expect(d.fetched).toEqual(['Old', 'Old', 'Old']); expect(lost).not.toHaveBeenCalled();
  d.dashboard.dispose(); client.close();
});

it.each(['expired', 'replayed', 'capacity_exceeded'])('a passing refusal, %s, as it comes through the real client, ends nothing', async code => {
  const request = vi.fn(async () => ({ status: 403, body: { error: code, code, outcomeUnknown: false } }));
  const runtime = { state: () => ({ status: 'ready' }), request, disconnected: vi.fn(), epoch: () => 'e' } as unknown as SecureEndpointRuntime;
  const client = new LocalBrowserClient({ port: 1, bridgeId: 'Air' }, { bridgeId: 'Air', ownerId: 'o' } as unknown as BrowserBootstrap, vi.fn(), vi.fn(), undefined, runtime, async () => ({}));
  const d = await open(['Air'], { Air: () => 'silent' });
  Object.assign(d.owners[0], { client });
  for (let i = 0; i < 2; i++) expect(await d.dashboard.rosterFromOpenSession(signal())).toBe('later');
  expect(request).toHaveBeenCalledTimes(2); expect(d.fetched).toEqual([]);
  d.dashboard.dispose(); client.close();
});
