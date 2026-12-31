// @vitest-environment jsdom
/** The direct connection falls silent while the computer still answers over the relay. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeviceConnection } from './workspace-connection';
import { openDirectCarrier } from './direct-carrier';
import { BESIDE_AFTER_MS, INTERRUPTED_WITH_RELAY_MS, LEAD_MS, LOOK_MS, REST_ANSWERS, REST_ASK_MS, REST_LATE_MS, SILENT_RELAY_MS, TRUSTED_AGAIN_MS, workspaceDashboardTransport } from './dashboard-transport';

vi.mock('./web-reach', () => ({ webSilent: () => false, onWebBack: () => () => {} }));
vi.mock('./direct-carrier', () => ({ openDirectCarrier: vi.fn() }));
let hidden = false;
beforeEach(() => { vi.useFakeTimers(); hidden = false; vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.resetAllMocks(); });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const show = (seen: boolean) => { hidden = !seen; document.dispatchEvent(new Event('visibilitychange')); return pass(0); };

async function page(options: { numbered?: boolean; nearby?: () => Promise<never>; handover?: (change: () => void) => Promise<void> } = {}) {
  const controller = new AbortController(), events: string[] = [], unlockState = { unlocked: true, until: Date.now() + 86_400_000 };
  /** `after`: how long an answer takes; null: none comes. */
  const session = (name: string) => {
    let ended = () => {};
    const it = { name, unlockState, heardAt: Date.now(), pings: 0, after: null as number | null, closed: false, waiting: [] as Array<() => void>, sockets: 0, onLocked: vi.fn(), onClose(fn: () => void) { ended = fn; },
      ping: () => { it.pings++; return new Promise<void>(done => { const answer = () => { if (!it.closed) { it.heardAt = Date.now(); done(); } }; if (it.after === null) it.waiting.push(answer); else setTimeout(answer, it.after); }); },
      /** What was on its way comes after all, and from now on answers take so long. */
      wakes(after = 0) { it.after = after; for (const answer of it.waiting.splice(0)) answer(); return pass(0); },
      rpc: async () => ({ status: 200, body: name }), openSocket: () => { it.sockets++; return new Promise<never>(() => {}); }, close() { if (it.closed) return; it.closed = true; events.push(name + ' closed'); ended(); } };
    return it;
  };
  const carrier = () => ({ heardAt: Date.now(), received: 0 as number | undefined, roundTripMs: 0, onInterrupted(fn: () => void) { this.interrupted = fn; }, interrupted: () => {}, async traffic() { return { received: this.received, roundTripMs: this.roundTripMs }; } });
  const emptied = vi.fn(), direct = session('direct'), relay = session('relay'), line = carrier(), later = carrier();
  relay.after = 20;
  vi.mocked(openDirectCarrier).mockResolvedValueOnce(line as never).mockImplementation(async () => { events.push('direct dial'); return later as never; });
  const sessions = [direct]; let nextRelay = Promise.withResolvers<DeviceConnection>();
  const link = (over: ReturnType<typeof session>) => ({ session: over, close: () => { over.close(); }, authenticate: async () => sessions.shift() ?? session('second direct') }) as unknown as DeviceConnection;
  const transport = workspaceDashboardTransport(link(relay), controller.signal, { reconnect: () => nextRelay.promise, locked() {}, unavailable() {}, shown: () => true, stepsAside: () => options.numbered ?? true,
    nearby: options.nearby, changed: path => { events.push(path); }, interrupted: silent => { if (silent) events.push('held'); }, prepare: async () => { events.push('prepared'); }, emptied, ...(options.handover && { handover: change => options.handover!(change) }) });
  await pass(1); events.splice(0); for (const one of [direct, relay]) one.pings = 0;
  return { transport, events, emptied, direct, relay, line, later, end: () => controller.abort(), via: async () => (await transport.request('/api/security/envelope', {})),
    relayStands: async () => { const next = session('new relay'); next.after = 20; nextRelay.resolve(link(next)); nextRelay = Promise.withResolvers(); await pass(0); return next; } };
}
/** From the question to the change: the relay's answer, and the lead. */
const STEP_MS = 20 + LEAD_MS;

