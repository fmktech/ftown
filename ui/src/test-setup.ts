import { configure } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

/**
 * How long a wait may take before it counts as hung. The default of one second was shorter than some waits on a busy
 * machine. Much more would let one real fault, with a wait in each of many tests, use up the whole CI job.
 */
const HUNG_MS = 5_000;

configure({ asyncUtilTimeout: HUNG_MS });

const waitFor = vi.waitFor;
vi.waitFor = (callback, options) => waitFor(callback, typeof options === "number" ? options : { timeout: HUNG_MS, ...options });

/**
 * A part that the page loads late must not be loaded for the first time inside a test: its files then count towards the limit of a
 * wait, and on a busy machine take longer. vitest.config.ts puts these calls around every `import("…")`.
 */
const loaded = new Set<string>(), inside = new Set<string>();
let running = false;
Object.assign(globalThis, {
  latePart: async (part: string, byTest: boolean, load: () => Promise<unknown>) => {
    if (running && !byTest && !loaded.has(part)) inside.add(part);
    const file = await load(); loaded.add(part); return file;
  },
  replacedPart: (part: string) => { loaded.add(part); },
});
beforeEach(() => { running = true; inside.clear(); });
afterEach(() => {
  running = false;
  if (inside.size) throw new Error(`Loaded for the first time inside a test: ${[...inside].join(", ")}. Load it before the tests: beforeAll(async () => { await import("…"); }, 60_000);`);
});

/** Every drawn terminal fetches the parts for later by itself. A test would load them in passing, or not, as its time goes. The tests of that take the real one. */
vi.mock("@/lib/management-loader", async original => ({ ...await original<typeof import("@/lib/management-loader")>(), managementSoon: () => {} }));
