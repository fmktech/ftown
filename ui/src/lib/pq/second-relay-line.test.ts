// @vitest-environment jsdom
/** The device has got another address: the relay's old connection is dead without a word, and a direct one as well. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeviceConnection } from './workspace-connection';
import { openDirectCarrier } from './direct-carrier';
import { BESIDE_AFTER_MS, BESIDE_AGAIN_MS, BESIDE_NEEDLESS_MS, INTERRUPTED_WITH_RELAY_MS, SILENT_RELAY_MS, workspaceDashboardTransport } from './dashboard-transport';

vi.mock('./web-reach', () => ({ webSilent: () => false, onWebBack: () => () => {} }));
vi.mock('./direct-carrier', () => ({ openDirectCarrier: vi.fn() }));
let hidden = false;
beforeEach(() => { vi.useFakeTimers(); hidden = false; vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.resetAllMocks(); });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function page(options: { direct?: boolean; shown?: boolean; local?: boolean; nearby?: boolean } = {}) {
  const controller = new AbortController(), events: string[] = [], unlockState = { unlocked: true, until: Date.now() + 86_400_000 };
  let nextLocked = false;
  const session = (name: string) => {
    let ended = () => {};
    const it = { name, unlockState: nextLocked ? { unlocked: false as const } : unlockState, heardAt: Date.now(), pings: 0, onLocked() {}, onClose(fn: () => void) { ended = fn; }, ping: async () => { it.pings++; return new Promise<void>(() => {}); },
      rpc: async () => ({ status: 200, body: name }), openSocket: () => new Promise<never>(() => {}), close() { events.push(name + ' closed'); ended(); }, hear() { it.heardAt = Date.now(); }, echoAt: 0, echo() { it.echoAt = Date.now(); }, drop: () => ended() };
    return it;
  };
  const line = { heardAt: Date.now(), received: 0 as number | undefined, roundTripMs: 0, onInterrupted() {}, async traffic() { return { received: this.received, roundTripMs: this.roundTripMs }; } };
  const direct = session('direct'), relay = session('relay');
  if (options.direct) vi.mocked(openDirectCarrier).mockResolvedValueOnce(line as never);
  const attempt = Promise.withResolvers<never>();
  vi.mocked(openDirectCarrier).mockReturnValue(attempt.promise);
  let nextDirect = direct;
  const link = (over: ReturnType<typeof session>) => ({ session: over, lineHeardAt: () => over.echoAt, local: options.local, close: () => { over.close(); }, authenticate: async () => nextDirect }) as unknown as DeviceConnection;
  const dials: { stand(name?: string): Promise<ReturnType<typeof session>>; fail(): Promise<unknown>; at: number }[] = [];
  const reconnect = vi.fn(() => { const dial = Promise.withResolvers<DeviceConnection>(); dials.push({ at: Date.now(),
    async stand(name = 'new relay') { const next = session(name); dial.resolve(link(next)); await pass(0); return next; }, fail() { dial.reject(new Error('no network')); return pass(0); } }); return dial.promise; });
  const locked = vi.fn();
  const transport = workspaceDashboardTransport(link(relay), controller.signal, { reconnect, locked, unavailable() {}, shown: () => options.shown ?? true,
    changed: path => { events.push(path); }, relayReplaced: () => { events.push('terminals over the new one'); }, others: () => { events.push('others'); }, interrupted: silent => { if (silent) events.push('held'); }, ...(options.nearby && { nearby: () => null }) });
  await pass(1); events.splice(0);
  return { nextDirect: (name: string) => { nextDirect = session(name); }, directNow: () => { attempt.resolve({ ...line, heardAt: Date.now() } as never); return pass(1); }, attempts: vi.mocked(openDirectCarrier).mock, noDirect: () => { attempt.reject(new Error('no direct way')); }, lockNext: () => { nextLocked = true; }, transport, events, relay, direct, line, reconnect, dials, locked, end: () => controller.abort(), via: async () => (await transport.request('/api/security/envelope', {})) };
}

it('relay only: asks, dials beside after 3 s without a word, and leaves the old one only when the new one stands', async () => {
  const p = await page();
  p.transport.unheard(); p.transport.unheard();
  expect(p.relay.pings).toBe(1);
  await pass(BESIDE_AFTER_MS - 1); expect(p.reconnect).not.toHaveBeenCalled();
  await pass(1); expect(p.reconnect).toHaveBeenCalledExactlyOnceWith('relay');
  await pass(5_000); expect(p.events).toEqual([]); expect(await p.via()).toBe('relay'); expect(p.transport.over).toBe(p.relay);
  const next = await p.dials[0].stand(); expect(p.transport.over).toBe(next);
  // Never "Reconnecting": the computer stays in the lists.
  expect(p.events).toEqual(['terminals over the new one', 'relay closed', 'others']); expect(await p.via()).toBe('new relay');
  p.end();
});

it('an old connection that answers in time stays, without a dial', async () => {
  const p = await page();
  p.transport.unheard(); await pass(BESIDE_AFTER_MS - 1); p.relay.hear(); await pass(60_000);
  expect(p.reconnect).not.toHaveBeenCalled(); expect(p.events).toEqual([]);
  p.end();
});

it('a slow line that brings a large screen in one piece after the question: the old one stays, the new one is ended', async () => {
  const p = await page();
  p.transport.unheard(); await pass(BESIDE_AFTER_MS + 500); p.relay.hear();
  await p.dials[0].stand();
  expect(p.events).toEqual(['new relay closed']); expect(await p.via()).toBe('relay');
  // Not again and again: a pause, and then a new question first.
  p.events.splice(0);
  for (let s = 0; s < 25; s++) { p.transport.unheard(); await pass(1_000); }
  expect(p.reconnect).toHaveBeenCalledOnce();
  await pass(BESIDE_NEEDLESS_MS); expect(p.reconnect).toHaveBeenCalledTimes(2);
  p.end();
});

it('the pause after a needless dial doubles, and begins anew once a dial was needed', async () => {
  const p = await page(), gaps: number[] = [];
  /** Typed input keeps getting no answer until the page dials. */
  const dialled = async () => { const n = p.dials.length, from = Date.now(); while (p.dials.length === n) { p.transport.unheard(); await pass(500); } gaps.push(p.dials[n].at - from); return p.dials[n]; };
  for (let i = 0; i < 4; i++) { const dial = await dialled(); p.relay.hear(); await dial.stand(); }
  const needed = await (await dialled()).stand('second');
  const dial = await dialled(); needed.hear(); await dial.stand('third'); await dialled();
  expect(gaps.map(ms => Math.round(ms / 1_000))).toEqual([3, 30, 60, 120, 240, 3, 30]);
  p.end();
});

