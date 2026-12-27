import { vi } from "vitest";

/**
 * For tests only. A false clock beside real work: encryption, hashes and files run on other threads and do not follow it. So it stands while
 * such work is running; otherwise a loaded computer would see seconds pass during a hash.
 */
let running = 0;
const CRYPTO = ["encrypt", "decrypt", "sign", "verify", "deriveBits", "deriveKey", "importKey", "exportKey", "generateKey", "digest"] as const;

/** Call it before each test, and `vi.useRealTimers()` with `vi.restoreAllMocks()` after it. */
export function startFalseClock(): void {
  running = 0;
  for (const name of CRYPTO) {
    const real = crypto.subtle[name].bind(crypto.subtle) as (...input: unknown[]) => Promise<unknown>;
    vi.spyOn(crypto.subtle, name).mockImplementation(((...input: unknown[]) => whileClockStands(() => real(...input))) as never);
  }
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
}
export async function whileClockStands<T>(work: () => Promise<T>): Promise<T> {
  running++;
  try { return await work(); } finally { running--; }
}
/** Until nothing real is running, also not what its end has started. */
async function settle(): Promise<void> {
  for (let quiet = 0; quiet < 3; quiet = running ? 0 : quiet + 1) await new Promise(resolve => setImmediate(resolve));
}
/** Lets time pass in steps, `ms` in all or until `over` says so. */
export async function pass(ms: number, { step = 1000, over = () => false }: { step?: number; over?: () => boolean } = {}): Promise<void> {
  await settle();
  for (let at = 0; at < ms && !over(); at += step) { await vi.advanceTimersByTimeAsync(step); await settle(); }
}
