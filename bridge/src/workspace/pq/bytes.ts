/** Byte helpers shared by the bridge and the browser. No platform imports. */

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export type Bytes = Uint8Array<ArrayBuffer>;

export function utf8(text: string): Bytes {
  return encoder.encode(text);
}

export function fromUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** Canonical unpadded base64url only. The encoded length is bounded before decoding. */
export function fromBase64Url(value: unknown, min: number, max = min): Bytes {
  if (typeof value !== 'string' || value.length < Math.ceil(min * 4 / 3) || value.length > Math.ceil(max * 4 / 3) ||
      !/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) throw new Error('Invalid base64url');
  // Alphabet and length are right, so only the unused bits of the last character can differ from what an encoder writes. They must be zero.
  const rest = value.length % 4;
  if (rest && !(rest === 2 ? 'AQgw' : 'AEIMQUYcgkosw048').includes(value[value.length - 1])) throw new Error('Non-canonical base64url');
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  if (binary.length < min || binary.length > max) throw new Error('Invalid base64url length');
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function concatBytes(...parts: readonly Uint8Array[]): Bytes {
  let length = 0;
  for (const part of parts) length += part.length;
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

export function startsWithBytes(value: Uint8Array, prefix: Uint8Array): boolean {
  return value.length >= prefix.length && equalBytes(value.subarray(0, prefix.length), prefix);
}

export function fromHex(hex: string): Bytes {
  if (hex.length % 2 || !/^[0-9a-f]*$/.test(hex)) throw new Error('Invalid hex');
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

export function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export function uint32(value: number): Bytes {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error('Invalid length');
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

/** Length-prefixed concatenation, so adjacent variable-length fields cannot be re-split. */
export function frameBytes(...parts: readonly Uint8Array[]): Bytes {
  return concatBytes(...parts.flatMap(part => [uint32(part.length), part]));
}
