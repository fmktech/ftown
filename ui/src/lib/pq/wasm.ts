import { loadFtownTls, type FtownTls } from "../../../wasm/ftown-tls/ftown-tls.web.mjs";

export type { FtownTls };
export const DEFAULT_FTOWN_TLS_URL = "/workspace/ftown-tls.wasm";

/** The module did not arrive or could not start. Says nothing about what is stored on this device. */
export class WasmLoadError extends Error { name = "WasmLoadError"; }

/** On a dead line a request can stay without an answer for good. How long the whole file takes says nothing: only a silence this long ends it. */
export const SILENT_MS = 15_000;
/** Once a part is here: a new request begins from zero, and a weak line often stands still for a while. */
export const STALLED_MS = 30_000;

/** The module's bytes, or an error once nothing more arrives. */
async function download(url: string): Promise<Uint8Array> {
  const silent = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => silent.abort(new Error(`nothing arrived for ${ms / 1000} s`)), ms); };
  try {
    wait(SILENT_MS);
    const response = await fetch(url, { credentials: "same-origin", signal: silent.signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const parts: Uint8Array[] = [], reader = response.body.getReader();
    let length = 0;
    for (;;) {
      wait(length ? STALLED_MS : SILENT_MS);
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); length += value.length;
    }
    const all = new Uint8Array(length);
    let at = 0;
    for (const part of parts) { all.set(part, at); at += part.length; }
    return all;
  } finally { clearTimeout(timer); }
}

const loads = new Map<string, Promise<FtownTls>>();

/** Lazy, memoised per page and URL. A failed load is dropped from the cache so a later call retries. */
export function loadPageWasm(url: string = DEFAULT_FTOWN_TLS_URL): Promise<FtownTls> {
  if (typeof location === "undefined") return Promise.reject(new WasmLoadError("The workspace cryptography module loads only in a browser page"));
  let resolved: URL;
  try { resolved = new URL(url, location.href); } catch { return Promise.reject(new Error("Invalid workspace cryptography module URL")); }
  if (resolved.origin !== location.origin) return Promise.reject(new Error("The workspace cryptography module must be same-origin"));
  const key = resolved.href;
  const existing = loads.get(key);
  if (existing) return existing;
  const load = download(key).then(loadFtownTls).catch((error: unknown) => {
    if (loads.get(key) === load) loads.delete(key);
    throw new WasmLoadError(`Workspace cryptography module could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
  });
  loads.set(key, load);
  return load;
}
