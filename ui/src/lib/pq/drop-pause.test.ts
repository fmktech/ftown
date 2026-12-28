// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { DeviceConnection } from './workspace-connection';
import type { BrowserSession } from '../../../../bridge/src/workspace/pq/session-client';
import { openDirectCarrier } from './direct-carrier';
import { workspaceDashboardTransport, type Waiting } from './dashboard-transport';
import { DropPause, HURRY_AGAIN_MS } from './drop-pause';

const recent = vi.hoisted(() => ({ requests: 0 }));
vi.mock('../../../../bridge/src/workspace/pq/broker-gate', async original => ({ ...await original<object>(), recentBrokerRequests: () => recent.requests }));
vi.mock('./web-reach', () => ({ webSilent: () => false, onWebBack: () => () => {} }));
vi.mock('./direct-carrier', () => ({ openDirectCarrier: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); recent.requests = 0; });

/** One computer over the relay. `lives`: how long each connection stands; `refuse`: how many of the next dials fail. */
function line(lives: () => number, options: { direct?: boolean; shown?: boolean; opensIn?: number } = {}) {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const controller = new AbortController(), start = Date.now();
  const s = { dials: [] as number[], refuse: 0, connectedMs: 0, waits: [] as Waiting[], drop: () => {}, controller };
  const link = () => {
    const opened = Date.now();
    let ended = false; const listeners: (() => void)[] = [];
    const end = () => { if (ended) return; ended = true; s.connectedMs += Date.now() - opened; for (const listener of listeners) listener(); };
    s.drop = end;
    setTimeout(end, lives());
    const session = { rpc: vi.fn(), ping: () => new Promise<void>(() => {}), unlockState: { unlocked: true, until: Date.now() + 86_400_000 }, onLocked() {},
      onClose(listener: () => void) { listeners.push(listener); } } as unknown as BrowserSession;
    return { close() {}, session, authenticate: async () => ({ ...session, onClose() {}, close() {} }) } as unknown as DeviceConnection;
  };
  if (options.direct) vi.mocked(openDirectCarrier).mockResolvedValue({ onInterrupted() {}, heardAt: 0 } as never);
  else vi.mocked(openDirectCarrier).mockRejectedValue(new Error('no direct way'));
  const transport = workspaceDashboardTransport(link(), controller.signal, {
    reconnect: async () => {
      s.dials.push(Date.now() - start);
      await new Promise(resolve => setTimeout(resolve, options.opensIn ?? 1_000));
      if (s.refuse > 0) { s.refuse--; throw new Error('Session refused: unknown'); }
      return link();
    },
    changed() {}, locked() {}, unavailable() {}, waiting: waiting => { s.waits.push(waiting); }, shown: () => !!options.shown });
  return { ...s, state: s, transport, pass: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}
const MINUTE = 60_000;

it.each([[20, 70], [50, 85]])('a line that breaks every %i s is connected for most of the time (%i of 100)', async (seconds, percent) => {
  const s = line(() => seconds * 1_000);
  try {
    await s.pass(10 * MINUTE); s.state.drop();
    expect(s.state.connectedMs / (10 * MINUTE) * 100).toBeGreaterThan(percent);
  } finally { s.controller.abort(); }
});

it.each([2_000, 5_000, 9_000])('on a slow line, where opening takes 10 s, one that then lives %i ms is dialled again without a pause', async life => {
  const s = line(() => life, { opensIn: 10_000 });
  try {
    await s.pass(10 * MINUTE);
    const gaps = s.dials.slice(1).map((at, i) => Math.round((at - s.dials[i]) / 100) * 100).slice(5);
    expect(gaps.length).toBeGreaterThan(20);
    expect(new Set(gaps)).toEqual(new Set([10_000 + life])); expect(s.waits).toEqual([]);
  } finally { s.controller.abort(); }
});

it('many requests keep a pause also where opening takes long', () => {
  const pause = new DropPause(() => true);
  for (let i = 0; i < 8; i++) pause.after(9_000, false, 10_000);
  expect(pause.after(9_000, false, 10_000)).toBeGreaterThanOrEqual(3_500);
});

it('a connection that never lasts is dialled as rarely as before', async () => {
  const s = line(() => 100);
  try {
    await s.pass(10 * MINUTE);
    expect(s.dials.length).toBeLessThanOrEqual(11);
  } finally { s.controller.abort(); }
});

it('a computer that ends each connection after 12 s is not dialled all the time', async () => {
  const s = line(() => 12_000);
  try {
    await s.pass(20 * MINUTE);
    for (let minute = 1; minute < 20; minute++) expect(s.dials.filter(at => at >= minute * MINUTE && at < (minute + 1) * MINUTE).length).toBeLessThanOrEqual(3);
  } finally { s.controller.abort(); }
});

it('after many requests the pause is longer', async () => {
  const s = line(() => 20_000); recent.requests = 16;
  try {
    await s.pass(10 * MINUTE);
    const last = s.dials.slice(-2);
    expect(last[1] - last[0]).toBe(35_000); // 20 s connected, 15 s until it stands again
  } finally { s.controller.abort(); }
});

it('the reserve behind a direct connection is not dialled more often', async () => {
  const s = line(() => 20_000, { direct: true });
  try {
    await s.pass(30 * MINUTE);
    expect(s.dials.length).toBeLessThanOrEqual(15); expect(s.waits).toEqual([]);
  } finally { s.controller.abort(); }
});

it('failed tries after a line that was in use begin at two seconds and never pause for more than ten', async () => {
  let life = 20_000;
  const s = line(() => life);
  try {
    await s.pass(5 * MINUTE);
    while (!s.dials.length || Date.now() % 100) await s.pass(1);
    s.state.drop(); s.state.refuse = 7; const from = s.dials.length;
    await s.pass(90_000);
    const gaps = s.dials.slice(from).map((at, i, all) => i ? Math.round((at - all[i - 1]) / 1_000) - 1 : 0).slice(1, 7);
    expect(gaps).toEqual([2, 4, 8, 10, 10, 10]);
  } finally { life = 0; s.controller.abort(); }
});

it('somebody who types into a line that was in use waits for nothing, in each pause again', async () => {
  const s = line(() => 20_000);
  try {
    await s.pass(5 * MINUTE);
    for (let round = 0; round < 3; round++) {
      while (!s.transport.open) await s.pass(10);
      while (s.transport.open) await s.pass(10); // the pause of 8 s begins
      await s.pass(500);
      const before = s.dials.length;
      s.transport.hurry(); s.transport.hurry(); await s.pass(1);
      expect(s.dials.length - before).toBe(1);
      await s.pass(1_000); expect(s.transport.open).toBe(true);
    }
  } finally { s.controller.abort(); }
});

it('typing into a connection that never lasts does not make it dial at once each time', async () => {
  const s = line(() => 100);
  try {
    await s.pass(5 * MINUTE);
    const before = s.dials.length;
    for (let second = 0; second < 300; second++) { s.transport.hurry(); await s.pass(1_000); }
    expect(s.dials.length - before).toBeLessThanOrEqual(300_000 / HURRY_AGAIN_MS + 1);
    expect(s.dials.length - before).toBeGreaterThanOrEqual(5);
  } finally { s.controller.abort(); }
});

it('a long pause is told, and also that somebody asked for less', async () => {
  const s = line(() => 100);
  try {
    await s.pass(20_000); expect(s.waits).toEqual([]);
    while (!s.waits.length) await s.pass(1_000);
    expect(s.waits).toEqual(['long']);
    s.transport.hurry(); expect(s.waits).toEqual(['long', 'asked']);
    await s.pass(1); expect(s.waits).toEqual(['long', 'asked', false]);
    await s.pass(3_000); expect(s.waits.at(-1)).toBe('long');
    s.transport.hurry(); await s.pass(5_000); expect(s.waits.at(-1)).toBe('asked'); // not yet: only so often
  } finally { s.controller.abort(); }
});

it.each([[true, 1], [false, 0]])('coming back to the page dials the computer that is shown (%s)', async (shown, dials) => {
  const s = line(() => 100, { shown });
  let hidden = false; vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  try {
    while (!s.waits.length) await s.pass(1_000);
    const before = s.dials.length, turn = (to: boolean) => { hidden = to; document.dispatchEvent(new Event('visibilitychange')); };
    turn(true); await s.pass(1_000); s.transport.hurry(); await s.pass(10); expect(s.dials.length).toBe(before);
    turn(false); await s.pass(1); expect(s.dials.length - before).toBe(dials);
  } finally { s.controller.abort(); }
});

it.each([[false, 16], [true, 32]])('early ends are forgotten once a connection was in use (busy: %s)', (busy, seconds) => {
  const pause = new DropPause(() => busy);
  for (let i = 0; i < 8; i++) pause.after(1_000, false);
  pause.after(20_000, false);
  expect(pause.after(1_000, false)).toBeLessThanOrEqual(seconds * 1_100);
});

it('two pages whose connections break together do not dial together', () => {
  const pause = () => { const one = new DropPause(() => false); one.after(20_000, false); one.after(20_000, false); one.after(20_000, false); return one.after(20_000, false); };
  const all = Array.from({ length: 20 }, pause);
  expect(Math.min(...all)).toBeGreaterThanOrEqual(3_600); expect(Math.max(...all)).toBeLessThanOrEqual(4_400);
  expect(new Set(all).size).toBeGreaterThan(15);
});
