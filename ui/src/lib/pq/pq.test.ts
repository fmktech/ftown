import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { generateEndpoint } from "@security/crypto";
import { loadFtownTls } from "../../../wasm/ftown-tls/ftown-tls.node.mjs";
import { advanceWorkspaceView } from "../../../../bridge/src/workspace/pq/ledger-core";
import { detectAppContext, requiredForDevice, type PqCapabilities } from "./capabilities";
import { deviceSigner, generateNativeSigning, generateWrappedSigning } from "./device-signer";
import { relayCapabilityDigest, validateStoredDevice, type StoredDevice } from "./device-store";
import { browserLedgerHooks, verifyRoster } from "./ledger-store";
import { rosterFixtures, type RosterFixtures } from "./test-fixtures";
import { WasmLoadError, type FtownTls } from "./wasm";

let wasm: FtownTls;
let fixtures: RosterFixtures;
beforeAll(async () => {
  wasm = await loadFtownTls(await readFile(path.resolve(__dirname, "../../../wasm/ftown-tls/dist/ftown-tls.wasm")));
  fixtures = await rosterFixtures();
});

const media = (modes: string[]) => (query: string) => ({ matches: modes.some(mode => query === `(display-mode: ${mode})`) });

describe("appContext decisions", () => {
  it("is browser without installed display modes", () => {
    expect(detectAppContext({ matchMedia: media(["browser"]) })).toBe("browser");
    expect(detectAppContext({})).toBe("browser");
  });
  it("is standalone for installed display modes and iOS home-screen apps", () => {
    for (const mode of ["standalone", "fullscreen", "minimal-ui"]) expect(detectAppContext({ matchMedia: media([mode]) })).toBe("standalone");
    expect(detectAppContext({ navigator: { standalone: true } })).toBe("standalone");
    expect(detectAppContext({ navigator: { standalone: "yes" }, matchMedia: media([]) })).toBe("browser");
  });
  it("treats a throwing matchMedia as browser", () => {
    expect(detectAppContext({ matchMedia: () => { throw new Error("no"); } })).toBe("browser");
  });
});

describe("requiredForDevice", () => {
  const ok = { ok: true };
  const base: PqCapabilities = { secureContext: ok, webCrypto: ok, indexedDb: ok, webAssembly: ok, webAuthn: ok, nativeMlDsa87: ok,
    rtcPeerConnection: { ok: false, reason: "x" }, persistentStorage: { ok: false, persisted: false }, appContext: "browser" };
  it("prefers native, then wrapped", () => {
    expect(requiredForDevice(base)).toEqual({ ok: true, backend: "native" });
    expect(requiredForDevice({ ...base, nativeMlDsa87: { ok: false } })).toEqual({ ok: true, backend: "wrapped" });
  });
  it("refuses without a post-quantum backend or a required capability", () => {
    expect(requiredForDevice({ ...base, nativeMlDsa87: { ok: false }, webAssembly: { ok: false } })).toEqual({ ok: false, missing: ["nativeMlDsa87 or webAssembly"] });
    expect(requiredForDevice({ ...base, webAuthn: { ok: false }, indexedDb: { ok: false }, secureContext: { ok: false }, webCrypto: { ok: false } }))
      .toEqual({ ok: false, missing: ["secureContext", "webCrypto", "indexedDb", "webAuthn"] });
  });
});

describe("relay capability digest", () => {
  it("matches the bridge construction", async () => {
    const secret = randomBytes(32).toString("base64url");
    const expected = createHash("sha256").update("ftown/rendezvous/capability/v1\0").update(secret).digest("base64url");
    expect(await relayCapabilityDigest(secret)).toBe(expected);
  });
});

describe("browser ledger hooks", () => {
  it("verifies a bundle signed by the bridge's OpenSSL", () => {
    const snapshot = verifyRoster(fixtures.revoked, fixtures.workspaceId, wasm);
    expect(snapshot.revision).toBe(1);
    expect(snapshot.revoked).toHaveLength(1);
  });
  it("rejects a modified signature, body or workspace id", () => {
    const signature = fixtures.genesis.lease.signature;
    const flipped = (signature[10] === "A" ? "B" : "A");
    const bad = structuredClone(fixtures.genesis);
    bad.lease.signature = signature.slice(0, 10) + flipped + signature.slice(11);
    expect(() => verifyRoster(bad, fixtures.workspaceId, wasm)).toThrow("Invalid workspace signature");
    const body = structuredClone(fixtures.genesis);
    body.lease.body.expiresAt -= 1;
    expect(() => verifyRoster(body, fixtures.workspaceId, wasm)).toThrow("Invalid workspace signature");
    expect(() => verifyRoster(fixtures.genesis, "A".repeat(43), wasm)).toThrow();
  });
  it("applies the view ancestry rules", () => {
    const hooks = browserLedgerHooks(wasm);
    const { workspaceId } = fixtures;
    expect(advanceWorkspaceView(fixtures.genesis, fixtures.revoked, workspaceId, hooks).changed).toBe(true);
    expect(advanceWorkspaceView(fixtures.revoked, fixtures.genesis, workspaceId, hooks).changed).toBe(false);
    expect(() => advanceWorkspaceView(fixtures.revoked, fixtures.conflicting, workspaceId, hooks)).toThrow("Conflicting workspace history");
    expect(() => advanceWorkspaceView(fixtures.revoked, fixtures.recoveryDroppingRevocation, workspaceId, hooks)).toThrow("Recovery omitted known revocation");
    expect(advanceWorkspaceView(fixtures.revoked, fixtures.recovery, workspaceId, hooks).changed).toBe(true);
    expect(() => advanceWorkspaceView(fixtures.recovery, fixtures.revoked, workspaceId, hooks)).toThrow("Stale workspace generation");
  });
});

