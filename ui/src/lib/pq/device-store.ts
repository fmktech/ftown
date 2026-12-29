import { forgetLocalWays } from "./local-dial";
import { forgetSeen } from "./seen-computers";
import { generateEndpoint } from "@security/crypto";
import type { EndpointIdentity } from "@security/protocol";
import { validatePublicEndpoint } from "@/lib/browser-identity";
import { fromBase64Url, toBase64Url, utf8, concatBytes, equalBytes } from "../../../../bridge/src/workspace/pq/bytes";
import { mlDsa87Spki } from "../../../../bridge/src/workspace/pq/ledger-core";
import { answered } from "../storage-wait";
import { appContext, type AppContext, type DeviceBackend } from "./capabilities";
import {
  ML_DSA_87, SEALED_SEED_BYTES, SEED_IV_BYTES, generateNativeSigning, generateWrappedSigning, rawFromSpki, withSeed,
  type DeviceSigning,
} from "./device-signer";
import { loadPageWasm, WasmLoadError, type FtownTls } from "./wasm";
import { clearAccount, clearShared } from '../account-storage';

export const DEVICE_DATABASE = "ftown-workspace-pq";
export const DEVICE_DATABASE_VERSION = 1;
export const DEVICES = "devices";
export const ROSTERS = "rosters";

export type DeviceState = "created" | "pending" | "enrolled";
export interface StoredDevice {
  key: string;
  workspaceId: string;
  appContext: AppContext;
  label: string;
  createdAt: number;
  endpoint: EndpointIdentity;
  signing: DeviceSigning;
  publicKey: string;
  relaySecret: string;
  account?: { id: string; credentialIds: string[] };
  state: DeviceState;
  pending?: unknown;
}

export class DeviceStoreError extends Error {
  constructor(readonly code: "unavailable" | "exists" | "missing" | "invalid", message: string) {
    super(message);
    this.name = "DeviceStoreError";
  }
}
const PAIR_AGAIN = "Stored workspace device is invalid; pair this browser again";
const invalid = (): never => { throw new DeviceStoreError("invalid", PAIR_AGAIN); };

const WORKSPACE_ID = /^[\w-]{43}$/;
const CREDENTIAL_ID = /^[\w-]{1,2048}$/;
const RECORD_KEYS = ["appContext", "createdAt", "endpoint", "key", "label", "publicKey", "relaySecret", "signing", "state", "workspaceId"];
const OPTIONAL_KEYS = ["account", "pending"];

export function deviceKey(workspaceId: string, context: AppContext): string { return `${workspaceId}:${context}`; }
function assertWorkspaceId(workspaceId: unknown): asserts workspaceId is string {
  if (typeof workspaceId !== "string" || !WORKSPACE_ID.test(workspaceId)) throw new DeviceStoreError("invalid", "Invalid workspace id");
}
function assertLabel(label: unknown): asserts label is string {
  if (typeof label !== "string" || label.trim() !== label || label.length < 1 || label.length > 120) throw new DeviceStoreError("invalid", "Device label must be 1-120 characters without surrounding spaces");
}
function plainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every(key => key in value) && keys.every(key => required.includes(key) || optional.includes(key));
}
function sameUsages(key: CryptoKey, usages: string[]): boolean {
  return key.usages.length === usages.length && usages.every(usage => key.usages.includes(usage as KeyUsage));
}
function isKey(value: unknown): value is CryptoKey { return typeof CryptoKey !== "undefined" && value instanceof CryptoKey; }
function isBytes(value: unknown, length: number): value is Uint8Array { return value instanceof Uint8Array && value.length === length; }

/** SHA-256("ftown/rendezvous/capability/v1\0" || secret), base64url: the relay capability digest recorded in the ledger. */
export async function relayCapabilityDigest(secret: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", concatBytes(utf8("ftown/rendezvous/capability/v1\0"), utf8(secret)))));
}