it('without a network the dial fails: again after 3, 6, 12 s, and the old connection stays meanwhile', async () => {
  const p = await page();
  p.transport.unheard(); await pass(BESIDE_AFTER_MS);
  for (const [i, pause] of [BESIDE_AGAIN_MS, 2 * BESIDE_AGAIN_MS, 4 * BESIDE_AGAIN_MS].entries()) {
    await p.dials[i].fail(); await pass(pause - 1); expect(p.dials).toHaveLength(i + 1); await pass(1); expect(p.dials).toHaveLength(i + 2);
  }
  expect(p.events).toEqual([]);
  await p.dials[3].stand(); expect(await p.via()).toBe('new relay');
  p.end();
});

it('with a direct connection: both are asked at once, and the silent direct one ends 3.5 s after the question, not after the new relay', async () => {
  const p = await page({ direct: true });
  p.transport.unheard(); expect([p.relay.pings, p.direct.pings]).toEqual([1, 1]);
  await pass(BESIDE_AFTER_MS + 100); await p.dials[0].stand();
  expect(p.events).toEqual(['relay closed', 'others']); // the terminals are still on the direct one
  await pass(INTERRUPTED_WITH_RELAY_MS - BESIDE_AFTER_MS - 101); expect(p.events).toHaveLength(2);
  await pass(1); expect(p.events.slice(2)).toEqual(['direct closed', 'Encrypted relay']); expect(await p.via()).toBe('new relay');
  p.end();
});

it('with a direct connection: a single byte on it is an answer, before the dial and after it', async () => {
  const early = await page({ direct: true });
  early.transport.unheard(); await pass(1_000); early.line.received = 60; await pass(30_000); expect(early.reconnect).not.toHaveBeenCalled(); early.end();
  const late = await page({ direct: true });
  late.transport.unheard(); await pass(BESIDE_AFTER_MS + 100); await late.dials[0].stand(); late.line.received = 60; await pass(30_000);
  expect(late.events).toEqual(['relay closed', 'others']); expect(await late.via()).toBe('direct'); late.end();
});

it('a slow direct connection has the time of two round trips', async () => {
  const p = await page({ direct: true }); p.line.roundTripMs = 4_000;
  p.transport.unheard(); await pass(BESIDE_AFTER_MS + 100); await p.dials[0].stand();
  await pass(7_999 - BESIDE_AFTER_MS - 100); expect(p.events).not.toContain('direct closed'); await pass(1); expect(p.events).toContain('direct closed');
  p.end();
});

