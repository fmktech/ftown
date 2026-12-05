// Test-only page harness for scripts/pq-browser-test.mjs. Not imported by the app. Never returns key material.
import { fromBase64Url, toBase64Url } from "../../../../bridge/src/workspace/pq/bytes";
import { appContext, detectPqCapabilities, requiredForDevice, type DeviceBackend } from "./capabilities";
import { deviceSigner, withSeed, type WrappedSigning } from "./device-signer";
import {
  DEVICES, createDevice, deleteDevice, deviceKey, listDevices, loadDevice, openDeviceDatabase, requestResult, transactionDone, type StoredDevice,
} from "./device-store";
import { acceptRosterUpdate, loadRoster } from "./ledger-store";
import { loadPageWasm } from "./wasm";

const errorText = (error: unknown) => error instanceof Error ? `${error.name}: ${error.message}` : String(error);
async function must(workspaceId: string): Promise<StoredDevice> {
  const device = await loadDevice(workspaceId);
  if (!device) throw new Error("no device");
  return device;
}
async function rawRecord(key: string): Promise<Record<string, unknown> | undefined> {
  const db = await openDeviceDatabase();
  try { return await requestResult(db.transaction(DEVICES).objectStore(DEVICES).get(key)) as Record<string, unknown> | undefined; } finally { db.close(); }
}
async function putRaw(record: Record<string, unknown>): Promise<void> {
  const db = await openDeviceDatabase();
  try {
    const transaction = db.transaction(DEVICES, "readwrite");
    const done = transactionDone(transaction);
    transaction.objectStore(DEVICES).put(record);
    await done;
  } finally { db.close(); }
}
async function rejects(run: () => Promise<unknown>): Promise<string | false> {
  try { await run(); return false; } catch (error) { return errorText(error); }
}
function summary(device: StoredDevice) {
  return { publicKey: device.publicKey, memberId: device.endpoint.endpoint.id, backend: device.signing.backend, appContext: device.appContext, state: device.state };
}
function collectBytes(value: unknown, out: Uint8Array[], strings: string[], seen = new Set<unknown>()): void {
  if (value === null || typeof value !== "object") { if (typeof value === "string") strings.push(value); return; }
  if (seen.has(value)) return;
  seen.add(value);
  if (value instanceof Uint8Array) { out.push(value); return; }
  if (value instanceof ArrayBuffer) { out.push(new Uint8Array(value)); return; }
  if (ArrayBuffer.isView(value)) { out.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)); return; }
  if (typeof CryptoKey !== "undefined" && value instanceof CryptoKey) return;
  for (const child of Object.values(value)) collectBytes(child, out, strings, seen);
}
function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

