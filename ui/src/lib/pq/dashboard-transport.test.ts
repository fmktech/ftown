// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { DeviceConnection } from './workspace-connection';
import { openDirectCarrier } from './direct-carrier';
import { workspaceDashboardTransport } from './dashboard-transport';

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
  const link = { close: vi.fn(), session: { rpc: vi.fn(), unlockState: { unlocked: true, until: Date.now() + 86_400_000 },
    onLocked() {}, onClose(handler: () => void) { dropped = handler; } } } as unknown as DeviceConnection;
  return { link, drop: () => dropped() };
}

it('backs off relay reconnects when each replacement relay drops soon after it opens', async () => {
  vi.useFakeTimers();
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
  } finally { controller.abort(); }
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