async function validateEndpoint(value: unknown, workspaceId: string): Promise<EndpointIdentity> {
  if (!plainObject(value) || !exactKeys(value, ["endpoint", "keyPair"]) || !plainObject(value.keyPair) || !exactKeys(value.keyPair, ["privateKey", "publicKey"])) return invalid();
  const { privateKey, publicKey } = value.keyPair as Record<string, unknown>;
  if (!isKey(privateKey) || !isKey(publicKey)) return invalid();
  const algorithm = privateKey.algorithm as EcKeyAlgorithm;
  const publicAlgorithm = publicKey.algorithm as EcKeyAlgorithm;
  if (privateKey.type !== "private" || privateKey.extractable !== false || algorithm.name !== "ECDH" || algorithm.namedCurve !== "P-256" || !sameUsages(privateKey, ["deriveBits"])
    || publicKey.type !== "public" || publicAlgorithm.name !== "ECDH" || publicAlgorithm.namedCurve !== "P-256") return invalid();
  let endpoint;
  try { endpoint = await validatePublicEndpoint(value.endpoint); } catch { return invalid(); }
  if (endpoint.ownerId !== workspaceId || endpoint.kind !== "browser") return invalid();
  const raw = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)));
  if (raw !== endpoint.publicKey) return invalid();
  // Proves the private key belongs to the stored public key: derive with it against itself both ways round.
  const peer = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const mine = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer.publicKey }, privateKey, 256));
  const theirs = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, peer.privateKey, 256));
  if (!equalBytes(mine, theirs)) return invalid();
  return { endpoint, keyPair: { privateKey, publicKey } };
}

async function validateSigning(value: unknown, record: { workspaceId: string; appContext: AppContext; publicKey: string }, wasm?: FtownTls): Promise<DeviceSigning> {
  if (!plainObject(value)) return invalid();
  const raw = rawFromSpki(record.publicKey);
  if (value.backend === "native") {
    if (!exactKeys(value, ["backend", "keyPair"]) || !plainObject(value.keyPair) || !exactKeys(value.keyPair, ["privateKey", "publicKey"])) return invalid();
    const { privateKey, publicKey } = value.keyPair as Record<string, unknown>;
    if (!isKey(privateKey) || !isKey(publicKey)
      || privateKey.type !== "private" || privateKey.extractable !== false || privateKey.algorithm.name !== ML_DSA_87 || !sameUsages(privateKey, ["sign"])
      || publicKey.type !== "public" || publicKey.algorithm.name !== ML_DSA_87 || !sameUsages(publicKey, ["verify"])) return invalid();
    const stored = new Uint8Array(await crypto.subtle.exportKey("raw-public" as "raw", publicKey));
    if (!equalBytes(stored, raw)) return invalid();
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const signature = await crypto.subtle.sign(ML_DSA_87, privateKey, challenge);
    if (!await crypto.subtle.verify(ML_DSA_87, publicKey, signature, challenge)) return invalid();
    return { backend: "native", keyPair: { privateKey, publicKey } };
  }
  if (value.backend === "wrapped") {
    if (!exactKeys(value, ["backend", "iv", "sealedSeed", "wrappingKey"])) return invalid();
    const { wrappingKey, iv, sealedSeed } = value;
    if (!isKey(wrappingKey) || wrappingKey.type !== "secret" || wrappingKey.extractable !== false || wrappingKey.algorithm.name !== "AES-GCM"
      || (wrappingKey.algorithm as AesKeyAlgorithm).length !== 256 || !sameUsages(wrappingKey, ["encrypt", "decrypt"])
      || !isBytes(iv, SEED_IV_BYTES) || !isBytes(sealedSeed, SEALED_SEED_BYTES)) return invalid();
    const signing = { backend: "wrapped" as const, wrappingKey, iv, sealedSeed };
    const module = wasm ?? await loadPageWasm();
    let matches = false;
    try {
      matches = await withSeed({ ...record, signing }, seed => equalBytes(module.mlDsa87.publicFromSeed(seed), raw));
    } catch { return invalid(); }
    if (!matches) return invalid();
    return signing;
  }
  return invalid();
}

/** Validates a record read from storage. Every failure is reported as "pair again", except that the module it needs did not arrive. */
export async function validateStoredDevice(value: unknown, workspaceId: string, context: AppContext, wasm?: FtownTls): Promise<StoredDevice> {
  try {
    if (!plainObject(value) || !exactKeys(value, RECORD_KEYS, OPTIONAL_KEYS)) return invalid();
    if (value.workspaceId !== workspaceId || value.appContext !== context || value.key !== deviceKey(workspaceId, context)) return invalid();
    assertLabel(value.label);
    if (typeof value.createdAt !== "number" || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) return invalid();
    if (typeof value.publicKey !== "string") return invalid();
    mlDsa87Spki(value.publicKey);
    fromBase64Url(value.relaySecret, 32);
    if (!["created", "pending", "enrolled"].includes(value.state as string)) return invalid();
    let account: StoredDevice["account"];
    if (value.account !== undefined) {
      const a = value.account;
      if (!plainObject(a) || !exactKeys(a, ["credentialIds", "id"]) || typeof a.id !== "string" || !WORKSPACE_ID.test(a.id)
        || !Array.isArray(a.credentialIds) || a.credentialIds.length > 8
        || !a.credentialIds.every(id => typeof id === "string" && CREDENTIAL_ID.test(id))) return invalid();
      account = { id: a.id, credentialIds: [...a.credentialIds as string[]] };
    }
    const endpoint = await validateEndpoint(value.endpoint, workspaceId);
    const signing = await validateSigning(value.signing, { workspaceId, appContext: context, publicKey: value.publicKey }, wasm);
    return {
      key: value.key as string, workspaceId, appContext: context, label: value.label, createdAt: value.createdAt, endpoint, signing,
      publicKey: value.publicKey, relaySecret: value.relaySecret as string, ...(account ? { account } : {}),
      state: value.state as DeviceState, ...("pending" in value ? { pending: value.pending } : {}),
    };
  } catch (error) {
    if (error instanceof DeviceStoreError || error instanceof WasmLoadError) throw error;
    throw new DeviceStoreError("invalid", PAIR_AGAIN);
  }
}

