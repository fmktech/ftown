// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { DeviceConnection } from './workspace-connection';
import { openDirectCarrier } from './direct-carrier';
import { INTERRUPTED_MAX_MS, INTERRUPTED_WITH_RELAY_MS, SILENT_RELAY_MS, PREPARE_ALONE_MS, STALE_MS, STILL_MS, LOOK_MS, workspaceDashboardTransport } from './dashboard-transport';

const reach = vi.hoisted(() => ({ silent: false, back: new Set<() => void>() }));
vi.mock('./web-reach', () => ({ webSilent: () => reach.silent, onWebBack(listener: () => void) { reach.back.add(listener); return () => reach.back.delete(listener); } }));
vi.mock('./direct-carrier', () => ({ openDirectCarrier: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it('restores a lost relay immediately after an in-flight direct attempt ends and routes new requests to the replacement', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const direct = Promise.withResolvers<never>();
  vi.mocked(openDirectCarrier).mockImplementationOnce(() => direct.promise).mockRejectedValue(new Error('ICE unavailable'));
  function connection() {
    let dropped: () => void = () => {};
    const rpc = vi.fn(async () => ({ status: 200, body: 'reply' }));
    const link = { close: vi.fn(), session: { rpc, unlockState: { unlocked: true, until: Date.now() + 900_000 },
      onLocked() {}, onClose(handler: () => void) { dropped = handler; } } } as unknown as DeviceConnection;
    return { link, rpc, drop: () => dropped() };
  }
  const old = connection(), next = connection();
  const changed = vi.fn(), reconnect = vi.fn(async () => next.link);
  try {
    const transport = workspaceDashboardTransport(old.link, controller.signal, { reconnect, changed, locked: vi.fn(), unavailable: vi.fn() });
    await vi.advanceTimersByTimeAsync(1);
    await transport.request('/api/security/envelope', { id: 'before' });
    old.drop();
    expect(changed).toHaveBeenCalledWith('Reconnecting');
    await expect(transport.request('/api/security/envelope', { id: 'during' })).rejects.toThrow('unavailable');
    await vi.advanceTimersByTimeAsync(1);
    expect(reconnect).not.toHaveBeenCalled();
    direct.reject(new Error('Carrier closed'));
    await vi.advanceTimersByTimeAsync(1);
    expect(reconnect).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenLastCalledWith('Encrypted relay');
    expect(next.rpc).not.toHaveBeenCalled();
    await transport.request('/api/security/envelope', { id: 'after' });
    expect(next.rpc).toHaveBeenCalledExactlyOnceWith('envelope', { id: 'after' }, undefined);
    expect(old.rpc).toHaveBeenCalledTimes(1);
  } finally { controller.abort(); }
});

it('keeps the dashboard unlocked for the full 30-day deadline', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const windowMs = 30 * 24 * 60 * 60_000;
  const locked = vi.fn();
  vi.mocked(openDirectCarrier).mockReturnValue(new Promise(() => {}));
  const link = { close() {}, session: { unlockState: { unlocked: true, until: Date.now() + windowMs },
    onLocked() {}, onClose() {} } } as unknown as DeviceConnection;
  try {
    workspaceDashboardTransport(link, controller.signal, { reconnect: async () => link, changed() {}, locked, unavailable() {} });
    await vi.advanceTimersByTimeAsync(windowMs - 1);
    expect(locked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(locked).toHaveBeenCalledOnce();
  } finally { controller.abort(); }
});

function droppable() {
  let dropped: () => void = () => {};
  const link = { close: vi.fn(), session: { rpc: vi.fn(), ping: () => new Promise<void>(() => {}), unlockState: { unlocked: true, until: Date.now() + 86_400_000 },
    onLocked() {}, onClose(handler: () => void) { dropped = handler; } } } as unknown as DeviceConnection;
  return { link, drop: () => dropped() };
}

it('backs off relay reconnects when each replacement relay drops soon after it opens', async () => {
  vi.useFakeTimers();
  const even = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const controller = new AbortController();
  vi.mocked(openDirectCarrier).mockRejectedValue(new Error('ICE unavailable'));
  let latest = droppable();
  const reconnect = vi.fn(async () => { latest = droppable(); return latest.link; });
  try {
    workspaceDashboardTransport(latest.link, controller.signal, { reconnect, changed() {}, locked() {}, unavailable() {} });
    await vi.advanceTimersByTimeAsync(1);
    latest.drop();
    await vi.advanceTimersByTimeAsync(1);
    expect(reconnect).toHaveBeenCalledOnce();
    latest.drop();
    // Each replacement relay dies at once: waits of 1 s, 2 s, 4 s ... instead of an immediate redial.
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      const before = reconnect.mock.calls.length;
      let waited = 0;
      while (reconnect.mock.calls.length === before) { await vi.advanceTimersByTimeAsync(500); waited += 500; }
      waits.push(waited);
      latest.drop();
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000]);
  } finally { even.mockRestore(); controller.abort(); }
});