it('asks both at once, and lets the relay carry the terminals a second after its answer, without closing the direct one', async () => {
  const p = await page(), first = p.transport.socket('a');
  p.transport.unheard(); expect([p.direct.pings, p.relay.pings]).toEqual([1, 1]);
  await pass(STEP_MS - 1); expect(p.events).toEqual([]); await pass(1);
  expect(p.events).toEqual(['Encrypted relay']); expect(await p.via()).toBe('relay'); expect(p.direct.closed).toBe(false);
  expect(first.readyState).toBe(3); p.transport.socket('b'); expect([p.direct.sockets, p.relay.sockets]).toEqual([1, 1]);
  p.end(); expect(p.direct.closed).toBe(true);
});

it('stays when the direct one brings a single byte or an answer before that', async () => {
  const byte = await page(); byte.transport.unheard(); await pass(STEP_MS - 100); byte.line.received = 60; await pass(60_000); expect(byte.events).toEqual([]);
  byte.transport.unheard(); await pass(STEP_MS); expect(byte.events).toEqual(['Encrypted relay']); byte.end(); // the next silence counts again
  const message = await page(); message.transport.unheard(); await pass(STEP_MS - 100); message.line.heardAt = Date.now(); await pass(60_000); expect(message.events).toEqual([]); message.end();
  const answer = await page(); answer.transport.unheard(); await pass(STEP_MS - 100); await answer.direct.wakes(); await pass(60_000); expect(answer.events).toEqual([]); answer.end();
});

it('stays while the relay does not answer either', async () => {
  const p = await page(); p.relay.after = null; p.transport.unheard(); await pass(BESIDE_AFTER_MS - 1); expect(p.events).toEqual([]); p.end();
});

it('gives a slow direct connection two round trips', async () => {
  const p = await page(); p.line.roundTripMs = 900; p.transport.unheard(); await pass(20 + 1_799); expect(p.events).toEqual([]); await pass(1); expect(p.events).toEqual(['Encrypted relay']); p.end();
});

it.each<[string, (p: Awaited<ReturnType<typeof page>>) => void]>([
  ['the computer does not number input', () => {}],
  ['the browser does not count what comes in', p => { p.line.received = undefined; }],
  ['the page is hidden meanwhile', () => { hidden = true; }],
])('stays when %s', async (name, happens) => {
  const p = await page({ numbered: !name.includes('number input') }); happens(p); if (hidden) { hidden = false; p.transport.unheard(); hidden = true; } else p.transport.unheard();
  await pass(STEP_MS + 500); expect(p.events).toEqual([]); p.end();
});

it('does not believe the time that passed while the device slept', async () => {
  const p = await page(); p.transport.unheard(); await pass(500); vi.setSystemTime(Date.now() + 60_000); await pass(STEP_MS); expect(p.events).toEqual([]); p.end();
});

it('does so as well when the browser reports the silence, and the first question decides', async () => {
  const p = await page(); p.line.interrupted(); await pass(STEP_MS); expect(p.events).toEqual(['held', 'Encrypted relay']); p.end();
  const both = await page(); both.transport.unheard(); await pass(900); both.line.interrupted(); await pass(STEP_MS - 900); expect(both.events).toEqual(['held', 'Encrypted relay']); both.end();
});

it('does so soon after the page comes back', async () => {
  const p = await page(); await show(false); await pass(60_000); await show(true); await pass(STEP_MS); expect(p.events).toEqual(['held', 'Encrypted relay']); p.end();
});

it('does so in the pause after a dial that was not needed', async () => {
  const p = await page(); p.relay.after = null; p.transport.unheard(); await pass(BESIDE_AFTER_MS + 10); await p.relay.wakes(20); await p.direct.wakes(20); p.line.heardAt = Date.now(); await p.relayStands();
  expect(p.events.splice(0)).toEqual(['new relay closed']); await pass(2_000); p.direct.after = null;
  p.transport.unheard(); await pass(STEP_MS); expect(p.events).toEqual(['Encrypted relay']); p.end();
});