const nodeVerify = (spki: string, message: Uint8Array, signature: Uint8Array) =>
  verify(null, message, createPublicKey({ key: Buffer.from(spki, "base64url"), format: "der", type: "spki" }), signature);

async function record(backend: "native" | "wrapped", workspaceId: string): Promise<StoredDevice> {
  const { signing, publicKey } = backend === "native" ? await generateNativeSigning() : await generateWrappedSigning(wasm, workspaceId, "browser");
  return {
    key: `${workspaceId}:browser`, workspaceId, appContext: "browser", label: "Test", createdAt: 1, endpoint: await generateEndpoint(workspaceId, "browser"),
    signing, publicKey, relaySecret: Buffer.alloc(32, 7).toString("base64url"), state: "created",
  };
}

let nativeAvailable = false;
try { await crypto.subtle.generateKey("ML-DSA-87" as unknown as AlgorithmIdentifier, false, ["sign", "verify"]); nativeAvailable = true; } catch { /* engine without ML-DSA */ }

describe("device keys under Node WebCrypto", () => {
  const workspaceId = "W".repeat(43);
  it("wrapped: signs verifiably, binds the seed to the record and validates", async () => {
    const device = await record("wrapped", workspaceId);
    const valid = await validateStoredDevice(device, workspaceId, "browser", wasm);
    const message = new Uint8Array([1, 2, 3]);
    const signature = await deviceSigner(valid, wasm).sign(message);
    expect(signature).toHaveLength(4627);
    expect(nodeVerify(device.publicKey, message, signature)).toBe(true);
    const other = await record("wrapped", workspaceId);
    await expect(validateStoredDevice({ ...device, publicKey: other.publicKey }, workspaceId, "browser", wasm)).rejects.toThrow("pair this browser again");
    await expect(deviceSigner({ ...device, publicKey: other.publicKey }, wasm).sign(message)).rejects.toThrow("pair this browser again");
    await expect(validateStoredDevice(device, workspaceId, "standalone", wasm)).rejects.toThrow("pair this browser again");
    const extractable = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    await expect(validateStoredDevice({ ...device, signing: { ...device.signing, wrappingKey: extractable } as never }, workspaceId, "browser", wasm)).rejects.toThrow("pair this browser again");
  });
  it("a crypto module that does not arrive says nothing about the record", async () => {
    const device = await record("wrapped", workspaceId);
    // No wasm is handed over, and in Node the page's module cannot be loaded.
    await expect(validateStoredDevice(device, workspaceId, "browser")).rejects.toBeInstanceOf(WasmLoadError);
    await expect(validateStoredDevice({ ...device, extra: 1 }, workspaceId, "browser")).rejects.toThrow("pair this browser again");
  });
  it("rejects malformed records and extractable endpoint keys", async () => {
    const device = await record("wrapped", workspaceId);
    await expect(validateStoredDevice({ ...device, extra: 1 }, workspaceId, "browser", wasm)).rejects.toThrow("pair this browser again");
    await expect(validateStoredDevice({ ...device, state: "trusted" }, workspaceId, "browser", wasm)).rejects.toThrow("pair this browser again");
    await expect(validateStoredDevice({ ...device, relaySecret: "short" }, workspaceId, "browser", wasm)).rejects.toThrow("pair this browser again");
    const loose = await generateEndpoint(workspaceId, "browser", true);
    await expect(validateStoredDevice({ ...device, endpoint: loose }, workspaceId, "browser", wasm)).rejects.toThrow("pair this browser again");
    const foreign = await generateEndpoint(workspaceId, "browser");
    await expect(validateStoredDevice({ ...device, endpoint: { ...device.endpoint, keyPair: { ...device.endpoint.keyPair, privateKey: foreign.keyPair.privateKey } } },
      workspaceId, "browser", wasm)).rejects.toThrow("pair this browser again");
  });
  it.runIf(nativeAvailable)("native: signs verifiably and rejects a swapped public key", async () => {
    const device = await record("native", workspaceId);
    const valid = await validateStoredDevice(device, workspaceId, "browser", wasm);
    const message = new Uint8Array([9]);
    expect(nodeVerify(device.publicKey, message, await deviceSigner(valid).sign(message))).toBe(true);
    const other = await record("native", workspaceId);
    await expect(validateStoredDevice({ ...device, publicKey: other.publicKey }, workspaceId, "browser", wasm)).rejects.toThrow("pair this browser again");
    await expect(validateStoredDevice({ ...device, signing: { backend: "native", keyPair: { ...(device.signing as { keyPair: CryptoKeyPair }).keyPair,
      privateKey: (other.signing as { keyPair: CryptoKeyPair }).keyPair.privateKey } } }, workspaceId, "browser", wasm)).rejects.toThrow("pair this browser again");
  });
});
