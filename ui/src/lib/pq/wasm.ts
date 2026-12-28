import { loadFtownTls, type FtownTls } from "../../../wasm/ftown-tls/ftown-tls.web.mjs";

export type { FtownTls };
export const DEFAULT_FTOWN_TLS_URL = "/workspace/ftown-tls.wasm";

/** The module did not arrive or could not start. Says nothing about what is stored on this device. */
export class WasmLoadError extends Error { name = "WasmLoadError"; }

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
  const load = loadFtownTls(key).catch((error: unknown) => {
    if (loads.get(key) === load) loads.delete(key);
    throw new WasmLoadError(`Workspace cryptography module could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
  });
  loads.set(key, load);
  return load;
}
