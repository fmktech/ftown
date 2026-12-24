import { configure } from "@testing-library/react";
import { vi } from "vitest";

/**
 * How long a wait may take before it counts as hung. It ends as soon as its condition holds, so this decides nothing in a
 * passing test. The defaults of one second were shorter than some waits on a busy machine.
 */
const HUNG_MS = 30_000;

configure({ asyncUtilTimeout: HUNG_MS });

const waitFor = vi.waitFor;
vi.waitFor = (callback, options) => waitFor(callback, typeof options === "number" ? options : { timeout: HUNG_MS, ...options });
