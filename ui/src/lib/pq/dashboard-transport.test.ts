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
