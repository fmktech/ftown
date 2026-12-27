// Shared by tests that wait for something to happen.

/** How long a wait may take before it counts as hung. It decides nothing in a passing test, so it is far longer than any wait on a busy machine. */
export const HUNG_MS = 30_000;

/** Resolves as soon as `condition` holds. The time is measured on a clock that is never set back or forward. */
export async function waitUntil(condition: () => boolean): Promise<void> {
  const started = performance.now();
  while (!condition()) {
    if (performance.now() - started > HUNG_MS) throw new Error(`Still waiting after ${HUNG_MS / 1000} s: ${condition}`);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}
