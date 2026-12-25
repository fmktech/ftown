import type { TestContext } from 'node:test';

/** For a test with real waiting: Date.now() goes on evenly from here, although the computer's clock may be set meanwhile. */
export function steadyClock(t: TestContext): void {
  const start = Date.now() - performance.now();
  t.mock.method(Date, 'now', () => Math.floor(start + performance.now()));
}