it('resets the relay backoff after a relay stays up and redials at once', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  vi.mocked(openDirectCarrier).mockRejectedValue(new Error('ICE unavailable'));
  let latest = droppable();
  const reconnect = vi.fn(async () => { latest = droppable(); return latest.link; });
  try {
    workspaceDashboardTransport(latest.link, controller.signal, { reconnect, changed() {}, locked() {}, unavailable() {} });
    await vi.advanceTimersByTimeAsync(60_000);
    latest.drop();
    await vi.advanceTimersByTimeAsync(1);
    expect(reconnect).toHaveBeenCalledOnce();
  } finally { controller.abort(); }
});

it('does not redial the relay while the page is hidden and resumes when it becomes visible', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  vi.mocked(openDirectCarrier).mockRejectedValue(new Error('ICE unavailable'));
  let latest = droppable();
  const reconnect = vi.fn(async () => { latest = droppable(); return latest.link; });
  let hidden = false;
  const visibility = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  try {
    workspaceDashboardTransport(latest.link, controller.signal, { reconnect, changed() {}, locked() {}, unavailable() {} });
    await vi.advanceTimersByTimeAsync(60_000);
    hidden = true;
    latest.drop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reconnect).not.toHaveBeenCalled();
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);
    expect(reconnect).toHaveBeenCalledOnce();
  } finally { controller.abort(); visibility.mockRestore(); }
});

/** A relay with one open direct session on offer; `settle` confirms the typed input. */
async function switching() {
  vi.useFakeTimers();
  const controller = new AbortController(), input = Promise.withResolvers<void>(), changed = vi.fn(), ends: Array<() => void> = [];
  vi.mocked(openDirectCarrier).mockResolvedValueOnce({ onInterrupted() {} } as never).mockReturnValue(new Promise(() => {}));
  const session = (rpc: () => Promise<unknown>) => ({ rpc: vi.fn(rpc), close: vi.fn(), unlockState: { unlocked: true, until: Date.now() + 900_000 }, onLocked() {} });
  const reply = async () => ({ status: 200, body: 'reply' });
  const relay = { ...session(reply), onClose() {} }, direct = { ...session(reply), onClose: (end: () => void) => { ends.push(end); } };
  const transport = workspaceDashboardTransport({ close: vi.fn(), session: relay, authenticate: async () => direct } as unknown as DeviceConnection, controller.signal,
    { reconnect: vi.fn(), changed, locked: vi.fn(), unavailable: vi.fn(), handover: async change => { await input.promise; change(); } });
  await vi.advanceTimersByTimeAsync(1);
  expect(ends).toHaveLength(1);
  return { controller, changed, relay, direct, transport, settle: input.resolve, end: () => { for (const end of ends) end(); } };
}

it('leaves the relay only after the typed input on it has arrived', async () => {
  const s = await switching();
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.changed).not.toHaveBeenCalled();
    await s.transport.request('/api/security/envelope', {});
    expect(s.relay.rpc).toHaveBeenCalledOnce(); expect(s.direct.rpc).not.toHaveBeenCalled();
    s.settle(); await vi.advanceTimersByTimeAsync(0);
    expect(s.changed.mock.calls).toEqual([['Direct connection']]);
  } finally { s.controller.abort(); }
});

it('stays on the relay when the direct connection ends during the wait', async () => {
  const s = await switching();
  try {
    s.end(); s.settle(); await vi.advanceTimersByTimeAsync(5);
    expect(s.changed).not.toHaveBeenCalled();
    await s.transport.request('/api/security/envelope', {}); expect(s.relay.rpc).toHaveBeenCalledOnce();
  } finally { s.controller.abort(); }
});

it('opens the terminal connection over the direct one first, and closes only the old one at the change', async () => {
  vi.useFakeTimers();
  const controller = new AbortController(), opened = Promise.withResolvers<void>(), settled = Promise.withResolvers<void>(), order: string[] = [];
  vi.mocked(openDirectCarrier).mockResolvedValueOnce({ onInterrupted() {} } as never).mockReturnValue(new Promise(() => {}));
  const session = (name: string) => ({ unlockState: { unlocked: true, until: Date.now() + 900_000 }, onLocked() {}, onClose() {}, close: vi.fn(),
    openSocket: async () => ({ send: async () => {}, onMessage() {}, onClose() {}, close: () => { order.push(name + ' closed'); } }) });
  const direct = session('direct');
  const transport = workspaceDashboardTransport({ close() {}, session: session('relay'), authenticate: async () => direct } as unknown as DeviceConnection, controller.signal,
    { reconnect: vi.fn(), changed: path => { order.push(path); }, locked() {}, unavailable() {},
      prepare: async socket => { socket('next').onopen = () => { order.push('opened over direct'); }; await opened.promise; }, handover: async change => { order.push('handover'); await settled.promise; change(); } });
  try {
    transport.socket('now'); await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(['opened over direct']);
    opened.resolve(); await vi.advanceTimersByTimeAsync(0); expect(order.splice(0)).toEqual(['opened over direct', 'handover']);
    settled.resolve(); await vi.advanceTimersByTimeAsync(0); expect(order).toEqual(['relay closed', 'Direct connection']);
  } finally { controller.abort(); }
});

