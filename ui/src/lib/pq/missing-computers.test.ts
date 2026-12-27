// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateEndpoint } from '@security/crypto';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import { BrokerCooldownError } from '../../../../bridge/src/workspace/pq/broker-gate';
import type { StoredDevice } from './device-store';
import { LOCAL_WAYS_STORAGE_KEY, parseLocalWay, rememberLocalWay } from './local-dial';
import { noteSeen } from './seen-computers';
import { openDeviceSession, type DeviceConnection } from './workspace-connection';
import { FRONT_AGAIN_MS, WorkspaceDashboard } from './workspace-dashboard';

const web = vi.hoisted(() => ({ silent: false, trouble: false, reach: new Set<() => void>(), back: new Set<() => void>() }));
vi.mock('./web-reach', () => ({ askWeb: async () => {}, suspectOutage() {}, webSilent: () => web.silent, webTrouble: () => web.trouble,
  onWebReach(listener: () => void) { web.reach.add(listener); return () => web.reach.delete(listener); }, onWebBack(listener: () => void) { web.back.add(listener); return () => web.back.delete(listener); } }));
vi.mock('./direct-carrier', () => ({ openDirectCarrier: vi.fn(() => new Promise(() => {})) }));
vi.mock('./workspace-connection', async actual => ({ ...await actual<typeof import('./workspace-connection')>(), openDeviceSession: vi.fn(), rosterAwaited: () => false }));

const dial = vi.mocked(openDeviceSession), hidden = vi.spyOn(document, 'hidden', 'get');
let dashboard: WorkspaceDashboard, started = 0, ids: string[] = [];
/** The seconds at which each computer was dialled, with the way when it is not every one. */
const dialled = (name: string) => tries.filter(entry => entry.name === name).map(({ at, reach }) => reach === 'any' ? Math.round((at - started) / 1000) : `${reach} ${Math.round((at - started) / 1000)}`);
let tries: { name: string; at: number; reach: string }[] = [];
const fails = (error: () => Error = () => new Error('no answer')) => dial.mockImplementation(async (_device, member, _signal, reach = 'any') => { tries.push({ name: member.bridgeId!, at: Date.now(), reach }); throw error(); });
const emit = (listeners: Set<() => void>) => { for (const listener of listeners) listener(); };
const front = () => document.dispatchEvent(new Event('visibilitychange'));
const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

async function open(names: string[]) {
  const workspaceId = '00000000-0000-4000-8000-000000000009';
  const device = { workspaceId, endpoint: await generateEndpoint(workspaceId, 'browser') } as StoredDevice;
  const members: WorkspaceMember[] = await Promise.all(names.map(async label => { const { endpoint } = await generateEndpoint(workspaceId, 'bridge');
    return { role: 'bridge', id: endpoint.id, endpoint, bridgeId: label, label, publicKey: endpoint.publicKey, rendezvousGrantDigest: endpoint.id }; }));
  const roster: WorkspaceSnapshot = { workspaceId, head: 'h', generation: 1, revision: 1, policy: 'strict', writerId: members[0].id, leaseUntil: Date.now() + 86_400_000, accounts: [], members, revoked: [], delegationVersion: 4 };
  ids = members.map(({ id }) => id);
  vi.useFakeTimers(); started = Date.now(); tries = [];
  dashboard = new WorkspaceDashboard(device, roster);
  dashboard.connectAvailable(); await wait(0);
  return { members, roster };
}
beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0); hidden.mockReturnValue(false); web.silent = web.trouble = false; localStorage.clear(); fails(); });
afterEach(() => { dashboard.dispose(); expect([web.reach.size, web.back.size]).toEqual([0, 0]); vi.useRealTimers(); dial.mockReset(); });

it('one that was here within the last hour gets a few quick tries, one that is simply off gets one', async () => {
  noteSeen(['laptop']);
  await open(['laptop', 'server']); await wait(400);
  expect(dialled('laptop')).toEqual([0, 5, 20, 65, 125, 245]);
  expect(dialled('server')).toEqual([0, 15, 75, 195]);
});

it('after a sign of an outage all get the quick tries', async () => {
  web.trouble = true; await open(['server']); await wait(70);
  expect(dialled('server')).toEqual([0, 5, 20, 65]);
});

it('the internet is back: every missing computer at once, also one whose last try is still waiting', async () => {
  await open(['laptop', 'server']); await wait(300);
  let end = () => {};
  dial.mockImplementationOnce(async (_device, member) => { tries.push({ name: member.bridgeId!, at: Date.now(), reach: 'any' }); await new Promise<void>(resolve => { end = resolve; }); throw new Error('from before'); });
  await wait(135); // the laptop's try at 435 s hangs
  expect(dialled('laptop').at(-1)).toBe(435);
  tries = []; started = Date.now(); emit(web.back); await wait(0);
  expect(dialled('server')).toEqual([0]); expect(dialled('laptop')).toEqual([]);
  await wait(2); end(); await wait(100);
  expect(dialled('laptop')).toEqual([7, 22, 67]); expect(dialled('server')).toEqual([0, 5, 20, 65]);
});

