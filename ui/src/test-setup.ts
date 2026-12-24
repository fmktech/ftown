import { configure } from "@testing-library/react";
import { vi } from "vitest";

/**
 * How long a wait may take before it counts as hung. The default of one second was shorter than some waits on a busy
 * machine. Much more would let one real fault, with a wait in each of many tests, use up the whole CI job.
 */
const HUNG_MS = 5_000;

configure({ asyncUtilTimeout: HUNG_MS });

const waitFor = vi.waitFor;
vi.waitFor = (callback, options) => waitFor(callback, typeof options === "number" ? options : { timeout: HUNG_MS, ...options });