it('carries the terminals again after three answers in a row, five seconds apart, and is opened for them first', async () => {
  const p = await page(); p.transport.unheard(); await pass(STEP_MS); p.events.splice(0);
  await p.direct.wakes(20); await pass((REST_ANSWERS - 1) * (REST_ASK_MS + 20) - 1); expect(p.events).toEqual([]);
  await pass(5); expect(p.events).toEqual(['prepared', 'Direct connection']); expect(await p.via()).toBe('direct');
  await pass(60_000); expect(p.events).toHaveLength(2); expect(p.direct.pings).toBe(1 + REST_ANSWERS); // no questions any more
  expect(p.direct.onLocked).toHaveBeenCalledOnce();
  p.end();
});

it('a late answer begins the row anew', async () => {
  const p = await page(); p.transport.unheard(); await pass(STEP_MS); p.events.splice(0);
  await p.direct.wakes(REST_LATE_MS + 1); await pass(20_000); expect(p.events).toEqual([]); p.direct.after = 20;
  await pass(REST_ANSWERS * (REST_ASK_MS + REST_LATE_MS)); expect(p.events).toEqual(['prepared', 'Direct connection']); p.end();
});

it('stays on the relay twice as long each time it falls silent again soon, and as at first after five good minutes', async () => {
  const p = await page(), stays: number[] = [];
  const again = async (good: number) => {
    await pass(good); p.direct.after = null; p.transport.unheard(); await pass(STEP_MS); expect(p.events.splice(0)).toEqual(['Encrypted relay']);
    const from = p.direct.pings; await p.direct.wakes(20); while (!p.events.includes('Direct connection')) await pass(500); p.events.splice(0); stays.push(p.direct.pings - from + 1);
  };
  for (const good of [1_000, 1_000, 60_000, TRUSTED_AGAIN_MS, 1_000, 1_000, 1_000, 1_000, 1_000]) await again(good);
  expect(stays).toEqual([3, 6, 12, 3, 6, 12, 24, 48, 48]); p.end();
});

it('ends when it stays silent as long as before, and only then a new one is dialled', async () => {
  const p = await page(); p.transport.unheard(); await pass(INTERRUPTED_WITH_RELAY_MS - 100); expect(p.events).toEqual(['Encrypted relay']);
  await pass(100 + LOOK_MS); expect(p.events).toEqual(['Encrypted relay', 'direct closed']);
  await pass(1_100); expect(p.events.slice(2)).toEqual(['direct dial', 'prepared', 'Direct connection']); expect(await p.via()).toBe('second direct'); p.end();
});

it('gets new time from each byte, and that of two round trips', async () => {
  const p = await page(); p.transport.unheard(); await pass(3_000); p.line.received = 60; await pass(3_000); expect(p.direct.closed).toBe(false); p.line.heardAt = Date.now(); await pass(3_000); expect(p.direct.closed).toBe(false); await pass(1_500); expect(p.direct.closed).toBe(true); p.end();
  const slow = await page(); slow.transport.unheard(); await pass(STEP_MS); slow.line.roundTripMs = 4_000; await pass(7_900 - STEP_MS); expect(slow.direct.closed).toBe(false); await pass(100 + LOOK_MS); expect(slow.direct.closed).toBe(true); slow.end();
});

it('is asked at once when the relay ends, and carries the terminals again after a single answer', async () => {
  const p = await page(); p.transport.unheard(); await pass(STEP_MS); await p.direct.wakes(20); await pass(100); p.events.splice(0); const { pings } = p.direct;
  p.relay.close(); expect(p.events).toEqual(['relay closed', 'Reconnecting']); expect(p.direct.pings).toBe(pings + 1); p.events.splice(0);
  await pass(100); await p.relayStands(); // the dial that is on its way ends first
  await pass(100); expect(p.events).toContain('Direct connection'); expect(await p.via()).toBe('direct'); p.end();
});