export function openDeviceDatabase(): Promise<IDBDatabase> {
  if (typeof window !== "undefined" && !window.isSecureContext) return Promise.reject(new DeviceStoreError("unavailable", "Workspace devices require a secure context"));
  if (!globalThis.crypto?.subtle || typeof indexedDB === "undefined") return Promise.reject(new DeviceStoreError("unavailable", "Browser key storage is unavailable"));
  return answered(new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DEVICE_DATABASE, DEVICE_DATABASE_VERSION);
    request.onupgradeneeded = () => {
      for (const name of [DEVICES, ROSTERS]) if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: "key" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(new DeviceStoreError("unavailable", "Browser key storage is unavailable"));
    request.onblocked = () => reject(new DeviceStoreError("unavailable", "Close older FTown tabs to open browser key storage"));
  }), db => db.close());
}
export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
export function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new DOMException("Transaction aborted", "AbortError"));
    transaction.onerror = event => reject((event.target as IDBRequest | null)?.error ?? transaction.error);
  });
}
async function withDatabase<T>(use: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const db = await openDeviceDatabase();
  try { return await use(db); } finally { db.close(); }
}
async function readRaw(db: IDBDatabase, key: string): Promise<unknown> {
  return answered(requestResult(db.transaction(DEVICES).objectStore(DEVICES).get(key)));
}

export interface CreatedDevice {
  device: StoredDevice;
  /** False when another tab created the device first; `device` is then that tab's validated record. */
  created: boolean;
  /** Outcome of navigator.storage.persist(); informational only. */
  persisted: boolean;
}

export async function createDevice(options: { workspaceId: string; label: string; backend: DeviceBackend; wasm?: FtownTls }): Promise<CreatedDevice> {
  const { workspaceId, label, backend } = options;
  assertWorkspaceId(workspaceId);
  assertLabel(label);
  if (backend !== "native" && backend !== "wrapped") throw new DeviceStoreError("invalid", "Unknown device key backend");
  const context = appContext();
  const key = deviceKey(workspaceId, context);
  return withDatabase(async db => {
    if (await readRaw(db, key) !== undefined) throw new DeviceStoreError("exists", "This browser already has a device for this workspace");
    const wasm = backend === "wrapped" ? options.wasm ?? await loadPageWasm() : undefined;
    const { signing, publicKey } = backend === "native" ? await generateNativeSigning() : await generateWrappedSigning(wasm!, workspaceId, context);
    const endpoint = await generateEndpoint(workspaceId, "browser", false);
    const record: StoredDevice = {
      key, workspaceId, appContext: context, label, createdAt: Date.now(), endpoint, signing, publicKey,
      relaySecret: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), state: "created",
    };
    // Never persist something loadDevice would reject (in particular any extractable private key).
    const device = await validateStoredDevice(record, workspaceId, context, wasm);
    let persisted = false;
    try { persisted = await navigator.storage?.persist?.() === true; } catch { persisted = false; }
    const transaction = db.transaction(DEVICES, "readwrite");
    const done = transactionDone(transaction);
    transaction.objectStore(DEVICES).add(record);
    try {
      await done;
      return { device, created: true, persisted };
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "ConstraintError") throw new DeviceStoreError("unavailable", "Workspace device could not be stored");
      const winner = await readRaw(db, key);
      if (winner === undefined) throw new DeviceStoreError("unavailable", "Workspace device could not be stored");
      return { device: await validateStoredDevice(winner, workspaceId, context, wasm), created: false, persisted };
    }
  });
}

