/** How long a computer that is connected may fail to answer before the check gives up. */
export const CHECK_LIMIT_MS = 20_000;

export interface Way {
  /** Whether the computer is connected now. */
  online(): boolean;
  /** Calls once when the computer comes, goes or has a new connection. Returns how to stop waiting. */
  changed(call: () => void): () => void;
  /** False when nobody waits for the result any more. */
  wanted(): boolean;
}

async function first<T>(way: Way, ms: number, work?: Promise<T>): Promise<T | undefined> {
  let stop: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<T | undefined>([
      new Promise<undefined>(resolve => { stop = way.changed(() => resolve(undefined)); }),
      ...(Number.isFinite(ms) ? [new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); })] : []),
      ...(work ? [work] : []),
    ]);
  } finally { stop?.(); clearTimeout(timer); }
}

/**
 * Reads until a read has succeeded, because only that tells whether a change was saved. `read` returns undefined for a read
 * that failed on the way. What a read finds after it was given up is not used: `current` says so.
 * Undefined: no read succeeded in the time the computer was connected, or nobody waits any more.
 */
export async function checkWrite<T>(read: (current: () => boolean) => Promise<T | undefined>, way: Way): Promise<T | undefined> {
  let left = CHECK_LIMIT_MS;
  let pause = 1_000;
  while (way.wanted() && left > 0) {
    if (!way.online()) { await first(way, Infinity); continue; }
    const started = Date.now();
    let current = true, failed = false;
    const found = await first(way, left, read(() => current && way.wanted()).then(value => { failed = value === undefined; return value; }));
    current = false;
    left -= Date.now() - started;
    if (found !== undefined) return found;
    // With a new connection the next read starts at once; after a failure over the same one a moment later.
    if (failed && way.wanted() && left > 0) {
      const waited = Date.now();
      await first(way, Math.min(pause, left));
      left -= Date.now() - waited;
      pause *= 2;
    }
  }
  return undefined;
}