it.each(['prepare', 'handover'] as const)('closes a direct connection that is not taken into use after %s, and stays on the relay', async step => {
  vi.useFakeTimers();
  const controller = new AbortController(), changed = vi.fn(), unlockState = { unlocked: true, until: Date.now() + 900_000 };
  vi.mocked(openDirectCarrier).mockResolvedValueOnce({ onInterrupted() {} } as never).mockReturnValue(new Promise(() => {}));
  const direct = { unlockState, onLocked() {}, onClose() {}, close: vi.fn() };
  workspaceDashboardTransport({ close() {}, session: { unlockState, onLocked() {}, onClose() {} }, authenticate: async () => direct } as unknown as DeviceConnection, controller.signal,
    { reconnect: vi.fn(), changed, locked() {}, unavailable() {}, prepare: async () => { if (step === 'prepare') throw new Error('not opened'); }, handover: async () => {} });
  try { await vi.advanceTimersByTimeAsync(1); expect(direct.close).toHaveBeenCalled(); expect(changed).not.toHaveBeenCalled(); } finally { controller.abort(); }
});

it.each(['before', 'during'])('dials the relay again soon when it ends %s the preparation of a direct connection that does not get ready', async when => {
  vi.useFakeTimers();
  const controller = new AbortController(), unlockState = { unlocked: true, until: Date.now() + 900_000 }, reconnect = vi.fn(() => new Promise<never>(() => {}));
  vi.mocked(openDirectCarrier).mockResolvedValueOnce({ onInterrupted() {} } as never).mockReturnValue(new Promise(() => {}));
  let drop!: () => void, fail: (error: Error) => void = () => {}; const carrier = Promise.withResolvers<never>();
  if (when === 'before') vi.mocked(openDirectCarrier).mockReset().mockReturnValueOnce(carrier.promise).mockReturnValue(new Promise(() => {}));
  const direct = { unlockState, onLocked() {}, onClose() {}, close: vi.fn(() => fail(new Error('closed'))) };
  workspaceDashboardTransport({ close() {}, session: { unlockState, onLocked() {}, onClose(fn: () => void) { drop = fn; } }, authenticate: async () => direct } as unknown as DeviceConnection, controller.signal,
    { reconnect, changed() {}, locked() {}, unavailable() {}, prepare: () => new Promise((_resolve, reject) => { fail = reject; }) });
  try {
    if (when === 'during') await vi.advanceTimersByTimeAsync(10_000); else await vi.advanceTimersByTimeAsync(1);
    expect(direct.close).not.toHaveBeenCalled(); drop();
    carrier.resolve({ onInterrupted() {} } as never); await vi.advanceTimersByTimeAsync(PREPARE_ALONE_MS + 1); expect(direct.close).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000); expect(reconnect).toHaveBeenCalledOnce();
  } finally { controller.abort(); }
});

/** On the direct connection. `answer` is the computer's reply to the page's ping. */
async function onDirect() {
  if (!vi.isFakeTimers()) vi.useFakeTimers();
  const controller = new AbortController(), events: string[] = [], reasons: boolean[] = [], answers: Array<() => void> = [];
  let silent!: () => void, dropRelay!: () => void, ended: () => void = () => {};
  const line = { heardAt: Date.now(), counts: { received: 0 } as { received?: number; roundTripMs?: number }, async traffic(): Promise<{ received?: number; roundTripMs?: number }> { return { ...this.counts }; }, waitingSince: undefined as number | undefined, onInterrupted(fn: () => void) { silent = fn; } };
  vi.mocked(openDirectCarrier).mockResolvedValueOnce(line as never).mockReturnValue(new Promise(() => {}));
  const unlockState = { unlocked: true, until: Date.now() + 900_000 };
  const direct = { unlockState, rpc: vi.fn(async () => ({ status: 200, body: "reply" })), onLocked() {}, onClose(fn: () => void) { ended = fn; }, close: vi.fn(() => { events.push('closed'); ended(); }),
    ping: vi.fn(() => { line.waitingSince ??= Date.now(); return new Promise<void>(resolve => { answers.push(resolve); }); }) };
  const viaRelay: (() => void)[] = [];
  const relay = (): DeviceConnection => ({ close() {}, authenticate: async () => direct, session: { unlockState, onLocked() {}, onClose(fn: () => void) { dropRelay = fn; },
    ping: () => new Promise<void>(resolve => { viaRelay.push(resolve); }) } }) as unknown as DeviceConnection;
  const dial = Promise.withResolvers<DeviceConnection>();
  const transport = workspaceDashboardTransport(relay(), controller.signal, { reconnect: () => dial.promise, changed: path => { events.push(path); }, locked() {}, unavailable() {},
    interrupted: (is, returned) => { events.push(is ? 'silent' : 'back'); if (is) reasons.push(!!returned); } });
  await vi.advanceTimersByTimeAsync(1);
  expect(events.splice(0)).toEqual(['Direct connection']);
  return { controller, events, reasons, direct, line, transport, endDirect: () => ended(), silent: () => silent(), dropRelay: () => dropRelay(), relayBack: () => dial.resolve(relay()), hear: () => { line.heardAt = Date.now(); line.waitingSince = undefined; }, send: () => { line.waitingSince ??= Date.now(); },
    answerFirst: () => { answers.shift()!(); return vi.advanceTimersByTimeAsync(0); },
    answer: () => { line.heardAt = Date.now(); line.waitingSince = undefined; for (const done of answers.splice(0)) done(); return vi.advanceTimersByTimeAsync(0); },
    /** The computer can be reached over the relay. */
    viaRelay: () => { viaRelay.shift()!(); return vi.advanceTimersByTimeAsync(0); } };
}

