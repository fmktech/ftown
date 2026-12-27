// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { connectedTabs, holdTab } from './open-tabs';

/** The browser's shared locks, as far as they are used here. */
function browserLocks() {
  const held: { name: string }[] = [];
  vi.stubGlobal('navigator', { locks: {
    async request(name: string, options: LockOptions, work: () => Promise<void>) {
      expect(options.mode).toBe('shared');
      await Promise.resolve();
      const lock = { name }; held.push(lock);
      try { await work(); } finally { held.splice(held.indexOf(lock), 1); }
    },
    query: async () => ({ held: [...held] }),
  } });
}
const settle = () => new Promise(resolve => setTimeout(resolve));
afterEach(() => vi.unstubAllGlobals());

it('counts the connected tabs of one workspace', async () => {
  browserLocks();
  const ends = [holdTab('a'), holdTab('a'), holdTab('b')]; await settle();
  expect([await connectedTabs('a'), await connectedTabs('b'), await connectedTabs('c')]).toEqual([2, 1, 0]);
  ends[0](); await settle(); expect(await connectedTabs('a')).toBe(1);
  ends[1](); ends[2](); await settle(); expect([await connectedTabs('a'), await connectedTabs('b')]).toEqual([0, 0]);
});

it('holds nothing while the page is away, and once after its return', async () => {
  browserLocks();
  const end = holdTab('a'); await settle();
  window.dispatchEvent(new Event('pageshow')); await settle(); expect(await connectedTabs('a')).toBe(1);
  window.dispatchEvent(new Event('pagehide')); await settle(); expect(await connectedTabs('a')).toBe(0);
  window.dispatchEvent(new Event('pageshow')); await settle(); expect(await connectedTabs('a')).toBe(1);
  end(); await settle(); window.dispatchEvent(new Event('pageshow')); await settle(); expect(await connectedTabs('a')).toBe(0);
});

it('one that ends before the lock is there does not keep it', async () => {
  browserLocks(); holdTab('a')(); await settle(); expect(await connectedTabs('a')).toBe(0);
});

it('counts nothing in a browser without locks, or when it refuses to tell', async () => {
  vi.stubGlobal('navigator', {});
  holdTab('a')(); expect(await connectedTabs('a')).toBe(0);
  vi.stubGlobal('navigator', { locks: { query: () => Promise.reject(new Error('no')) } });
  expect(await connectedTabs('a')).toBe(0);
});
