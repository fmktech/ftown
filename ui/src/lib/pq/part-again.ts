import { startGuard } from "../start-guard";
import { WasmLoadError } from "./wasm";

const AGAIN_MS = [1_000, 3_000, 6_000], AGAIN_LATER_MS = 10_000;

/** Ends after `ms`, but not while nobody looks at the page, and at once when the network is back. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const over = new AbortController(), listen = { signal: over.signal };
    const done = () => { clearTimeout(timer); over.abort(); resolve(); };
    const timer = setTimeout(() => {
      if (!document.hidden) done(); else document.addEventListener("visibilitychange", () => { if (!document.hidden) done(); }, listen);
    }, ms);
    window.addEventListener("online", done, listen);
    signal.addEventListener("abort", done, listen);
  });
}

/**
 * For work that needs the crypto module. That it did not arrive says nothing about this device: it is asked for again until it is there.
 * The screen says meanwhile that the page opens, and offers to load it again.
 */
export async function untilPartArrives<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let tries = 0; ; tries++) {
    try { return await work(); }
    catch (error) {
      if (!(error instanceof WasmLoadError)) throw error;
      if (!tries) startGuard()?.note("part", error);
      if (!signal.aborted) await pause(AGAIN_MS[tries] ?? AGAIN_LATER_MS, signal);
      if (signal.aborted) throw error;
    }
  }
}