it('does not end while the relay is away, as long as one that carries the terminals may stay silent then', async () => {
  const p = await page(); p.transport.unheard(); await pass(STEP_MS); p.relay.close(); await pass(20_000); expect(p.direct.closed).toBe(false); p.end();
});

it('is not asked while the page is hidden, and anew when it comes back', async () => {
  const p = await page(); p.transport.unheard(); await pass(STEP_MS); await p.direct.wakes(20); await pass(REST_ASK_MS); await show(false); const { pings } = p.direct;
  await pass(60_000); expect(p.direct.pings).toBe(pings); expect(p.direct.closed).toBe(false); p.events.splice(0);
  await show(true); expect(p.direct.pings).toBe(pings + 1); await pass((REST_ANSWERS - 1) * (REST_ASK_MS + 20)); expect(p.events).not.toContain('Direct connection'); await pass(25); expect(p.events).toContain('Direct connection'); p.end();
});

it('an end of the resting one is not an end of what carries the terminals', async () => {
  const p = await page(); p.transport.unheard(); await pass(STEP_MS); p.events.splice(0); p.direct.close(); expect(p.events).toEqual(['direct closed']);
  await pass(1_000); expect(p.events).toContain('direct dial'); p.end();
});

it('says once when nothing it was given can arrive any more: at its first answer, or at its end', async () => {
  const p = await page(); p.transport.unheard(); await pass(STEP_MS); expect(p.emptied).not.toHaveBeenCalled(); await p.direct.wakes(20); expect(p.emptied).toHaveBeenCalledOnce();
  await show(false); await pass(10); await show(true); await pass(6_000); p.direct.close(); expect(p.emptied).toHaveBeenCalledOnce(); p.end();
  const ends = await page(); ends.transport.unheard(); await pass(STEP_MS); ends.direct.close(); expect(ends.emptied).toHaveBeenCalledOnce(); ends.end();
});

it('nothing that waits by design raises the alarm: only a question that is answered at once does', async () => {
  const p = await page(); void p.transport.request('/api/security/events', {}); p.relay.pings = 0; await pass(60_000); expect([p.direct.pings, p.relay.pings, p.events]).toEqual([0, 0, []]); p.end();
});

it('there, back and there again within seconds: what is asked goes where the terminals are', async () => {
  const p = await page();
  for (let i = 0; i < 2; i++) { p.direct.after = null; p.transport.unheard(); await pass(STEP_MS); expect(await p.via()).toBe('relay'); await p.direct.wakes(20); await pass(35_000); expect(await p.via()).toBe('direct'); }
  expect(p.direct.closed).toBe(false); expect(p.events.filter(event => event === 'direct dial')).toEqual([]); p.end();
});

it('a return to the page asks anew: what was asked before proves nothing', async () => {
  const p = await page(); p.transport.unheard(); await pass(500); await show(false); await pass(100); await show(true); p.events.splice(0);
  await pass(STEP_MS - 1); expect(p.events).toEqual([]); await pass(1); expect(p.events).toEqual(['Encrypted relay']); p.end();
});

it('stays as it is when either connection ends in that second', async () => {
  const p = await page(); p.transport.unheard(); await pass(500); p.direct.close(); await pass(900); expect(p.events).toEqual(['direct closed', 'Encrypted relay']); p.end();
  const q = await page(); q.transport.unheard(); await pass(500); q.relay.close(); await pass(1_000); expect(await q.via()).toBe('direct'); q.end();
});

it('a second silence, reported by the browser, is treated like the first', async () => {
  const p = await page(); p.line.interrupted(); await pass(STEP_MS); await p.direct.wakes(20); await pass(11_000); expect(p.events.at(-1)).toBe('Direct connection'); p.events.splice(0);
  p.direct.after = null; p.line.interrupted(); await pass(STEP_MS); expect(p.events).toEqual(['held', 'Encrypted relay']); p.end();
});

