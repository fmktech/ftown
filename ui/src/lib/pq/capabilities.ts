export type AppContext = "browser" | "standalone";
export type DeviceBackend = "native" | "wrapped";

export interface Capability { ok: boolean; reason?: string }
export interface PqCapabilities {
  secureContext: Capability;
  webCrypto: Capability;
  indexedDb: Capability;
  webAssembly: Capability;
  /** WebAuthn present and a user-verifying platform authenticator available. */
  webAuthn: Capability;
  nativeMlDsa87: Capability;
  rtcPeerConnection: Capability;
  persistentStorage: Capability & { persisted: boolean };
  appContext: AppContext;
}

export interface AppContextEnvironment {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: { standalone?: unknown };
}

const INSTALLED_MODES = ["standalone", "fullscreen", "minimal-ui"] as const;

/** Pure decision used by appContext(); exported for tests. */
export function detectAppContext(env: AppContextEnvironment): AppContext {
  if (env.navigator?.standalone === true) return "standalone";
  if (typeof env.matchMedia !== "function") return "browser";
  for (const mode of INSTALLED_MODES) {
    try { if (env.matchMedia(`(display-mode: ${mode})`).matches) return "standalone"; } catch { /* treat as browser */ }
  }
  return "browser";
}

let pageContext: AppContext | undefined;
/** Evaluated once per page, then constant, so a later display-mode change cannot switch identities mid-page. */
export function appContext(): AppContext {
  if (pageContext) return pageContext;
  if (typeof window === "undefined") throw new Error("App context is only available in a browser page");
  pageContext = detectAppContext({
    matchMedia: typeof window.matchMedia === "function" ? query => window.matchMedia(query) : undefined,
    navigator: window.navigator as AppContextEnvironment["navigator"],
  });
  return pageContext;
}

const yes: Capability = { ok: true };
const no = (reason: string): Capability => ({ ok: false, reason });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

async function probeIndexedDb(): Promise<Capability> {
  if (typeof indexedDB === "undefined" || !indexedDB) return no("indexedDB is not available");
  const name = `ftown-pq-probe-${crypto.getRandomValues(new Uint32Array(1))[0]}`;
  try {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("probe");
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error ?? new Error("open failed"));
      request.onblocked = () => reject(new Error("open blocked"));
    });
    return yes;
  } catch (error) {
    return no(`IndexedDB could not be opened: ${message(error)}`);
  } finally {
    try { indexedDB.deleteDatabase(name); } catch { /* best effort */ }
  }
}

async function probeWebAuthn(): Promise<Capability> {
  const credential = (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential as
    ((() => void) & { isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean> }) | undefined;
  if (typeof credential !== "function") return no("WebAuthn is not available");
  if (typeof credential.isUserVerifyingPlatformAuthenticatorAvailable !== "function") return no("Platform authenticator query is not available");
  try {
    return await credential.isUserVerifyingPlatformAuthenticatorAvailable() ? yes : no("No user-verifying platform authenticator");
  } catch (error) {
    return no(`Platform authenticator query failed: ${message(error)}`);
  }
}

/** A throwaway non-extractable key must generate, export its 2592-byte public key, sign and verify. */
export async function probeNativeMlDsa87(): Promise<Capability> {
  if (!globalThis.crypto?.subtle) return no("WebCrypto is not available");
  try {
    const pair = await crypto.subtle.generateKey("ML-DSA-87" as unknown as AlgorithmIdentifier, false, ["sign", "verify"]) as CryptoKeyPair;
    if (pair.privateKey.extractable) return no("Engine produced an extractable private key");
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw-public" as "raw", pair.publicKey));
    if (raw.length !== 2592) return no("Unexpected ML-DSA-87 public key length");
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const signature = await crypto.subtle.sign("ML-DSA-87", pair.privateKey, challenge);
    if (signature.byteLength !== 4627) return no("Unexpected ML-DSA-87 signature length");
    if (!await crypto.subtle.verify("ML-DSA-87", pair.publicKey, signature, challenge)) return no("ML-DSA-87 self-test failed");
    return yes;
  } catch (error) {
    return no(`Native ML-DSA-87 unavailable: ${message(error)}`);
  }
}

export async function detectPqCapabilities(): Promise<PqCapabilities> {
  const secureContext = globalThis.isSecureContext === true ? yes : no("Page is not a secure context");
  const webCrypto = globalThis.crypto?.subtle && typeof crypto.getRandomValues === "function" ? yes : no("WebCrypto is not available");
  const webAssembly = typeof WebAssembly === "object" && typeof WebAssembly.instantiate === "function" ? yes : no("WebAssembly is not available");
  const rtcPeerConnection = typeof (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection === "function" ? yes : no("RTCPeerConnection is not available");
  let persistentStorage: PqCapabilities["persistentStorage"];
  if (typeof navigator === "undefined" || typeof navigator.storage?.persisted !== "function") {
    persistentStorage = { ok: false, persisted: false, reason: "Storage persistence API is not available" };
  } else {
    try {
      const persisted = await navigator.storage.persisted();
      persistentStorage = persisted ? { ok: true, persisted } : { ok: false, persisted, reason: "Storage is not persistent" };
    } catch (error) {
      persistentStorage = { ok: false, persisted: false, reason: `Storage persistence query failed: ${message(error)}` };
    }
  }
  const [indexedDb, webAuthn, nativeMlDsa87] = await Promise.all([
    probeIndexedDb(),
    probeWebAuthn(),
    webCrypto.ok ? probeNativeMlDsa87() : Promise.resolve(no("WebCrypto is not available")),
  ]);
  return { secureContext, webCrypto, indexedDb, webAssembly, webAuthn, nativeMlDsa87, rtcPeerConnection, persistentStorage, appContext: appContext() };
}

export function requiredForDevice(capabilities: PqCapabilities):
  { ok: true; backend: DeviceBackend } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  if (!capabilities.secureContext.ok) missing.push("secureContext");
  if (!capabilities.webCrypto.ok) missing.push("webCrypto");
  if (!capabilities.indexedDb.ok) missing.push("indexedDb");
  if (!capabilities.webAuthn.ok) missing.push("webAuthn");
  if (!capabilities.nativeMlDsa87.ok && !capabilities.webAssembly.ok) missing.push("nativeMlDsa87 or webAssembly");
  if (missing.length) return { ok: false, missing };
  return { ok: true, backend: capabilities.nativeMlDsa87.ok ? "native" : "wrapped" };
}