it('a refusal inside the page is no try: it goes on when the pause ends, with nothing used up', async () => {
  web.trouble = true;
  let refused = true;
  dial.mockImplementation(async (_device, member) => { tries.push({ name: member.bridgeId!, at: Date.now(), reach: 'any' }); throw refused ? new BrokerCooldownError(Date.now() + 40_000) : new Error('no answer'); });
  await open(['laptop']); refused = false; await wait(120);
  expect(dialled('laptop')).toEqual([0, 40, 45, 60, 105]);
});

it('asks nothing while hidden; at the front again a new series, once a minute at most', async () => {
  noteSeen(['laptop']); await open(['laptop', 'server']); await wait(300); tries = [];
  hidden.mockReturnValue(true); front(); await wait(3_000); expect(tries).toEqual([]);
  noteSeen(['laptop']); hidden.mockReturnValue(false); started = Date.now(); front(); await wait(30); front(); await wait(20);
  expect(dialled('laptop')).toEqual([0, 5, 20]);
  expect(dialled('server')).toEqual([0]); // its long pause was over; nothing more for one that is off
  await wait(FRONT_AGAIN_MS / 1000); tries = []; started = Date.now(); front(); await wait(1); expect(dialled('laptop')).toEqual([0]);
});

it('without internet it looks for computers with a known address in the own network, less often after ten tries', async () => {
  await open(['laptop', 'server']);
  rememberLocalWay(ids[0], parseLocalWay({ port: 4000, fingerprint: Array(32).fill('AB').join(':'), addresses: ['192.168.1.5'] }, 'A'.repeat(43)));
  expect(localStorage.getItem(LOCAL_WAYS_STORAGE_KEY)).toContain('192.168.1.5');
  await wait(1_000); tries = []; started = Date.now(); web.silent = true; emit(web.reach); await wait(600);
  expect(dialled('laptop').filter(entry => typeof entry === 'string')).toEqual([30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 420, 540].map(at => `local ${at}`));
  expect(dialled('server').every(entry => typeof entry === 'number')).toBe(true);
  // These looks do not touch the pauses of the way over the internet, which go on as ever.
  web.silent = false; emit(web.reach); tries = []; await wait(400);
  expect(dialled('laptop')).toEqual([875]); expect(dialled('server')).toEqual([875]); // 1875 s after the opening, for both
});

it('a locked computer waits for a person', async () => {
  dial.mockImplementation(async (_device, member) => { tries.push({ name: member.bridgeId!, at: Date.now(), reach: 'any' });
    return { snapshot: dashboard.getRoster(), session: { unlockState: { unlocked: false } }, close() {} } as unknown as DeviceConnection; });
  web.trouble = true; await open(['laptop']); emit(web.back); await wait(3_000);
  expect(dialled('laptop')).toEqual([0]); expect(dashboard.snapshot()[0].needsUnlock).toBe(true);
});

it('two computers that are off and ten openings within an hour cost few requests', async () => {
  let requests = 0;
  for (let opening = 0; opening < 10; opening++) {
    await open(['laptop', 'server']); await wait(20); hidden.mockReturnValue(true); await wait(340);
    requests += tries.length; dashboard.dispose(); vi.useRealTimers(); hidden.mockReturnValue(false);
  }
  await open(['laptop', 'server']);
  // One more for each computer and opening than before.
  expect(requests).toBe(40);
});

it('a look in the own network is not shown as connecting, and a person who presses Connect does not wait for it', async () => {
  const { members } = await open(['laptop']);
  rememberLocalWay(ids[0], parseLocalWay({ port: 4000, fingerprint: Array(32).fill('AB').join(':'), addresses: ['192.168.1.5'] }, 'A'.repeat(43)));
  await wait(100); web.silent = true; emit(web.reach); let look: AbortSignal | undefined;
  dial.mockImplementationOnce(async (_device, _member, signal, reach) => { expect(reach).toBe('local'); look = signal; return new Promise(() => {}); });
  await wait(30); expect(look?.aborted).toBe(false); expect(dashboard.snapshot()[0].connecting).toBe(false);
  const person = new AbortController(); expect(dashboard.reserveConnection(members[0], person)).toBe(true);
  expect(look!.aborted).toBe(true); expect(dashboard.snapshot()[0].connecting).toBe(true);
  expect(dashboard.reserveConnection(members[0], new AbortController(), true)).toBe(false); expect(person.signal.aborted).toBe(false);
});
