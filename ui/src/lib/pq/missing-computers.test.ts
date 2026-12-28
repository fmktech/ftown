// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateEndpoint } from '@security/crypto';
import type { WorkspaceMember, WorkspaceSnapshot } from '../../../../bridge/src/workspace/pq/ledger-core';
import { BrokerCooldownError } from '../../../../bridge/src/workspace/pq/broker-gate';
import type { StoredDevice } from './device-store';
import { LOCAL_WAYS_STORAGE_KEY, parseLocalWay, rememberLocalWay } from './local-dial';
import { noteSeen } from './seen-computers';
import { openDeviceSession, type DeviceConnection } from './workspace-connection';
import { FRONT_AGAIN_MS, SHOWN_FIRST_MS, WorkspaceDashboard } from './workspace-dashboard';

const web = vi.hoisted(() => ({ silent: false, trouble: false, reach: new Set<() => void>(), back: new Set<() => void>() }));
vi.mock('./web-reach', () => ({ askWeb: async () => {}, suspectOutage() {}, webSilent: () => web.silent, webTrouble: () => web.trouble,
  onWebReach(listener: () => void) { web.reach.add(listener); return () => web.reach.delete(listener); }, onWebBack(listener: () => void) { web.back.add(listener); return () => web.back.delete(listener); } }));
vi.mock('./direct-carrier', () => ({ openDirectCarrier: vi.fn(() => new Promise(() => {})) }));
vi.mock('./workspace-connection', async actual => ({ ...await actual<typeof import('./workspace-connection')>(), openDeviceSession: vi.fn(), rosterAwaited: () => false }));

/** How many tabs of this browser are connected, and how often the page asked. */
const tabs = vi.hoisted(() => ({ connected: 0, looks: 0 }));
vi.mock('./open-tabs', async actual => { const real = await actual<typeof import('./open-tabs')>(); return { ...real, onTabClosed: (id: string, closed: () => void, before?: number) => real.onTabClosed(id, closed, before, async () => { tabs.looks++; return tabs.connected; }) }; });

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
  return { device, members, roster };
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

const turnedAway = () => new Error('Session refused: unknown');
it('a computer that turned this tab away is tried again soon when another tab is closed, one that is off is not', async () => {
  tabs.connected = 5;
  dial.mockImplementation(async (_device, member) => { tries.push({ name: member.bridgeId!, at: Date.now(), reach: 'any' }); throw member.bridgeId === 'laptop' ? turnedAway() : new Error('no answer'); });
  await open(['laptop', 'server']); await wait(300);
  expect(dialled('laptop')).toEqual([0, 15, 75, 195]); // other tabs that stay open change nothing
  tries = []; started = Date.now(); tabs.connected = 4; await wait(100);
  expect(dialled('laptop')).toEqual([1, 16, 76]); expect(dialled('server')).toEqual([]);
  vi.mocked(Math.random).mockReturnValue(0.9); // several tabs do not ask in the same moment
  tries = []; started = Date.now(); tabs.connected = 3; await wait(1.5); expect(tries).toEqual([]);
  await wait(1); expect(dialled('laptop')).toEqual([2]);
});

it('a tab that has crashed: its place is free only after some seconds, and the missing computer is there soon after', async () => {
  tabs.connected = 5; let roomAt = Infinity, inAt: number | undefined;
  dial.mockImplementation(async (_device, member) => { tries.push({ name: member.bridgeId!, at: Date.now(), reach: 'any' }); if (Date.now() < roomAt) throw turnedAway(); inAt ??= Date.now(); return new Promise(() => {}); });
  await open(['laptop']); await wait(500);
  const crash = Date.now(); roomAt = crash + 11_000; tabs.connected = 4; await wait(30);
  expect(inAt! - crash).toBeLessThan(30_000);
});

it('a try that is under way when the tab is closed is not repeated, and when it is refused the next one comes soon', async () => {
  tabs.connected = 5; fails(turnedAway); await open(['laptop']); await wait(430);
  dial.mockImplementationOnce(async (_device, member) => { tries.push({ name: member.bridgeId!, at: Date.now(), reach: 'any' }); await new Promise(resolve => setTimeout(resolve, 10_000)); throw turnedAway(); });
  await wait(6); tries = []; started = Date.now(); tabs.connected = 4; await wait(60);
  expect(dialled('laptop')).toEqual([24]);
});

it('another tab took the place: the usual tries are not put off by the one for the closed tab', async () => {
  tabs.connected = 5; fails(turnedAway); await open(['laptop']); await wait(500);
  tries = []; started = Date.now(); tabs.connected = 4; await wait(200);
  expect(dialled('laptop')).toEqual([1, 16, 76, 196]);
});

it('two tabs that each got only one of two computers both ask for the other one, and only for that', async () => {
  tabs.connected = 5;
  let refused = 'server';
  // The one that lets the tab in is still being opened here: neither missing nor asked again.
  dial.mockImplementation(async (_device, member) => { tries.push({ name: member.bridgeId!, at: Date.now(), reach: 'any' }); if (member.bridgeId !== refused) await new Promise(() => {}); throw turnedAway(); });
  const { device, roster } = await open(['laptop', 'server']);
  refused = 'laptop'; const other = new WorkspaceDashboard(device, roster);
  try {
    other.connectAvailable(); await wait(3);
    refused = ''; tries = []; tabs.connected = 4; await wait(3);
    expect(tries.map(({ name }) => name).sort()).toEqual(['laptop', 'server']);
  } finally { other.dispose(); }
});

