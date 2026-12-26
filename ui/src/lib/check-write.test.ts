import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CHECK_LIMIT_MS, checkWrite } from './check-write';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
function fixture() {
  const calls = new Set<() => void>();
  let online = true, wanted = true;
  const change = async (next = online) => { online = next; for (const call of [...calls]) call(); await vi.advanceTimersByTimeAsync(0); };
  const answers: ((value: string | undefined) => void)[] = [];
  const current: (() => boolean)[] = [];
  const read = vi.fn((wantedRead: () => boolean) => { current.push(wantedRead); return new Promise<string | undefined>(resolve => { answers.push(resolve); }); });
  const settled = vi.fn();
  const way = { online: () => online, wanted: () => wanted, changed: (call: () => void) => { calls.add(call); return () => { calls.delete(call); }; } };
  return { answers, current, read, settled, change, calls, leave: () => { wanted = false; }, start: async () => { void checkWrite(read, way).then(settled); await vi.advanceTimersByTimeAsync(0); },
    answer: async (value: string | undefined) => { answers.at(-1)!(value); await vi.advanceTimersByTimeAsync(0); } };
}

it('decides with the first read that succeeds', async () => {
  const f = fixture(); await f.start(); await f.answer('there');
  expect(f.settled).toHaveBeenCalledWith('there'); expect(f.read).toHaveBeenCalledTimes(1);
  expect(f.calls.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
});
it('a failed read decides nothing; the next one comes after 1, then 2 seconds', async () => {
  const f = fixture(); await f.start(); await f.answer(undefined);
  await vi.advanceTimersByTimeAsync(999); expect(f.read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1); expect(f.read).toHaveBeenCalledTimes(2);
  await f.answer(undefined);
  await vi.advanceTimersByTimeAsync(1_999); expect(f.read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1); expect(f.read).toHaveBeenCalledTimes(3);
  expect(f.settled).not.toHaveBeenCalled();
});
it('a new connection starts a new read at once, and what the old read finds later is not used', async () => {
  const f = fixture(); await f.start(); await f.change();
  expect(f.read).toHaveBeenCalledTimes(2); expect(f.current.map(is => is())).toEqual([false, true]);
  f.answers[0]('old'); await vi.advanceTimersByTimeAsync(0); expect(f.settled).not.toHaveBeenCalled();
  await f.answer('new'); expect(f.settled).toHaveBeenCalledWith('new');
});
it('a new connection, then gone for a while, then back: the time without the computer does not count', async () => {
  const f = fixture(); await f.start(); await f.change(); await f.change(false);
  const reads = f.read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10 * CHECK_LIMIT_MS);
  expect(f.settled).not.toHaveBeenCalled(); expect(f.read).toHaveBeenCalledTimes(reads);
  await f.change(true); expect(f.read).toHaveBeenCalledTimes(reads + 1);
  await f.answer('there'); expect(f.settled).toHaveBeenCalledWith('there');
});
it('gives up when a connected computer does not answer in time', async () => {
  const f = fixture(); await f.start();
  await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS - 1); expect(f.settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(f.settled).toHaveBeenCalledWith(undefined); expect(vi.getTimerCount()).toBe(0);
});
it('stops when nobody waits any more', async () => {
  const f = fixture(); await f.start(); f.leave(); await f.change();
  expect(f.settled).toHaveBeenCalledWith(undefined); expect(f.read).toHaveBeenCalledTimes(1);
});