/** The device for this workspace in the current app context, or null. Throws "pair again" on any invalid record. */
export async function loadDevice(workspaceId: string, wasm?: FtownTls): Promise<StoredDevice | null> {
  assertWorkspaceId(workspaceId);
  const context = appContext();
  const raw = await withDatabase(db => readRaw(db, deviceKey(workspaceId, context)));
  if (raw === undefined) return null;
  return validateStoredDevice(raw, workspaceId, context, wasm);
}

export interface DeviceUpdate { label?: string; state?: DeviceState; account?: StoredDevice["account"] | null; pending?: unknown }

/** Updates only the mutable fields. An enrolled device stays enrolled; pairing again starts with deleteDevice. */
export async function updateDevice(workspaceId: string, update: DeviceUpdate, wasm?: FtownTls): Promise<StoredDevice> {
  if (!plainObject(update) || !exactKeys(update, [], ["label", "state", "account", "pending"])) throw new DeviceStoreError("invalid", "Invalid device update");
  const current = await loadDevice(workspaceId, wasm);
  if (!current) throw new DeviceStoreError("missing", "No workspace device in this browser");
  if (update.state !== undefined && current.state === "enrolled" && update.state !== "enrolled") throw new DeviceStoreError("invalid", "An enrolled device cannot change state");
  const context = current.appContext;
  return withDatabase(async db => {
    const transaction = db.transaction(DEVICES, "readwrite");
    const done = transactionDone(transaction);
    const store = transaction.objectStore(DEVICES);
    let next: Record<string, unknown> | undefined;
    let conflict = false;
    const request = store.get(current.key);
    request.onsuccess = () => {
      const stored = request.result as Record<string, unknown> | undefined;
      // Only write over the exact record that was validated above.
      if (!stored || stored.publicKey !== current.publicKey || stored.createdAt !== current.createdAt || stored.relaySecret !== current.relaySecret ||
          (stored.state === "enrolled" && update.state !== undefined && update.state !== "enrolled")) {
        conflict = true; transaction.abort(); return;
      }
      next = { ...stored };
      if ("label" in update) next.label = update.label;
      if ("state" in update) next.state = update.state;
      if ("account" in update) { if (update.account === null || update.account === undefined) delete next.account; else next.account = update.account; }
      if ("pending" in update) { if (update.pending === undefined) delete next.pending; else next.pending = update.pending; }
      try { store.put(next); } catch { conflict = true; transaction.abort(); }
    };
    try { await done; } catch {
      throw conflict ? new DeviceStoreError("invalid", "Workspace device changed during update; reload and retry") : new DeviceStoreError("unavailable", "Workspace device could not be updated");
    }
    return validateStoredDevice(next, workspaceId, context, wasm);
  });
}

/**
 * Removes the device and its roster (including any quarantine marker) for the current app context, and what is saved for the workspace.
 * The installed app and a browser tab can share that: while the other one still has a device, it stays. `shared`: also what all workspaces share.
 */
export async function deleteDevice(workspaceId: string, shared = false): Promise<void> {
  assertWorkspaceId(workspaceId);
  const key = deviceKey(workspaceId, appContext());
  const left = await withDatabase(async db => {
    const transaction = db.transaction([DEVICES, ROSTERS], "readwrite");
    const done = transactionDone(transaction);
    transaction.objectStore(DEVICES).delete(key);
    transaction.objectStore(ROSTERS).delete(key);
    const keys = transaction.objectStore(DEVICES).getAllKeys();
    await done;
    return keys.result as string[];
  });
  forgetLocalWays();
  forgetSeen();
  if (!left.some(other => other.startsWith(`${workspaceId}:`))) clearAccount(workspaceId);
  if (shared) clearShared();
}

export type ListedDevice = { workspaceId: string; ok: true; device: StoredDevice } | { workspaceId: string; ok: false; error: string };

/** Devices of the current app context. Invalid records are reported, never returned as usable devices. */
export async function listDevices(wasm?: FtownTls): Promise<ListedDevice[]> {
  const context = appContext();
  const records = await withDatabase(db => answered(requestResult(db.transaction(DEVICES).objectStore(DEVICES).getAll())));
  const listed: ListedDevice[] = [];
  for (const record of records as unknown[]) {
    if (!plainObject(record) || typeof record.key !== "string" || !record.key.endsWith(`:${context}`)) continue;
    const workspaceId = record.key.slice(0, -(context.length + 1));
    try { listed.push({ workspaceId, ok: true, device: await validateStoredDevice(record, workspaceId, context, wasm) }); }
    catch (error) {
      if (error instanceof WasmLoadError) throw error;
      listed.push({ workspaceId, ok: false, error: error instanceof Error ? error.message : PAIR_AGAIN });
    }
  }
  return listed;
}