it('keeps a direct connection that answers again, asking at once and only once', async () => {
  const s = await onDirect();
  try {
    s.silent(); s.silent();
    expect(s.direct.ping).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - 1);
    await s.answer();
    await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS * 2);
    expect(s.events).toEqual(['silent', 'back']);
    await s.transport.request('/api/security/envelope', {}); expect(s.direct.rpc).toHaveBeenCalledOnce();
    s.silent(); // counts anew
    await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - 1);
    expect(s.events).toEqual(['silent', 'back', 'silent']);
  } finally { s.controller.abort(); }
});

it('typed input without an answer: asks on both connections and goes to the relay when only that one answers', async () => {
  const s = await onDirect();
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    s.transport.unanswered(true); s.transport.unanswered(true); // two terminals of this computer
    await vi.advanceTimersByTimeAsync(STILL_MS - 1); expect(s.direct.ping).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(s.direct.ping).toHaveBeenCalledOnce(); expect(s.events).toEqual(['silent']);
    await s.viaRelay(); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS);
    expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('typed input without an answer: a connection that answers the question stays, and is asked once', async () => {
  const s = await onDirect();
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    s.transport.unanswered(true); await vi.advanceTimersByTimeAsync(STILL_MS); await s.viaRelay();
    s.transport.unanswered(true); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - 1); await s.answer();
    await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS * 2);
    expect(s.events).toEqual(['silent', 'back']); expect(s.direct.ping).toHaveBeenCalledOnce();
  } finally { s.controller.abort(); }
});

it('typed input without an answer: no question while something still comes in, and one once nothing does', async () => {
  const s = await onDirect();
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    s.transport.unanswered(true); await vi.advanceTimersByTimeAsync(100); s.transport.unanswered(true); // two terminals of this computer
    // A large screen on a slow line, or the confirmations of a large paste: no whole message yet, and the answer waits behind it.
    for (let i = 0; i < 20; i++) { await vi.advanceTimersByTimeAsync(STILL_MS - LOOK_MS); s.line.counts.received! += 1_000; }
    expect(s.direct.ping).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(STILL_MS - LOOK_MS); expect(s.direct.ping).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * LOOK_MS); expect(s.direct.ping).toHaveBeenCalledOnce();
  } finally { s.controller.abort(); }
});

it('typed input without an answer: no question once the answer is there', async () => {
  const s = await onDirect();
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    s.transport.unanswered(true); await vi.advanceTimersByTimeAsync(STILL_MS - 1); s.transport.unanswered(false);
    await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS); expect(s.direct.ping).not.toHaveBeenCalled(); expect(s.events).toEqual([]);
  } finally { s.controller.abort(); }
});

it('typed input without an answer: a browser that does not count what comes in asks nothing', async () => {
  const s = await onDirect();
  try {
    s.line.counts = {}; await vi.advanceTimersByTimeAsync(5_000);
    s.transport.unanswered(true); await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS); expect(s.direct.ping).not.toHaveBeenCalled();
  } finally { s.controller.abort(); }
});

it('six computers with typed input waiting in several terminals: each is asked once, and all stay when they answer', async () => {
  const all: Awaited<ReturnType<typeof onDirect>>[] = [];
  try {
    for (let i = 0; i < 6; i++) all.push(await onDirect());
    await vi.advanceTimersByTimeAsync(5_000);
    for (let round = 0; round < 6; round++) { for (const s of all) s.transport.unanswered(true); await vi.advanceTimersByTimeAsync(LOOK_MS); }
    for (const s of all) { expect(s.direct.ping).toHaveBeenCalledOnce(); await s.viaRelay(); await s.answer(); }
    await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS * 2);
    for (const s of all) { expect(s.direct.ping).toHaveBeenCalledOnce(); expect(s.events).toEqual(['silent', 'back']); }
  } finally { for (const s of all) s.controller.abort(); }
});

