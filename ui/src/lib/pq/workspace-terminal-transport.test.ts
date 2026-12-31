import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalTransportApi } from '../direct-transport/contract';
import { InputConfirmation } from '../direct-transport/input-confirmation';
import { HybridTerminalTransport } from '../direct-transport/hybrid-terminal-transport';
import { NOTICE_MIN_MS } from './input-notices';
import { AGAIN_MS, HANDOVER_MS, QUICK_MS, SETTLE_MS, WorkspaceTerminalTransport } from './workspace-terminal-transport';

function connectedBridge(id: string) {
  const detach = vi.fn();
  return {
    subscribeTerminal: vi.fn<TerminalTransportApi['subscribeTerminal']>(() => detach),
    sendInput: vi.fn(), sendResize: vi.fn(), dispose: vi.fn(),
    getMode: () => 'local' as const, getFallbackReason: () => null,
    onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {},
    getDirectlyReachableBridgeIds: () => [id],
    onDirectCommandBridgesChange(cb) { cb([id]); return () => {}; },
  } satisfies TerminalTransportApi;
}

it('says of which computer typed input gets no answer, and when something arrives again', () => {
  const router = new WorkspaceTerminalTransport(), a = connectedBridge('a'), b = connectedBridge('b'), said: unknown[] = [];
  router.unanswered = (id, waits) => { said.push([id, waits]); }; router.unheard = id => { said.push(id); };
  router.add('a', a); router.add('b', b);
  const events = vi.fn();
  router.subscribeTerminal('one', 'a', { onScreen() {}, onOutput() {}, onInputEvent: events }); router.subscribeTerminal('two', 'b', { onScreen() {}, onOutput() {} });
  const tell = b.subscribeTerminal.mock.calls[0][2].onInputEvent!, tellA = a.subscribeTerminal.mock.calls[0][2].onInputEvent!;
  tell('stalled'); tell('confirmed'); tell('responding'); tellA('stalled');
  expect(said).toEqual([['b', true], ['b', false], ['a', true]]);
  expect(events.mock.calls).toEqual([['stalled']]); // the bar of the terminal is told as before
  // The sign before that only asks the computer. Nobody is told anything.
  said.splice(0); tellA('unheard'); expect(said).toEqual(['a']); expect(events).toHaveBeenCalledOnce(); expect(router.getInputNotice('one')).toBeNull();
  router.dispose();
});

it('restores the selected owner after loss without sending stale input or interrupting a sibling', () => {
  const router = new WorkspaceTerminalTransport();
  const a = connectedBridge('a'), b = connectedBridge('b'), replacement = connectedBridge('a');
  const screen = { onScreen: vi.fn(), onOutput: vi.fn() };
  const mode = vi.fn(), commands = vi.fn(), reachability = vi.fn();
  router.onModeChange(mode);
  router.onDirectCommandBridgesChange(commands);
  router.onBridgeReachabilityChange(reachability);
  const cancelA = router.subscribeTerminal('selected', 'a', screen);
  router.add('a', a);
  router.add('b', b);
  router.subscribeTerminal('sibling', 'b', screen);
  const oldScreen = a.subscribeTerminal.mock.calls[0][2];
  router.remove('a');
  router.sendInput('selected', 'offline');
  router.sendInput('sibling', 'ok');
  expect(b.sendInput.mock.calls).toEqual([['sibling', 'ok']]);
  expect(a.sendInput).not.toHaveBeenCalled();
  expect(router.getMode('selected')).toBe('unavailable');
  expect(mode).toHaveBeenLastCalledWith('selected', 'unavailable');
  expect(router.getDirectlyReachableBridgeIds()).toEqual(['b']);
  expect(commands).toHaveBeenLastCalledWith(['b']);
  expect(reachability).toHaveBeenLastCalledWith('a', false);

  router.add('a', replacement);
  oldScreen.onScreen('retired');
  replacement.subscribeTerminal.mock.calls[0][2].onScreen('restored');
  expect(screen.onScreen.mock.calls).toEqual([['restored']]);
  expect(mode).toHaveBeenLastCalledWith('selected', 'local');
  router.sendResize('selected', 90, 30);
  expect(replacement.sendResize.mock.calls).toEqual([['selected', 90, 30]]);
  expect(b.subscribeTerminal).toHaveBeenCalledTimes(1);

  router.subscribeTerminal('selected', 'b', screen);
  cancelA(); // Cleanup from a prior mount with the same session ID.
  router.sendInput('selected', 'new owner');
  expect(b.sendInput).toHaveBeenLastCalledWith('selected', 'new owner');
  expect(replacement.sendInput).not.toHaveBeenCalled();
  router.dispose();
  router.sendInput('selected', 'after disposal');
  expect(b.sendInput).toHaveBeenCalledTimes(2);
  for (const child of [a, b, replacement]) expect(child.dispose).toHaveBeenCalledTimes(1);
});

