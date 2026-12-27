/** When this browser last had a connection to each computer. Only to judge whether a missing one is worth several quick tries. */
const KEY = 'ftown.workspaceSeen.v1', LATELY_MS = 60 * 60_000, MAX_COMPUTERS = 32;

function stored(): [string, number][] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number') : [];
  } catch { return []; }
}

export function noteSeen(ids: readonly string[]): void {
  if (!ids.length) return;
  const now = Date.now();
  const kept = stored().filter(([id, at]) => !ids.includes(id) && Math.abs(now - at) < LATELY_MS);
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...kept, ...ids.map(id => [id, now] as const)].slice(-MAX_COMPUTERS)))); } catch { /* storage is full or blocked */ }
}
export const seenLately = (id: string): boolean => stored().some(([other, at]) => other === id && Math.abs(Date.now() - at) < LATELY_MS);
export function forgetSeen(): void { try { localStorage.removeItem(KEY); } catch { /* nothing is in it */ } }
