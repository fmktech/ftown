// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deleteDevice } from './device-store';

const W = 'w'.repeat(43), OTHER = 'o'.repeat(43);
/** The names of the records in the two stores. */
let devices: Set<string>, rosters: Set<string>, broken: boolean;
beforeEach(() => {
  localStorage.clear(); devices = new Set([`${W}:browser`, `${OTHER}:browser`]); rosters = new Set(devices); broken = false;
  vi.stubGlobal('isSecureContext', true);
  const store = (records: Set<string>) => ({ delete: (key: string) => { records.delete(key); }, getAllKeys: () => ({ result: [...records] }) });
  const db = { close() {}, transaction: () => {
    const transaction: Record<string, unknown> = { objectStore: (name: string) => store(name === 'devices' ? devices : rosters), error: new Error('full') };
    queueMicrotask(() => (transaction[broken ? 'onabort' : 'oncomplete'] as () => void)()); return transaction;
  } };
  vi.stubGlobal('indexedDB', { open: () => { const request: Record<string, unknown> = { result: db }; queueMicrotask(() => (request.onsuccess as () => void)()); return request; } });
  for (const id of [W, OTHER]) localStorage.setItem(`ftown:projects:${id}`, '["p"]');
  localStorage.setItem('ftown:envVars', '[]');
});
afterEach(() => { vi.unstubAllGlobals(); });
const left = () => Object.keys(localStorage).sort();

it('clears what is saved for the workspace that is left, and nothing of another one', async () => {
  await deleteDevice(W);
  expect([...devices]).toEqual([`${OTHER}:browser`]); expect([...rosters]).toEqual([`${OTHER}:browser`]);
  expect(left()).toEqual(['ftown:envVars', `ftown:projects:${OTHER}`]);
});

it('clears what all workspaces share only when asked to', async () => {
  await deleteDevice(W, true);
  expect(left()).toEqual([`ftown:projects:${OTHER}`]);
});

it('keeps the lists while the installed app beside this tab is still in the workspace', async () => {
  devices.add(`${W}:standalone`);
  await deleteDevice(W);
  expect(left()).toContain(`ftown:projects:${W}`);
  devices.delete(`${W}:standalone`);
  await deleteDevice(W);
  expect(left()).not.toContain(`ftown:projects:${W}`);
});

it('clears the lists at a second try when the first one ended after the device was removed', async () => {
  const blocked = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
  await expect(deleteDevice(W, true)).rejects.toThrow('Saved data could not be cleared');
  expect(devices.has(`${W}:browser`)).toBe(false); expect(left()).toHaveLength(3);
  blocked.mockRestore();
  await deleteDevice(W, true);
  expect(left()).toEqual([`ftown:projects:${OTHER}`]);
});

it('clears nothing when the device could not be removed', async () => {
  broken = true;
  await expect(deleteDevice(W, true)).rejects.toThrow();
  expect(left()).toHaveLength(3);
});