it('keeps what became of typed input with its session, also while another one is shown, until later input is confirmed', () => {
  vi.useFakeTimers();
  const router = new WorkspaceTerminalTransport();
  const bridge = connectedBridge('a');
  router.add('a', bridge);
  const show = (id: string) => { const onInputEvent = vi.fn(); return { onInputEvent, cancel: router.subscribeTerminal(id, 'a', { onScreen: vi.fn(), onOutput: vi.fn(), onInputEvent }) }; };
  const first = show('one');
  const fromPeer = bridge.subscribeTerminal.mock.lastCall![2].onInputEvent!;
  first.cancel(); const second = show('two');
  fromPeer('lost'); // typed in "one", which nobody looks at when the connection ends
  expect(router.getInputNotice('one')).toBe('lost'); expect(router.getInputNotice('two')).toBeNull();
  expect(second.onInputEvent).not.toHaveBeenCalled();
  router.remove('a');
  router.sendInput('two', '\x1b[I'); router.sendInput('two', '\x1b[A', false); // focus report, scrolling
  expect(router.getInputNotice('two')).toBeNull();
  router.sendInput('two', 'x');
  expect(second.onInputEvent.mock.calls).toEqual([['unsent']]); expect(router.getInputNotice('two')).toBe('unsent');
  const replacement = connectedBridge('a'); router.add('a', replacement);
  replacement.subscribeTerminal.mock.lastCall![2].onInputEvent!('confirmed');
  expect(router.getInputNotice('two')).toBe('unsent'); // stays long enough to be read
  vi.advanceTimersByTime(NOTICE_MIN_MS);
  expect(second.onInputEvent).toHaveBeenLastCalledWith('confirmed');
  expect(router.getInputNotice('two')).toBeNull(); expect(router.getInputNotice('one')).toBe('lost');
  router.dismissInputNotice('one'); expect(router.getInputNotice('one')).toBeNull();
  router.noteUnsentInput('one'); expect(router.getInputNotice('one')).toBe('unsent');
  router.dispose();
  vi.useRealTimers();
});

it('shows the line for some seconds although typing goes on and is confirmed, counted from when the session is on the page', () => {
  vi.useFakeTimers();
  const router = new WorkspaceTerminalTransport(), bridge = connectedBridge('a');
  router.add('a', bridge);
  const onInputEvent = vi.fn(), show = () => router.subscribeTerminal('one', 'a', { onScreen: vi.fn(), onOutput: vi.fn(), onInputEvent });
  const leave = show(), fromPeer = bridge.subscribeTerminal.mock.lastCall![2].onInputEvent!;
  const typeOn = (ms: number) => { for (let at = 0; at < ms; at += 100) { fromPeer('confirmed'); vi.advanceTimersByTime(100); } };
  fromPeer('unsent');
  typeOn(NOTICE_MIN_MS - 100); expect(router.getInputNotice('one')).toBe('unsent');
  leave(); vi.advanceTimersByTime(60_000); expect(router.getInputNotice('one')).toBe('unsent'); // nobody sees it now
  show(); vi.advanceTimersByTime(NOTICE_MIN_MS - 1); expect(onInputEvent.mock.calls).toEqual([['unsent']]);
  vi.advanceTimersByTime(1); expect(onInputEvent.mock.calls).toEqual([['unsent'], ['confirmed']]); expect(router.getInputNotice('one')).toBeNull();
  fromPeer('lost'); vi.advanceTimersByTime(60_000); expect(router.getInputNotice('one')).toBe('lost'); // nothing confirmed yet
  fromPeer('confirmed'); expect(router.getInputNotice('one')).toBeNull();
  fromPeer('lost'); router.dismissInputNotice('one'); expect(router.getInputNotice('one')).toBeNull();
  router.dispose();
  vi.useRealTimers();
});