const harness = {
  async capabilities() {
    const capabilities = await detectPqCapabilities();
    return {
      capabilities, required: requiredForDevice(capabilities),
      displayModeStandalone: matchMedia("(display-mode: standalone)").matches,
      navigatorStandalone: (navigator as { standalone?: unknown }).standalone === true,
    };
  },
  appContext: () => appContext(),
  async create(workspaceId: string, label: string, backend: DeviceBackend) {
    const result = await createDevice({ workspaceId, label, backend });
    return { ...summary(result.device), created: result.created, persisted: result.persisted };
  },
  async ensure(workspaceId: string, label: string, backend: DeviceBackend, startAt: number) {
    while (Date.now() < startAt) await new Promise(resolve => setTimeout(resolve, 1));
    try {
      const result = await createDevice({ workspaceId, label, backend });
      return { outcome: result.created ? "created" : "lost race; returned winner", ...summary(result.device) };
    } catch (error) {
      const device = await loadDevice(workspaceId);
      return { outcome: `create failed (${errorText(error)}); loaded existing`, ...(device ? summary(device) : { publicKey: null }) };
    }
  },
  async load(workspaceId: string) {
    const device = await loadDevice(workspaceId);
    return device ? summary(device) : null;
  },
  async list() {
    return (await listDevices()).map(entry => entry.ok ? { workspaceId: entry.workspaceId, ok: true, publicKey: entry.device.publicKey } : entry);
  },
  async sign(workspaceId: string, message: string) {
    const device = await must(workspaceId);
    const signer = deviceSigner(device, device.signing.backend === "wrapped" ? await loadPageWasm() : undefined);
    const signature = await signer.sign(fromBase64Url(message, 0, 4096));
    return { publicKey: signer.publicKey, memberId: signer.memberId, keyProtection: signer.keyProtection, signature: toBase64Url(signature) };
  },
  async exportChecks(workspaceId: string) {
    const device = await must(workspaceId);
    const result: Record<string, unknown> = {
      endpointExtractable: device.endpoint.keyPair.privateKey.extractable,
      endpointPkcs8: await rejects(() => crypto.subtle.exportKey("pkcs8", device.endpoint.keyPair.privateKey)),
      endpointJwk: await rejects(() => crypto.subtle.exportKey("jwk", device.endpoint.keyPair.privateKey)),
    };
    if (device.signing.backend === "native") {
      const key = device.signing.keyPair.privateKey;
      result.signingExtractable = key.extractable;
      for (const format of ["pkcs8", "raw-seed", "jwk"]) result[`signing_${format}`] = await rejects(() => crypto.subtle.exportKey(format as "pkcs8", key));
    } else {
      const key = device.signing.wrappingKey;
      result.wrappingExtractable = key.extractable;
      for (const format of ["raw", "jwk"]) result[`wrapping_${format}`] = await rejects(() => crypto.subtle.exportKey(format as "raw", key));
      const raw = await rawRecord(deviceKey(workspaceId, appContext()));
      const bytes: Uint8Array[] = [];
      const strings: string[] = [];
      collectBytes(raw, bytes, strings);
      const signing = raw?.signing as Record<string, unknown>;
      result.rawSigningFields = Object.keys(signing).sort();
      result.rawByteFieldLengths = bytes.map(b => b.length);
      // Compared in the page; only the boolean leaves it.
      result.plaintextSeedInRecord = await withSeed({ ...device, signing: device.signing as WrappedSigning }, seed => {
        const encoded = toBase64Url(seed);
        const hex = Array.from(seed, b => b.toString(16).padStart(2, "0")).join("");
        return bytes.some(b => contains(b, seed)) || strings.some(s => s.includes(encoded) || s.includes(hex));
      });
    }
    return result;
  },
  /** Applies one tampering to the stored record, reports what loadDevice does, then restores the original. */
  async tamper(workspaceId: string, kind: "swap-public-key" | "extractable-endpoint" | "extractable-signing", donorWorkspaceId: string) {
    const key = deviceKey(workspaceId, appContext());
    const original = await rawRecord(key);
    if (!original) throw new Error("no device");
    const changed: Record<string, unknown> = { ...original };
    if (kind === "swap-public-key") {
      const donor = await rawRecord(deviceKey(donorWorkspaceId, appContext()));
      if (!donor || donor.publicKey === original.publicKey) throw new Error("no donor key");
      changed.publicKey = donor.publicKey;
    } else if (kind === "extractable-endpoint") {
      const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
      changed.endpoint = { ...(original.endpoint as object), keyPair: pair };
    } else {
      const signing = original.signing as Record<string, unknown>;
      if (signing.backend === "native") {
        let pair: CryptoKeyPair | undefined;
        try { pair = await crypto.subtle.generateKey("ML-DSA-87" as unknown as AlgorithmIdentifier, true, ["sign", "verify"]) as CryptoKeyPair; }
        catch (error) { return { kind, skipped: `engine refused an extractable ML-DSA-87 key: ${errorText(error)}` }; }
        changed.signing = { backend: "native", keyPair: pair };
        changed.publicKey = toBase64Url(new Uint8Array([...fromBase64Url(original.publicKey, 2614).subarray(0, 22),
          ...new Uint8Array(await crypto.subtle.exportKey("raw-public" as "raw", pair.publicKey))]));
      } else {
        changed.signing = { ...signing, wrappingKey: await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]) };
      }
    }
    await putRaw(changed);
    let outcome: string;
    try { await loadDevice(workspaceId); outcome = "LOADED (not fail-closed)"; } catch (error) { outcome = `rejected: ${errorText(error)}`; }
    await putRaw(original);
    const restored = await loadDevice(workspaceId);
    return { kind, outcome, restoredLoads: restored?.publicKey === original.publicKey };
  },
  async wasm() {
    try { const module = await loadPageWasm(); return { ok: true, sha256Length: module.sha256(new Uint8Array(1)).length }; }
    catch (error) { return { ok: false, error: errorText(error) }; }
  },
  async roster(fixtures: Record<string, unknown> & { workspaceId: string }, label: string, backend: DeviceBackend) {
    const { workspaceId } = fixtures;
    const wasm = await loadPageWasm();
    const steps: Array<[string, unknown]> = [];
    const step = async (name: string, run: () => Promise<unknown>) => {
      try { steps.push([name, await run()]); } catch (error) { steps.push([name, `threw ${errorText(error)}`]); }
    };
    await step("accept without device", () => acceptRosterUpdate(workspaceId, fixtures.genesis, wasm).then(r => r.changed));
    await createDevice({ workspaceId, label, backend });
    await step("accept genesis", () => acceptRosterUpdate(workspaceId, fixtures.genesis, wasm).then(r => [r.changed, r.snapshot.revision]));
    await step("accept revoked (extends)", () => acceptRosterUpdate(workspaceId, fixtures.revoked, wasm).then(r => [r.changed, r.snapshot.revision]));
    await step("accept genesis again (older)", () => acceptRosterUpdate(workspaceId, fixtures.genesis, wasm).then(r => [r.changed, r.snapshot.revision]));
    await step("load", () => loadRoster(workspaceId, wasm).then(s => s && [s.generation, s.revision, s.revoked.length]));
    await step("accept conflicting", () => acceptRosterUpdate(workspaceId, fixtures.conflicting, wasm).then(r => r.changed));
    await step("load after conflict", () => loadRoster(workspaceId, wasm).then(s => s && s.revision));
    await step("accept valid recovery while quarantined", () => acceptRosterUpdate(workspaceId, fixtures.recovery, wasm).then(r => r.changed));
    await step("delete device", () => deleteDevice(workspaceId));
    await step("load after delete", () => loadRoster(workspaceId, wasm));
    await createDevice({ workspaceId, label, backend });
    await step("accept revoked", () => acceptRosterUpdate(workspaceId, fixtures.revoked, wasm).then(r => r.changed));
    await step("accept recovery dropping revocation", () => acceptRosterUpdate(workspaceId, fixtures.recoveryDroppingRevocation, wasm).then(r => r.changed));
    await step("load after dropped revocation", () => loadRoster(workspaceId, wasm).then(s => s && s.revision));
    await step("cleanup", () => deleteDevice(workspaceId));
    return steps;
  },
};

(globalThis as { __pq?: typeof harness }).__pq = harness;