it.each([['a direct attempt is on its way', false], ['nothing is on its way', true]])('the old connection ends by itself during the dial, %s: the same dial is used, and no second one', async (_name, idle) => {
  const p = await page(); if (idle) p.noDirect();
  p.transport.unheard(); await pass(BESIDE_AFTER_MS + 100); p.relay.drop(); await pass(1_000);
  expect(p.events.splice(0)).toEqual(['relay closed', 'Reconnecting']);
  await p.dials[0].stand(); await pass(5_000);
  expect(p.reconnect).toHaveBeenCalledOnce(); expect(p.events).toEqual(['Encrypted relay']); expect(await p.via()).toBe('new relay');
  p.end();
});

it('the old connection ends by itself during a dial that then fails: dialled again as after any end', async () => {
  const p = await page(); p.noDirect();
  p.transport.unheard(); await pass(BESIDE_AFTER_MS + 100); p.relay.drop(); await pass(1); expect(p.reconnect).toHaveBeenCalledOnce();
  await p.dials[0].fail(); await pass(1); expect(p.reconnect).toHaveBeenCalledTimes(2);
  p.end();
});

it('the old connection stands and the new one is locked: the page says so', async () => {
  const p = await page();
  p.transport.unheard(); await pass(BESIDE_AFTER_MS); p.lockNext(); await p.dials[0].stand(); expect(p.locked).toHaveBeenCalledOnce(); expect(p.events).toEqual(['new relay closed']);
  p.end();
});

it('hidden page: no question and no dial, and time that passed while it was hidden does not count', async () => {
  const p = await page();
  p.transport.unheard(); await pass(1_000); hidden = true; document.dispatchEvent(new Event('visibilitychange')); await pass(60_000);
  expect(p.reconnect).not.toHaveBeenCalled(); p.transport.unheard(); await pass(10_000); expect(p.reconnect).not.toHaveBeenCalled(); expect(p.relay.pings).toBe(1);
  hidden = false; document.dispatchEvent(new Event('visibilitychange'));
  await pass(BESIDE_AFTER_MS - 1); expect(p.reconnect).not.toHaveBeenCalled(); await pass(1); expect(p.reconnect).toHaveBeenCalledOnce(); expect(p.relay.pings).toBe(2);
  p.end();
});

it('the device slept: a timer that comes late asks anew instead of dialling', async () => {
  const p = await page();
  p.transport.unheard(); vi.setSystemTime(Date.now() + 40_000); await pass(BESIDE_AFTER_MS);
  expect(p.reconnect).not.toHaveBeenCalled(); expect(p.relay.pings).toBe(2);
  await pass(1); p.relay.hear(); await pass(60_000); expect(p.reconnect).not.toHaveBeenCalled();
  p.end();
});

it('after a return to the page only the computer somebody looks at begins', async () => {
  for (const shown of [true, false]) {
    const p = await page({ shown });
    hidden = true; document.dispatchEvent(new Event('visibilitychange')); await pass(5_000); hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await pass(BESIDE_AFTER_MS + 1); expect(p.reconnect).toHaveBeenCalledTimes(shown ? 1 : 0); p.end();
  }
});

it('another computer had a dead connection: this one is asked within 2 s, and stays if it answers', async () => {
  const p = await page({ shown: false });
  p.transport.suspect(); await pass(2_000); expect(p.relay.pings).toBe(1); p.relay.hear(); await pass(30_000); expect(p.reconnect).not.toHaveBeenCalled(); p.end();
  const dead = await page({ shown: false });
  dead.transport.suspect(); await pass(2_000 + BESIDE_AFTER_MS); expect(dead.reconnect).toHaveBeenCalledOnce(); dead.end();
});

it('a new connection that is locked, or that comes after the end, is not used', async () => {
  const p = await page();
  p.transport.unheard(); await pass(BESIDE_AFTER_MS); p.end(); await p.dials[0].stand(); expect(p.events).toContain('new relay closed'); expect(p.events).not.toContain('others');
});

it('a short absence during the question: the time counts from the return', async () => {
  const p = await page();
  p.transport.unheard(); await pass(1_000); hidden = true; document.dispatchEvent(new Event('visibilitychange')); await pass(500); hidden = false; document.dispatchEvent(new Event('visibilitychange'));
  await pass(BESIDE_AFTER_MS - 1); expect(p.reconnect).not.toHaveBeenCalled(); await pass(1); expect(p.reconnect).toHaveBeenCalledOnce();
  p.end();
});