it('an answered question does not keep the next one waiting', async () => {
  const p = await page(); p.line.interrupted(); await p.direct.wakes(20); p.events.splice(0); p.direct.after = null; p.line.interrupted(); await pass(STEP_MS); expect(p.events).toEqual(['held', 'Encrypted relay']); p.end();
});

it('does not end while the page is hidden, though it owes an answer', async () => {
  const p = await page(); p.transport.unheard(); await pass(STEP_MS); await show(false); await pass(60_000); expect(p.direct.closed).toBe(false); await show(true); await pass(INTERRUPTED_WITH_RELAY_MS + LOOK_MS); expect(p.direct.closed).toBe(true); p.end();
});

it('does not come back when it ends while the terminals still wait for their typed input', async () => {
  let change = () => {}, first = true; const p = await page({ handover: next => { if (first) { first = false; next(); return Promise.resolve(); } return new Promise(done => { change = () => { next(); done(); }; }); } });
  p.transport.unheard(); await pass(STEP_MS); await p.direct.wakes(20); await pass(11_000); p.direct.close(); p.events.splice(0); change(); await pass(0); expect(p.events).toEqual([]); expect(await p.via()).toBe('relay'); p.end();
});

it('comes back also when the person returns to the page just then', async () => {
  let change = () => {}, first = true; const p = await page({ handover: next => { if (first) { first = false; next(); return Promise.resolve(); } return new Promise(done => { change = () => { next(); done(); }; }); } });
  p.transport.unheard(); await pass(STEP_MS); await p.direct.wakes(20); await pass(11_000); await show(false); await pass(100); await show(true); change(); await pass(0);
  expect(p.direct.closed).toBe(false); expect(await p.via()).toBe('direct'); p.end();
});

it('carries the terminals again after a single answer when the relay falls silent without an end, however often it has stepped aside', async () => {
  const p = await page({ nearby: () => new Promise(() => {}) }), stepAside = async () => { p.direct.after = null; p.transport.unheard(); await pass(STEP_MS); await p.direct.wakes(20); };
  for (let i = 0; i < 2; i++) { await stepAside(); await pass(35_000); expect(await p.via()).toBe('direct'); }
  await stepAside(); await pass(10); p.events.splice(0); p.relay.after = null; void p.via(); await pass(SILENT_RELAY_MS - 1); expect(p.events).toEqual([]); await pass(100);
  expect(p.events.at(-1)).toBe('Direct connection'); p.end();
});

it('does not look for a way nearby again and again while the resting one has not answered, but once when it ends', async () => {
  const nearby = vi.fn(() => new Promise<never>(() => {})), p = await page({ nearby }); p.transport.unheard(); await pass(STEP_MS); await p.direct.wakes(20); p.relay.after = null; void p.via(); p.direct.after = 2_000;
  const timers = vi.spyOn(globalThis, 'setTimeout'); await pass(SILENT_RELAY_MS + 1_900); expect(p.direct.closed).toBe(false); expect(nearby).not.toHaveBeenCalled();
  expect(timers.mock.calls.filter(([, ms]) => ms === 0).length).toBeLessThan(3);
  p.direct.close(); await pass(1_000); expect(nearby).toHaveBeenCalledOnce(); p.end();
});

it('one question at a time: the relay falls silent or ends while an answer is awaited, or between two', async () => {
  const nearby = () => new Promise<never>(() => {}), waits = await page({ nearby }); waits.transport.unheard(); await pass(STEP_MS); const asked = waits.direct.pings;
  waits.relay.close(); expect(waits.direct.pings).toBe(asked); waits.end();
  let first = true; const between = await page({ nearby, handover: next => { if (first) { first = false; next(); return Promise.resolve(); } return new Promise(() => {}); } });
  between.transport.unheard(); await pass(STEP_MS); await between.direct.wakes(20); await pass(1_000); between.direct.pings = 0; between.relay.close(); expect(between.direct.pings).toBe(1);
  await pass(REST_ASK_MS); expect(between.direct.pings).toBe(1); await pass(100); expect(between.direct.pings).toBe(2); between.end();
});