it('a tab that is hidden does nothing, and looks again at the front', async () => {
  tabs.connected = 5; fails(turnedAway); await open(['laptop']); await wait(80);
  tries = []; hidden.mockReturnValue(true); await wait(2); tabs.looks = 0; tabs.connected = 4; await wait(20); expect([tries, tabs.looks]).toEqual([[], 0]);
  hidden.mockReturnValue(false); started = Date.now(); await wait(2); expect(dialled('laptop')).toEqual([1]);
});

it('a browser that cannot count its tabs goes on as before', async () => {
  tabs.connected = 0; fails(turnedAway); await open(['laptop']); await wait(300);
  expect(dialled('laptop')).toEqual([0, 15, 75, 195]);
});

it('does not look at the tabs unless a computer turned this one away, and no longer once it only is silent', async () => {
  tabs.connected = 5; await open(['laptop']); tabs.looks = 0; await wait(60); expect(tabs.looks).toBe(0);
  fails(turnedAway); await wait(20); expect(dialled('laptop').at(-1)).toBe(75); expect(tabs.looks).toBeGreaterThan(3);
  fails(); await wait(120); expect(dialled('laptop').at(-1)).toBe(195);
  tabs.looks = 0; tabs.connected = 1; await wait(20); expect(tabs.looks).toBe(0); expect(dialled('laptop').at(-1)).toBe(195);
});

it('a try that the page itself holds back is no answer: the refusal before it still counts', async () => {
  tabs.connected = 5; fails(turnedAway); await open(['laptop']); await wait(10);
  fails(() => new BrokerCooldownError(Date.now() + 200_000)); await wait(10); expect(dialled('laptop')).toEqual([0, 15]);
  tries = []; started = Date.now(); tabs.connected = 4; await wait(3); expect(dialled('laptop')).toEqual([1]);
});

it('stops looking at the tabs when the dashboard ends', async () => {
  tabs.connected = 5; fails(turnedAway); await open(['laptop']); await wait(3); expect(tabs.looks).toBeGreaterThan(0);
  dashboard.dispose(); tabs.looks = 0; await wait(10); expect(tabs.looks).toBe(0);
});

const screen = { screen: () => null, drawn() {}, heldInput() {}, unsent() {} };
/** All computers are asked again at the same moment; for each the milliseconds until it was dialled. */
async function allAgain(meanwhile = () => {}) {
  tries = []; started = Date.now(); emit(web.back); await vi.advanceTimersByTimeAsync(SHOWN_FIRST_MS / 2);
  meanwhile(); await vi.advanceTimersByTimeAsync(1_000);
  return Object.fromEntries(tries.map(({ name, at }) => [name, at - started]));
}

it.each([['laptop'], ['server'], ['desk']])('the computer whose terminal is on the page is asked first, wherever it stands in the list (%s)', async name => {
  const others = ['laptop', 'server', 'desk'].filter(other => other !== name);
  await open(['laptop', 'server', 'desk']); await wait(300);
  dashboard.terminals.showTerminal('one', name, screen); await wait(20);
  const at = await allAgain();
  expect(tries[0].name).toBe(name); expect(at[name]).toBe(0); expect(others.map(other => at[other])).toEqual([SHOWN_FIRST_MS, SHOWN_FIRST_MS]);
});

it('with no terminal on the page, or after it was left, all are asked at once', async () => {
  await open(['laptop', 'server']); await wait(300);
  expect(await allAgain()).toEqual({ laptop: 0, server: 0 });
  const leave = dashboard.terminals.showTerminal('one', 'server', screen); await wait(1); leave(); await wait(300);
  expect(await allAgain()).toEqual({ laptop: 0, server: 0 });
});

it('the others do not wait for an answer of the shown one, and not longer when another terminal is opened meanwhile', async () => {
  await open(['laptop', 'server', 'desk']); await wait(300);
  const leave = dashboard.terminals.showTerminal('one', 'laptop', screen); await wait(20);
  dial.mockImplementation(async (_device, member) => { tries.push({ name: member.bridgeId!, at: Date.now(), reach: 'any' }); return new Promise(() => {}); });
  expect(await allAgain(() => { leave(); dashboard.terminals.showTerminal('two', 'server', screen); })).toEqual({ laptop: 0, server: SHOWN_FIRST_MS, desk: SHOWN_FIRST_MS });
});

it('one that is given up before its turn is not dialled', async () => {
  await open(['laptop', 'server']); await wait(300);
  dashboard.terminals.showTerminal('one', 'laptop', screen); await wait(20);
  expect(await allAgain(() => dashboard.dispose())).toEqual({ laptop: 0 });
});

it('without internet nobody waits', async () => {
  await open(['laptop', 'server']); await wait(300);
  dashboard.terminals.showTerminal('one', 'laptop', screen); await wait(20); web.silent = true;
  expect(await allAgain()).toEqual({ laptop: 0, server: 0 });
});
