/**
 * Key protection, as reported to the owner. `native`: the ML-DSA-87 private key is a non-extractable WebCrypto
 * key, so page script can use it while the page is open but cannot read its bytes. `wrapped`: the 32-byte seed is
 * stored only AES-256-GCM-sealed under a non-extractable WebCrypto key; page script can still have it decrypted and
 * used while the page is open, and the plaintext seed sits in JavaScript and WebAssembly memory for the duration of
 * one signature. Neither key is hardware-bound or attested; a script running on this origin can sign with either.
 */
import type { FtownTls } from "./wasm";
import type { AppContext } from "./capabilities";
import { frameBytes, toBase64Url, utf8, concatBytes, equalBytes } from "../../../../bridge/src/workspace/pq/bytes";
import { ML_DSA_87_PUBLIC_BYTES, ML_DSA_87_SIGNATURE_BYTES, ML_DSA_87_SPKI_PREFIX, mlDsa87Spki } from "../../../../bridge/src/workspace/pq/ledger-core";

export const ML_DSA_87 = "ML-DSA-87";
const SEED_DOMAIN = "ftown/workspace-pq/device-seed/v1";
export const SEED_BYTES = 32;
export const SEED_IV_BYTES = 12;
export const SEALED_SEED_BYTES = SEED_BYTES + 16;

export type NativeSigning = { backend: "native"; keyPair: CryptoKeyPair };
export type WrappedSigning = { backend: "wrapped"; wrappingKey: CryptoKey; iv: Uint8Array; sealedSeed: Uint8Array };
export type DeviceSigning = NativeSigning | WrappedSigning;

/** The minimum a signer needs; pass a device returned by loadDevice / createDevice, which validates it. */
export interface SignerDevice {
  workspaceId: string;
  appContext: AppContext;
  endpoint: { endpoint: { id: string } };
  signing: DeviceSigning;
  publicKey: string;
}

export interface DeviceSigner {
  memberId: string;
  publicKey: string;
  keyProtection: "native" | "wrapped";
  sign(message: Uint8Array): Promise<Uint8Array>;
}

const buffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

export function spkiFromRaw(raw: Uint8Array): string {
  if (raw.length !== ML_DSA_87_PUBLIC_BYTES) throw new Error("Unexpected ML-DSA-87 public key length");
  return toBase64Url(concatBytes(ML_DSA_87_SPKI_PREFIX, raw));
}
export function rawFromSpki(spki: string): Uint8Array {
  return mlDsa87Spki(spki).subarray(ML_DSA_87_SPKI_PREFIX.length);
}

/** Binds a sealed seed to its workspace, app context and public key. */
export function seedAdditionalData(workspaceId: string, appContext: AppContext, publicKey: string): Uint8Array<ArrayBuffer> {
  return frameBytes(utf8(SEED_DOMAIN), utf8(workspaceId), utf8(appContext), utf8(publicKey));
}

/** Decrypts the seed and runs `use` on it; the seed is overwritten before this returns or throws. */
export async function withSeed<T>(device: Pick<SignerDevice, "workspaceId" | "appContext" | "publicKey"> & { signing: WrappedSigning },
  use: (seed: Uint8Array) => T): Promise<T> {
  const { wrappingKey, iv, sealedSeed } = device.signing;
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buffer(iv), additionalData: seedAdditionalData(device.workspaceId, device.appContext, device.publicKey), tagLength: 128 },
      wrappingKey, buffer(sealedSeed));
  } catch {
    throw new Error("Stored device key could not be unsealed; pair this browser again");
  }
  const seed = new Uint8Array(plain);
  try {
    if (seed.length !== SEED_BYTES) throw new Error("Stored device key is invalid; pair this browser again");
    return use(seed);
  } finally {
    seed.fill(0);
  }
}

export async function generateNativeSigning(): Promise<{ signing: NativeSigning; publicKey: string }> {
  const keyPair = await crypto.subtle.generateKey(ML_DSA_87 as unknown as AlgorithmIdentifier, false, ["sign", "verify"]) as CryptoKeyPair;
  if (keyPair.privateKey.extractable) throw new Error("Refusing an extractable device private key");
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw-public" as "raw", keyPair.publicKey));
  return { signing: { backend: "native", keyPair }, publicKey: spkiFromRaw(raw) };
}

export async function generateWrappedSigning(wasm: FtownTls, workspaceId: string, appContext: AppContext): Promise<{ signing: WrappedSigning; publicKey: string }> {
  const wrappingKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if (wrappingKey.extractable) throw new Error("Refusing an extractable wrapping key");
  const iv = crypto.getRandomValues(new Uint8Array(SEED_IV_BYTES));
  const seed = crypto.getRandomValues(new Uint8Array(SEED_BYTES));
  try {
    const publicKey = spkiFromRaw(wasm.mlDsa87.publicFromSeed(seed));
    // WebCrypto copies its input when the call is made, so the seed can be cleared once encrypt returns.
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: seedAdditionalData(workspaceId, appContext, publicKey), tagLength: 128 },
      wrappingKey, seed));
    if (sealed.length !== SEALED_SEED_BYTES) throw new Error("Unexpected sealed seed length");
    return { signing: { backend: "wrapped", wrappingKey, iv, sealedSeed: sealed }, publicKey };
  } finally {
    seed.fill(0);
  }
}

export function deviceSigner(device: SignerDevice, wasm?: FtownTls): DeviceSigner {
  const memberId = device.endpoint.endpoint.id;
  const publicKey = device.publicKey;
  const signing = device.signing;
  if (signing.backend === "native") {
    const privateKey = signing.keyPair.privateKey;
    if (privateKey.extractable || privateKey.type !== "private" || privateKey.algorithm.name !== ML_DSA_87) throw new Error("Stored device key is invalid; pair this browser again");
    return {
      memberId, publicKey, keyProtection: "native",
      async sign(message) {
        const signature = new Uint8Array(await crypto.subtle.sign(ML_DSA_87, privateKey, buffer(message)));
        if (signature.length !== ML_DSA_87_SIGNATURE_BYTES) throw new Error("Unexpected ML-DSA-87 signature length");
        return signature;
      },
    };
  }
  if (signing.backend !== "wrapped") throw new Error("Stored device key is invalid; pair this browser again");
  if (!wasm) throw new Error("The workspace cryptography module is required for this device key");
  if (signing.wrappingKey.extractable) throw new Error("Stored device key is invalid; pair this browser again");
  const raw = rawFromSpki(publicKey);
  const wrapped = { ...device, signing };
  return {
    memberId, publicKey, keyProtection: "wrapped",
    async sign(message) {
      const input = buffer(message);
      const signature = await withSeed(wrapped, seed => {
        if (!equalBytes(wasm.mlDsa87.publicFromSeed(seed), raw)) throw new Error("Stored device key does not match its public key; pair this browser again");
        return wasm.mlDsa87.sign(seed, input);
      });
      if (signature.length !== ML_DSA_87_SIGNATURE_BYTES || !wasm.mlDsa87.verify(raw, input, signature)) throw new Error("Device signature self-check failed");
      return signature;
    },
  };
}