it('tells who waits for a connection to open that it was given up', async () => {
  const transport = new HybridTerminalTransport({ centrifuge: {} as never, userId: 'u', clientId: 'c', localOnly: true, publishCommand: () => {}, getLocalAdvert: async () => ({ localPort: 1 }),
    loopbackPeerFactory: () => ({ connect: () => new Promise(() => {}), onClose() {}, close() {} }) as never });
  const open = transport.open('a'); transport.dispose();
  await expect(open).resolves.toBe(false); await expect(transport.open('a')).resolves.toBe(false);
});

it('reports input that was still open on a real connection when its bridge is taken away', async () => {
    let listener: ((event: 'lost') => void) | undefined;
  const transport = new HybridTerminalTransport({ centrifuge: {} as never, userId: 'u', clientId: 'c', localOnly: true, publishCommand: () => {}, getLocalAdvert: async () => ({ localPort: 1 }),
    loopbackPeerFactory: () => ({ connect: async () => {}, probe: async () => true, attach: (_id, handlers) => { listener = handlers.onInputEvent; }, detach() {},
      sendInput() {}, sendResize() {}, onClose() {}, close: () => listener?.('lost') }) });
  const router = new WorkspaceTerminalTransport(); router.add('a', transport);
  router.subscribeTerminal('one', 'a', { onScreen() {}, onOutput() {} });
  await vi.waitFor(() => expect(listener).toBeDefined());
  router.remove('a');
  expect(router.getInputNotice('one')).toBe('lost');
  router.dispose();
});