it('typed input without an answer: no question when the answer comes while the count is read', async () => {
  const s = await onDirect(); const counts: (() => void)[] = [];
  try {
    s.line.traffic = () => new Promise(done => { counts.push(() => done({ received: 5 })); });
    s.transport.unanswered(true); await vi.advanceTimersByTimeAsync(100); s.transport.unanswered(false);
    for (let i = 0; i < 20; i++) { for (const count of counts.splice(0)) count(); await vi.advanceTimersByTimeAsync(LOOK_MS); }
    expect(s.direct.ping).not.toHaveBeenCalled(); expect(s.events).toEqual([]);
  } finally { s.controller.abort(); }
});

it('a browser whose count never comes back: a silent connection is left as without a count', async () => {
  const s = await onDirect();
  try {
    s.line.traffic = () => new Promise(() => {}); s.silent(); await s.viaRelay();
    await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - 1); expect(s.events).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(2 * LOOK_MS); expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('keeps a silent connection as long as something comes in on it, and leaves it soon after the last of it', async () => {
  const s = await onDirect();
  try {
    s.silent(); await s.viaRelay();
    for (let i = 0; i < 30; i++) { await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - LOOK_MS); s.line.counts.received! += 1_000; }
    await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - LOOK_MS); expect(s.events).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(2 * LOOK_MS); expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('a count that fails now and then is not taken for something that came in', async () => {
  const s = await onDirect();
  try {
    let looks = 0; s.line.traffic = async () => looks++ % 2 ? {} : { received: 5 };
    s.silent(); await s.viaRelay();
    await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS + 2 * LOOK_MS); expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('gives a silent connection the time of two round trips', async () => {
  const s = await onDirect();
  try {
    s.line.counts.roundTripMs = 6_000; s.silent(); await s.viaRelay();
    await vi.advanceTimersByTimeAsync(11_900); expect(s.events).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(200); expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('goes to the relay soon when the computer answers there and not on the direct connection', async () => {
  const s = await onDirect();
  try {
    s.silent(); await s.viaRelay(); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - 1);
    expect(s.events).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
    await s.answer(); // too late
    expect(s.events).toHaveLength(3);
  } finally { s.controller.abort(); }
});

it('keeps a direct connection while the computer does not answer over the relay either', async () => {
  const s = await onDirect();
  try {
    s.silent(); await vi.advanceTimersByTimeAsync(20_000);
    expect(s.events).toEqual(['silent']);
    // The computer is back. Its answer over the relay may come first: the direct connection gets its time to answer too.
    await s.viaRelay(); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - 1);
    await s.answer(); await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS);
    expect(s.events).toEqual(['silent', 'back']);
  } finally { s.controller.abort(); }
});

it('ends a direct connection that stays silent, also when the relay does not reach the computer', async () => {
  const s = await onDirect();
  try {
    s.silent(); await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS - 1);
    expect(s.events).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('an answer over the relay counts only for the silence it was asked in', async () => {
  const s = await onDirect();
  try {
    s.silent(); await s.answer(); s.silent();
    await s.viaRelay(); // asked during the first silence
    await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS + 1);
    expect(s.events).toEqual(['silent', 'back', 'silent']);
    await s.viaRelay(); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS);
    expect(s.events).toEqual(['silent', 'back', 'silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('waits longer when there is no relay', async () => {
  const s = await onDirect();
  try {
    s.dropRelay(); s.silent(); await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS - 1);
    expect(s.events).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.events).toEqual(['silent', 'closed', 'Reconnecting']);
  } finally { s.controller.abort(); }
});

it('stops the longer wait when a relay opens meanwhile', async () => {
  const s = await onDirect();
  try {
    s.dropRelay(); s.silent(); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS + 500);
    s.relayBack(); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - 1);
    expect(s.events).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('counts from the answer of the relay that is open now, not of one that is gone', async () => {
  const s = await onDirect();
  try {
    s.silent(); await s.viaRelay(); s.dropRelay();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.events).toEqual(['silent']);
    s.relayBack(); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - 1);
    expect(s.events).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

/** The page was away and is visible again. */
const returned = () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true); document.dispatchEvent(new Event('visibilitychange'));
  hidden.mockRestore(); document.dispatchEvent(new Event('visibilitychange'));
};

it('counts a direct connection as silent from the return to the page until it answers a question asked then', async () => {
  const s = await onDirect();
  try {
    returned();
    expect(s.events).toEqual(['silent']); expect(s.direct.ping).toHaveBeenCalledOnce();
    await s.answer(); expect(s.events).toEqual(['silent', 'back']);
    await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS * 2); expect(s.events).toHaveLength(2);
  } finally { s.controller.abort(); }
});

it('an answer to the question of an earlier return proves nothing: it can have waited for the page', async () => {
  const s = await onDirect();
  try {
    returned(); returned(); expect(s.direct.ping).toHaveBeenCalledTimes(2); s.events.length = 0;
    await s.answerFirst(); expect(s.events).toEqual([]);
    await s.answer(); expect(s.events).toEqual(['back']);
  } finally { s.controller.abort(); }
});

it('gives a direct connection its time anew after a return: the page may have slept through the first silence', async () => {
  const s = await onDirect();
  try {
    s.silent(); vi.setSystemTime(Date.now() + 60_000); returned();
    await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS - 1); expect(s.events).not.toContain('closed');
    await vi.advanceTimersByTimeAsync(1); expect(s.events).toContain('closed');
  } finally { s.controller.abort(); }
});

it('does the same for the relay, also when the direct connection ends before the relay has answered', async () => {
  const s = await onDirect();
  try {
    returned(); s.endDirect(); expect(s.events).toEqual(['silent', 'Encrypted relay', 'silent']);
    await s.viaRelay(); await s.viaRelay(); expect(s.events.slice(3)).toEqual(['back']);
    s.events.length = 0; returned(); returned(); expect(s.events).toEqual(['silent', 'silent']);
    await s.viaRelay(); expect(s.events).toHaveLength(2); await s.viaRelay(); expect(s.events.slice(2)).toEqual(['back']);
  } finally { s.controller.abort(); }
});

it('an answer over the relay proves the relay, not the direct connection', async () => {
  const s = await onDirect();
  try {
    returned(); await s.viaRelay(); await s.viaRelay(); expect(s.events).toEqual(['silent']);
    s.endDirect(); expect(s.events).toEqual(['silent', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('a relay opened after the return is proven by that', async () => {
  const s = await onDirect();
  try {
    returned(); s.dropRelay(); s.relayBack(); await vi.advanceTimersByTimeAsync(1); s.events.length = 0;
    s.endDirect(); expect(s.events).toEqual(['Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('says which silence is only a return to the page, and when the browser reports a real one meanwhile', async () => {
  const s = await onDirect();
  try {
    returned(); s.silent(); s.silent(); expect(s.reasons).toEqual([true, false]); await s.answer(); expect(s.events).toEqual(['silent', 'silent', 'back']);
    s.reasons.length = 0; returned(); s.endDirect(); expect(s.reasons).toEqual([true, true]); returned(); expect(s.reasons).toEqual([true, true, true]);
  } finally { s.controller.abort(); }
});

it('does not close a busy direct connection whose answer waits behind data', async () => {
  const s = await onDirect();
  try {
    returned(); await s.viaRelay(); await s.viaRelay();
    for (let at = 0; at < 60_000; at += 100) { await vi.advanceTimersByTimeAsync(100); s.hear(); }
    expect(s.events).toEqual(['silent']); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - 1); expect(s.events).toEqual(['silent']);
    await vi.advanceTimersByTimeAsync(1); expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('data that waited for the page does not keep a dead connection', async () => {
  const s = await onDirect();
  try {
    returned(); await s.viaRelay(); await s.viaRelay(); await vi.advanceTimersByTimeAsync(STALE_MS); s.hear(); await vi.advanceTimersByTimeAsync(INTERRUPTED_WITH_RELAY_MS - STALE_MS);
    expect(s.events).toEqual(['silent', 'closed', 'Encrypted relay']);
  } finally { s.controller.abort(); }
});

it('one return in several events is one question; without the relay data counts too', async () => {
  const s = await onDirect();
  try {
    returned(); window.dispatchEvent(new Event('pageshow')); expect(s.direct.ping).toHaveBeenCalledOnce(); await vi.advanceTimersByTimeAsync(20_000); s.hear();
    await vi.advanceTimersByTimeAsync(INTERRUPTED_MAX_MS - 1); expect(s.events).toEqual(['silent']); await vi.advanceTimersByTimeAsync(1); expect(s.events).toContain('closed');
    window.dispatchEvent(new Event('pageshow')); expect(s.events.at(-1)).toBe('silent');
  } finally { s.controller.abort(); }
});

it('asks nothing while the page is hidden', async () => {
  const s = await onDirect(), hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  try { document.dispatchEvent(new Event('visibilitychange')); expect(s.events).toEqual([]); expect(s.direct.ping).not.toHaveBeenCalled(); } finally { hidden.mockRestore(); s.controller.abort(); }
});

/** On the relay, with a way through the own network. `hear`: something arrives over the relay. */
async function onRelay(near: 'answers' | 'silent' | 'unknown' = 'answers') {
  vi.useFakeTimers();
  const controller = new AbortController(), events: string[] = [], unlockState = { unlocked: true, until: Date.now() + 900_000 }, dials: number[] = [];
  const session = (name: string) => ({ heardAt: Date.now(), unlockState, rpc: vi.fn(() => new Promise(() => {})), ping: vi.fn(() => new Promise<void>(() => {})), onLocked() {}, onClose() {}, close: vi.fn(() => { events.push(name + ' closed'); }) });
  const relay = session('relay'), direct = session('direct'), link = { close: vi.fn(), session: relay, authenticate: vi.fn(async () => direct) }, reconnect = vi.fn();
  // Without the relay nobody answers the introduction.
  vi.mocked(openDirectCarrier).mockImplementation((_session, signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('ended')), { once: true }); }));
  const silents: boolean[] = [];
  const transport = workspaceDashboardTransport(link as unknown as DeviceConnection, controller.signal, { reconnect, changed: path => { events.push(path); }, locked() {}, unavailable() {},
    doubted: is => { events.push(is ? 'doubted' : 'trusted'); }, handover: async (change, _usable, silent) => { silents.push(silent()); change(); },
    nearby: () => { dials.push(Date.now()); return near === 'unknown' ? null : near === 'answers' ? Promise.resolve({ onInterrupted() {} } as never) : new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('no answer')), 5_000); }); } });
  await vi.advanceTimersByTimeAsync(1);
  const ask = () => { void transport.request('/api/security/envelope', {}).catch(() => {}); };
  return { controller, events, relay, direct, link, reconnect, dials, silents, ask, transport, hear: () => { relay.heardAt = Date.now(); } };
}

it('a relay that is silent for seconds after a question: the computer is looked for nearby, and the relay is not given up', async () => {
  const s = await onRelay();
  try {
    await vi.advanceTimersByTimeAsync(60_000); expect(s.dials).toEqual([]); // nobody asked anything
    s.ask(); await vi.advanceTimersByTimeAsync(SILENT_RELAY_MS - 1); expect(s.events).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(s.events).toEqual(['doubted', 'trusted', 'Direct connection']);
    expect(s.silents).toEqual([true]);
    expect(s.link.close).not.toHaveBeenCalled(); expect(s.relay.close).not.toHaveBeenCalled(); expect(s.reconnect).not.toHaveBeenCalled();
  } finally { s.controller.abort(); }
});

it('a slow relay whose answers take five to ten seconds goes on, with nothing lost', async () => {
  const s = await onRelay('silent');
  try {
    for (const seconds of [5, 8, 10, 6]) {
      s.ask(); await vi.advanceTimersByTimeAsync(seconds * 1000); s.hear(); await vi.advanceTimersByTimeAsync(600);
      expect(s.events.splice(0)).toEqual(['doubted', 'trusted']);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(s.link.close).not.toHaveBeenCalled(); expect(s.reconnect).not.toHaveBeenCalled(); expect(s.relay.rpc).toHaveBeenCalledTimes(4);
  } finally { s.controller.abort(); }
});

it('output that keeps arriving shows that the relay lives, also while the answer is still behind it', async () => {
  const s = await onRelay();
  try {
    s.ask();
    for (let n = 0; n < 30; n++) { await vi.advanceTimersByTimeAsync(1_000); s.hear(); }
    expect(s.events).toEqual([]); expect(s.dials).toEqual([]);
  } finally { s.controller.abort(); }
});

it('looks again after 10, 20 and then every 30 s while the relay stays silent, and not while the page is hidden', async () => {
  const s = await onRelay('silent'), hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  try {
    s.ask(); await vi.advanceTimersByTimeAsync(130_000);
    const gaps = s.dials.slice(1).map((at, n) => Math.round((at - s.dials[n]) / 1000));
    expect(gaps).toEqual([10, 20, 30, 30, 30]);
    hidden.mockReturnValue(true); const before = s.dials.length;
    await vi.advanceTimersByTimeAsync(120_000); expect(s.dials).toHaveLength(before);
  } finally { hidden.mockRestore(); s.controller.abort(); }
});

it('without a known address everything stays as it is', async () => {
  const s = await onRelay('unknown');
  try {
    s.ask(); await vi.advanceTimersByTimeAsync(20_000);
    expect(s.events).toEqual(['doubted']); expect(s.link.authenticate).not.toHaveBeenCalled(); expect(s.link.close).not.toHaveBeenCalled();
  } finally { s.controller.abort(); }
});

it('a direct connection that is ready stays when the relay falls silent while the change still waits', async () => {
  vi.useFakeTimers();
  const controller = new AbortController(), unlockState = { unlocked: true, until: Date.now() + 900_000 }, changed = vi.fn(), waiting = Promise.withResolvers<void>();
  let line: AbortSignal | undefined, silent: (() => boolean) | undefined;
  vi.mocked(openDirectCarrier).mockImplementationOnce(async (_session, signal) => { line = signal; return { onInterrupted() {} } as never; }).mockReturnValue(new Promise(() => {}));
  const session = () => ({ heardAt: Date.now(), unlockState, rpc: vi.fn(() => new Promise(() => {})), onLocked() {}, onClose() {}, close: vi.fn() });
  const direct = session();
  const transport = workspaceDashboardTransport({ close() {}, session: session(), authenticate: async () => direct } as unknown as DeviceConnection, controller.signal,
    { reconnect: vi.fn(), changed, locked() {}, unavailable() {}, nearby: () => null, handover: async (change, _usable, is) => { silent = is; await waiting.promise; change(); } });
  try {
    await vi.advanceTimersByTimeAsync(1); expect(silent!()).toBe(false);
    void transport.request('/api/security/envelope', {}).catch(() => {});
    await vi.advanceTimersByTimeAsync(12_000);
    expect(line!.aborted).toBe(false); expect(direct.close).not.toHaveBeenCalled(); expect(silent!()).toBe(true);
    waiting.resolve(); await vi.advanceTimersByTimeAsync(1); expect(changed).toHaveBeenCalledWith('Direct connection');
  } finally { controller.abort(); }
});

it('a lost computer is dialled at once when the internet is back; without internet less often after ten tries, and again when somebody looks', async () => {
  vi.useFakeTimers();
  const controller = new AbortController(), reconnect = vi.fn(async () => { throw new Error('no way'); });
  let ended = () => {};
  const session = { heardAt: Date.now(), unlockState: { unlocked: true, until: Date.now() + 86_400_000 }, rpc: vi.fn(), ping: async () => {}, onLocked() {}, onClose(listener: () => void) { ended = listener; }, close: vi.fn() };
  vi.mocked(openDirectCarrier).mockReturnValue(new Promise(() => {}));
  workspaceDashboardTransport({ close() {}, session, local: true } as unknown as DeviceConnection, controller.signal, { reconnect: reconnect as never, changed() {}, locked() {}, unavailable() {} });
  const within = async (ms: number) => { reconnect.mockClear(); await vi.advanceTimersByTimeAsync(ms); return reconnect.mock.calls.length; };
  try {
    await vi.advanceTimersByTimeAsync(1); ended(); await vi.advanceTimersByTimeAsync(300_000);
    expect(await within(60_000)).toBe(6); // with internet every 10 s, as ever
    reach.silent = true; await vi.advanceTimersByTimeAsync(130_000);
    expect(await within(240_000)).toBe(2);
    document.dispatchEvent(new Event('visibilitychange')); expect(await within(1)).toBe(1);
    expect(await within(60_000)).toBeGreaterThan(5);
    await vi.advanceTimersByTimeAsync(300_000);
    reach.silent = false; for (const listener of reach.back) listener(); expect(await within(1)).toBe(1);
    expect(reconnect).toHaveBeenLastCalledWith('any');
  } finally { reach.silent = false; controller.abort(); }
  expect(reach.back.size).toBe(0);
});

/** A terminal connection that is asked for: what the page sends, and the answer of the computer. */
function askedSocket() {
  const answer = Promise.withResolvers<unknown>(), sent: string[] = [], controller = new AbortController(), closed = vi.fn();
  answer.promise.catch(() => {});
  let end = () => {}, hear = (_data: string) => {};
  const send = async (data: string) => { sent.push(data); };
  const link = { close() {}, session: { unlockState: { unlocked: true, until: Date.now() + 900_000 }, onLocked() {}, onClose() {}, close() {},
    openSocket: (_id: string, asked: (socket: unknown) => void) => { asked({ send }); return answer.promise; } }, authenticate: () => new Promise(() => {}) } as unknown as DeviceConnection;
  const socket = workspaceDashboardTransport(link, controller.signal, { reconnect: vi.fn(), changed() {}, locked() {}, unavailable() {} }).socket('one');
  const said: string[] = [];
  socket.onopen = () => { said.push('open'); socket.send('hello'); }; socket.onclose = () => { said.push('close'); }; socket.onmessage = event => { said.push(String((event as { data: unknown }).data)); };
  return { socket, sent, said, closed, controller, hear: (data: string) => hear(data), end: () => end(), refuse: () => answer.reject(new Error('Socket refused')),
    accept: () => answer.resolve({ send, onMessage: (listener: typeof hear) => { hear = listener; }, onClose: (listener: () => void) => { end = listener; }, close: closed }) };
}

it('sends the handshake of the terminal right behind the question, and opens once', async () => {
  const s = askedSocket();
  try {
    expect(s.said).toEqual([]); await Promise.resolve();
    expect(s.said).toEqual(['open']); expect(s.sent).toEqual(['hello']);
    s.accept(); await new Promise(resolve => setTimeout(resolve, 0)); expect(s.said).toEqual(['open']);
    s.hear('welcome'); s.socket.send('attach'); expect(s.said).toEqual(['open', 'welcome']); expect(s.sent).toEqual(['hello', 'attach']);
    s.end(); expect(s.said.at(-1)).toBe('close'); expect(() => s.socket.send('x')).toThrow('closed');
  } finally { s.controller.abort(); }
});

it('ends at once when the computer refuses, and closes a socket that is answered after it was given up', async () => {
  const refused = askedSocket(), given = askedSocket();
  try {
    await Promise.resolve(); refused.refuse(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(refused.said).toEqual(['open', 'close']); expect(() => refused.socket.send('x')).toThrow('closed');
    given.socket.close(); given.accept(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(given.closed).toHaveBeenCalledOnce(); expect(given.said).toEqual(['open', 'close']);
  } finally { refused.controller.abort(); given.controller.abort(); }
});