it('a browser that counts no bytes: a whole message on the direct connection is an answer', async () => {
  const p = await page({ direct: true }); p.line.received = undefined;
  p.transport.unheard(); await pass(1_000); p.line.heardAt = Date.now(); await pass(30_000); expect(p.reconnect).not.toHaveBeenCalled();
  p.end();
});

it('the connection in the own network has no relay to replace', async () => {
  const p = await page({ local: true });
  p.transport.unheard(); await pass(30_000); expect(p.relay.pings).toBe(0); expect(p.reconnect).not.toHaveBeenCalled();
  p.end();
});

it('anything asked over a relay that stays silent for seconds leads to the same question, on the computer somebody looks at', async () => {
  for (const shown of [true, false]) {
    const p = await page({ nearby: true, shown });
    await pass(1); await p.via(); await pass(SILENT_RELAY_MS + BESIDE_AFTER_MS + 1); expect(p.reconnect).toHaveBeenCalledTimes(shown ? 1 : 0); p.end();
  }
});

it('a direct attempt that was introduced over the dead connection is given up', async () => {
  const p = await page(), attempt = p.attempts.calls[0][1];
  p.transport.unheard(); await pass(BESIDE_AFTER_MS); expect(attempt.aborted).toBe(false); await p.dials[0].stand(); expect(attempt.aborted).toBe(true);
  p.end();
});

it('after a return: the question to the dead connection does not hold input of the new one later', async () => {
  const p = await page();
  hidden = true; document.dispatchEvent(new Event('visibilitychange')); hidden = false; document.dispatchEvent(new Event('visibilitychange'));
  await pass(BESIDE_AFTER_MS); await p.dials[0].stand(); await p.directNow(); expect(p.events.splice(0)).toEqual(['held', 'terminals over the new one', 'relay closed', 'others', 'Direct connection']);
  p.direct.drop(); expect(p.events).toEqual(['Encrypted relay']);
  p.end();
});

it('after the end nothing is asked or dialled, and a dial that is still out is closed', async () => {
  const p = await page();
  p.transport.unheard(); p.end(); await pass(BESIDE_AFTER_MS); expect(p.reconnect).not.toHaveBeenCalled();
  const q = await page();
  q.transport.unheard(); await pass(BESIDE_AFTER_MS); q.relay.drop(); q.end(); q.events.splice(0); await q.dials[0].stand(); expect(q.events).toEqual(['new relay closed']);
});

it('the computer sleeps, the relay lives: what the page sends comes back from there, and nothing is dialled for minutes', async () => {
  const p = await page();
  for (let s = 0; s < 540; s += 5) { p.transport.unheard(); await pass(100); p.relay.echo(); await pass(4_900); }
  expect(p.reconnect).not.toHaveBeenCalled(); expect(p.events).toEqual([]);
  p.end();
});

it('a large upload on a slow line: its pieces come back from the relay while the question waits behind them', async () => {
  const p = await page(); p.transport.unheard();
  for (let s = 0; s < 15; s++) { await pass(1_000); p.relay.echo(); }
  expect(p.reconnect).not.toHaveBeenCalled(); expect(p.events).toEqual([]);
  p.end();
});

it('pieces that come back only during the dial also keep the old connection', async () => {
  const p = await page(); p.transport.unheard(); await pass(BESIDE_AFTER_MS + 100); p.relay.echo(); await p.dials[0].stand();
  expect(p.events).toEqual(['new relay closed']);
  p.end();
});

it('the relay lives and the direct connection of the question is silent: no dial, the rule for that case decides', async () => {
  const p = await page({ direct: true }); p.transport.unheard(); await pass(100); p.relay.echo(); await pass(30_000);
  expect(p.reconnect).not.toHaveBeenCalled(); expect(p.events).toEqual([]);
  p.end();
});

it('a direct connection that came after the question stays when the new relay stands', async () => {
  const before = await page(); before.transport.unheard(); await pass(BESIDE_AFTER_MS + 1_000); await before.directNow(); await pass(1_000); await before.dials[0].stand(); await pass(30_000);
  expect(before.events).toEqual(['Direct connection', 'relay closed', 'others']); expect(await before.via()).toBe('direct'); before.end();
});

it('the silent direct connection of the question ended and another came: that one stays', async () => {
  const p = await page({ direct: true }); p.transport.unheard(); await pass(BESIDE_AFTER_MS + 100); p.direct.drop(); await pass(1_100); p.nextDirect('second direct');
  await p.directNow(); expect(await p.via()).toBe('second direct'); p.events.splice(0); await p.dials[0].stand(); await pass(30_000);
  expect(p.events).toEqual(['relay closed', 'others']); expect(await p.via()).toBe('second direct');
  p.end();
});