describe('a planned change of connection', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function planned() {
    const router = new WorkspaceTerminalTransport(), asked: ((settled: boolean) => void)[] = [], questions: ((answered: boolean) => void)[] = [], wire: string[] = [], onInputEvent = vi.fn();
    const bridge = (name: string) => {
      let mode: 'connecting' | 'local' = name === 'old' ? 'local' : 'connecting', changed: (id: string, mode: 'local') => void = () => {};
      return { ...connectedBridge('a'), sendInput: vi.fn((_id: string, data: string) => { wire.push(`${name} ${data}`); }), getMode: () => mode,
        onModeChange: (cb: typeof changed) => { changed = cb; return () => {}; }, attached: () => { mode = 'local'; changed('s', 'local'); } };
    };
    const old = { ...bridge('old'), inputSettled: () => new Promise<boolean>(resolve => { asked.push(resolve); }),
      outputSettled: () => new Promise<boolean>(resolve => { questions.push(resolve); }) }, next = bridge('new');
    router.add('a', old); router.subscribeTerminal('s', 'a', { onScreen() {}, onOutput() {}, onInputEvent });
    const change = vi.fn(() => router.add('a', next));
    /** The old connection's answer: is everything typed so far confirmed? */
    const settle = async (settled = true) => { asked.shift()!(settled); await vi.advanceTimersByTimeAsync(0); };
    /** The old connection's answer to one question, while newer input is on its way. */
    const answer = async () => { questions.pop()!(true); await vi.advanceTimersByTimeAsync(0); };
    return { router, asked, settle, answer, wire, onInputEvent, old, next, bridge, change, type: (...input: string[]) => { for (const data of input) router.sendInput('s', data); } };
  }

  it('sends each input once and in order: first over the old connection, then over the new one', async () => {
    const c = planned();
    c.type('1');
    const done = c.router.handover('a', c.change), pieces = ['p'.repeat(100_000), 'q'.repeat(100_000), 'r'];
    await c.settle(); c.type('2', ...pieces, '\x03', '3');
    await vi.advanceTimersByTimeAsync(1_000); expect(c.change).not.toHaveBeenCalled();
    await c.settle(); await done;
    c.type('4'); // the new terminal is still attaching
    expect(c.wire).toEqual(['old 1']);
    c.next.attached(); c.type('5');
    const all = ['old 1', 'new 2', ...pieces.map(piece => `new ${piece}`), 'new \x03', 'new 3', 'new 4', 'new 5']; // Ctrl-C at its place, at the same moment
    expect(c.wire).toEqual(all);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.wire).toEqual(all); expect(c.onInputEvent).not.toHaveBeenCalled();
    c.router.dispose();
  });

  it.each([
    ['the old connection ends unconfirmed', (c: ReturnType<typeof planned>) => c.settle(false)],
    ['the new terminal does not attach in time', async (c: ReturnType<typeof planned>) => { await c.settle(); await vi.advanceTimersByTimeAsync(HANDOVER_MS); }],
    ['the new connection is gone before it was used', async (c: ReturnType<typeof planned>) => { c.change.mockImplementation(() => {}); await c.settle(); }],
    ['the new connection fails and another one follows', async (c: ReturnType<typeof planned>) => { await c.settle(); const third = c.bridge('third'); c.router.add('a', third); third.attached(); }],
  ] as const)('drops held input with the line and never sends it later when %s', async (_name, fail) => {
    const c = planned();
    const done = c.router.handover('a', c.change);
    await c.settle(); c.type('x', 'paste');
    await fail(c); await done;
    c.next.attached();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.wire).toEqual([]);
    expect(c.onInputEvent).toHaveBeenCalledWith('unsent'); expect(c.router.getInputNotice('s')).toBe('unsent');
    c.type('y'); expect(c.wire).toHaveLength(1); // later input is normal again
    c.router.dispose();
  });

  it('goes on typing over the old connection until that has shown to be quick', async () => {
    const c = planned(); void c.router.handover('a', c.change);
    c.type('1'); expect(c.wire).toEqual(['old 1']);
    await vi.advanceTimersByTimeAsync(QUICK_MS); await c.answer(); // too slow to hold anything for
    c.type('2'); expect(c.wire).toEqual(['old 1', 'old 2']); expect(c.change).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(QUICK_MS - 1); await c.answer(); c.type('3'); expect(c.wire).toHaveLength(2);
    c.asked.splice(0, 2); await c.settle(); c.next.attached(); expect(c.wire).toEqual(['old 1', 'old 2', 'new 3']);
    c.router.dispose();
  });

  it('gives held input back to an old connection that stands but answers late, and tries again', async () => {
    const c = planned(); void c.router.handover('a', c.change);
    await c.settle(); c.type('1', '2'); await vi.advanceTimersByTimeAsync(HANDOVER_MS); c.type('3');
    expect(c.wire).toEqual(['old 1', 'old 2', 'old 3']);
    await c.settle(); expect(c.change).not.toHaveBeenCalled(); // the late answer
    await vi.advanceTimersByTimeAsync(AGAIN_MS); await c.settle(); c.type('4'); await c.settle(); c.next.attached();
    expect(c.wire).toEqual(['old 1', 'old 2', 'old 3', 'new 4']); expect(c.onInputEvent).not.toHaveBeenCalled();
    c.router.dispose();
  });

  it.each([[8, 150], [8, 300], [8, 600], [30, 300], [30, 600], [3, 1_500], [30, 1_500]])('changes under a person who types %i keys a second without a pause, at %i ms there and back', async (keys, trip) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    const router = new WorkspaceTerminalTransport(), arrived: string[] = [], events: string[] = [];
    const line = () => {
      let open = true, notify: (event: never) => void = () => {};
      const inputs = new InputConfirmation(reply => { setTimeout(() => { if (open) reply(); }, trip); }, event => { notify(event as never); });
      return { ...connectedBridge('a'), subscribeTerminal: vi.fn((_id: string, _bridge: string, h: { onInputEvent?(event: never): void }) => { notify = e => h.onInputEvent?.(e); return () => {}; }),
        sendInput: vi.fn((id: string, data: string) => { setTimeout(() => { if (open) arrived.push(data); }, trip / 2); inputs.sent(id); }), getMode: () => 'local' as const,
        inputSettled: () => inputs.settled(), outputSettled: () => new Promise<boolean>(() => {}), // much output still waits there
        answers: () => new Promise<boolean>(resolve => { setTimeout(() => resolve(open), trip); }), dispose: vi.fn(() => { open = false; inputs.end(); }) };
    };
    const old = line(), next = line(); router.add('a', old);
    router.subscribeTerminal('s', 'a', { onScreen() {}, onOutput() {}, onInputEvent: event => { if (event === 'lost' || event === 'unsent') events.push(event); } });
    let typed = 0, changedAt = 0; const typing = setInterval(() => { router.sendInput('s', String(typed++)); }, 1_000 / keys);
    await vi.advanceTimersByTimeAsync(2_000); const start = Date.now();
    void router.handover('a', () => { changedAt = Date.now(); router.add('a', next); });
    await vi.advanceTimersByTimeAsync(40_000); clearInterval(typing); await vi.advanceTimersByTimeAsync(5_000);
    expect(changedAt).toBeGreaterThan(0); // at the latest in the first pause
    expect(arrived).toEqual(Array.from({ length: typed }, (_, i) => String(i))); expect(events).toEqual([]);
    if (trip < QUICK_MS) expect(changedAt - start).toBeLessThan(3 * trip); // a slower one waits for a pause
    else expect(changedAt - start).toBeGreaterThanOrEqual(40_000);
    router.dispose();
  });

  it('gives held input back when the new connection ends before the change', async () => {
    const c = planned(); let usable = true; const done = c.router.handover('a', c.change, () => usable);
    await c.settle(); c.type('1'); usable = false; await c.settle(); await vi.advanceTimersByTimeAsync(AGAIN_MS); await done;
    expect(c.wire).toEqual(['old 1']); expect(c.change).not.toHaveBeenCalled(); expect(c.asked).toEqual([]);
    c.router.dispose();
  });

  it.each([['ends', (c: ReturnType<typeof planned>) => c.settle(false)], ['confirms nothing', () => vi.advanceTimersByTimeAsync(SETTLE_MS)]] as const)(
    'changes at once when the old connection %s', async (_name, fail) => {
      const c = planned(); const done = c.router.handover('a', c.change); await fail(c); await done;
      expect(c.change).toHaveBeenCalledOnce(); c.router.dispose();
    });

  it.each([1, 3, 6])('uses the ready connection soon when the old one ends in the pause after %i given-up holds', async times => {
    const c = planned(); void c.router.handover('a', c.change);
    for (let i = 0; i < times; i++) { await c.settle(); await vi.advanceTimersByTimeAsync(HANDOVER_MS); c.asked.length = 0; if (i < times - 1) await vi.advanceTimersByTimeAsync(AGAIN_MS * 2 ** i + 200); }
    expect(c.change).not.toHaveBeenCalled(); c.router.remove('a'); await vi.advanceTimersByTimeAsync(300);
    expect(c.change).toHaveBeenCalledOnce(); c.router.dispose();
  });

  it('keeps two terminals of one computer apart', async () => {
    const c = planned(); c.router.subscribeTerminal('t', 'a', { onScreen() {}, onOutput() {} });
    c.old.sendInput.mockImplementation((id, data) => { c.wire.push(`old ${id}${data}`); }); c.next.sendInput.mockImplementation((id, data) => { c.wire.push(`new ${id}${data}`); });
    void c.router.handover('a', c.change); await c.settle(); c.type('1'); c.router.sendInput('t', '1'); c.type('2'); c.router.sendInput('t', '2');
    await c.settle(); c.next.attached(); c.router.sendInput('t', '3');
    expect(c.wire.filter(x => x.includes('s'))).toEqual(['new s1', 'new s2']); expect(c.wire.filter(x => x.includes('t'))).toEqual(['new t1', 'new t2', 'new t3']);
    c.router.dispose();
  });

  it('holds nothing when a connection is lost instead of changed', () => {
    const c = planned();
    c.router.remove('a'); c.type('x');
    expect(c.onInputEvent).toHaveBeenLastCalledWith('unsent');
    c.router.add('a', c.next); c.next.attached();
    expect(c.wire).toEqual([]);
    c.router.dispose();
  });
});

it('asks for a lost computer when its terminal is opened or typed into, and not while it is connected', () => {
  const router = new WorkspaceTerminalTransport(), wanted = vi.fn();
  router.wanted = wanted;
  const terminal = { screen: () => null, drawn() {}, heldInput() {}, unsent() {} };
  const hide = router.showTerminal('s', 'a', terminal);
  expect(wanted.mock.calls).toEqual([['a']]); expect(router.shows('a')).toBe(true); expect(router.shows('b')).toBe(false);
  hide(); router.showTerminal('s', 'a', terminal); // the page draws it anew: nobody did anything
  expect(wanted).toHaveBeenCalledTimes(1);
  router.sendInput('s', 'x', true); expect(wanted).toHaveBeenCalledTimes(2);
  router.sendInput('s', '\x1b[A', false); expect(wanted).toHaveBeenCalledTimes(2); // turned from a wheel
  router.add('a', connectedBridge('a'));
  router.sendInput('s', 'y', true); router.showTerminal('t', 'a', terminal); expect(wanted).toHaveBeenCalledTimes(2);
  router.dispose();
});
