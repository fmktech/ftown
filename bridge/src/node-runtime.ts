import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { supportsNode } from './node-version.js';

const { engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { engines: { node: string } };
export const bridgeNodeEngine = engines.node;
let kemAvailable: boolean | undefined;

/** Check the selected OpenSSL provider as well as the Node API. Custom builds can have the
 * expected version while lacking ML-KEM-1024. Probe once per process with throwaway keys. */
function hasBridgeKem(): boolean {
  if (kemAvailable !== undefined) return kemAvailable;
  try {
    const kem = crypto as typeof crypto & {
      encapsulate(key: crypto.KeyObject): { ciphertext: Buffer; sharedKey: Buffer };
      decapsulate(key: crypto.KeyObject, ciphertext: Buffer): Buffer;
    };
    if (typeof kem.encapsulate !== 'function' || typeof kem.decapsulate !== 'function') return kemAvailable = false;
    const generate = crypto.generateKeyPairSync as unknown as (algorithm: 'ml-kem-1024') => crypto.KeyPairKeyObjectResult;
    const pair = generate('ml-kem-1024');
    const { ciphertext, sharedKey } = kem.encapsulate(pair.publicKey);
    kemAvailable = sharedKey.length === 32 && kem.decapsulate(pair.privateKey, ciphertext).equals(sharedKey);
  } catch { kemAvailable = false; }
  return kemAvailable;
}

export function nodeStatus(version: string): { ok: boolean; detail: string } {
  const label = version.startsWith('v') ? version : 'v' + version;
  if (!supportsNode(bridgeNodeEngine, version))
    return { ok: false, detail: `Unsupported Node.js ${label}. Install Node.js ${bridgeNodeEngine} with ML-KEM-1024 support and run ftown again.` };
  if (!hasBridgeKem())
    return { ok: false, detail: `Node.js ${label} could not perform ML-KEM-1024 key exchange. Install an official Node.js build matching ${bridgeNodeEngine} and run ftown again.` };
  return { ok: true, detail: label };
}

export function assertBridgeRuntime(): void {
  const result = nodeStatus(process.versions.node);
  if (!result.ok) throw new Error(result.detail);
}
