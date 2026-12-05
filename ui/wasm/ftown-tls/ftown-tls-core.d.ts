export type Bytes = Uint8Array | ArrayBuffer | ArrayBufferView;
export type TlsState = 'new' | 'handshaking' | 'established' | 'failed' | 'closed';

export type TlsPins =
  | { spki: Bytes; spkiSha256?: undefined; certSha256?: Bytes }
  | { spki?: undefined; spkiSha256: Bytes; certSha256?: Bytes };
// spki: full leaf SubjectPublicKeyInfo DER. spkiSha256: 32-byte SHA-256 of it.
// certSha256: optional 32-byte SHA-256 of the leaf certificate DER; must also match when given.

export interface FtownTls {
  sha256(data: Bytes): Uint8Array;
  mlDsa87: {
    /** 2592-byte public key for a 32-byte FIPS 204 seed. */
    publicFromSeed(seed: Bytes): Uint8Array;
    /** Pure ML-DSA-87, empty context; 4627-byte signature. */
    sign(seed: Bytes, message: Bytes): Uint8Array;
    verify(publicKey: Bytes, message: Bytes, signature: Bytes): boolean;
  };
  /**
   * TLS 1.3 client (SecP384r1MLKEM1024 / mldsa87 / TLS_AES_256_GCM_SHA384) pinned to the server leaf.
   * Throws at construction unless exactly one of spki / spkiSha256 is given.
   */
  tlsClient(pins: TlsPins): TlsClient;
}

export declare class TlsClient {
  readonly state: TlsState;
  readonly error: string;
  start(): void;
  receive(ciphertext: Bytes): void;
  takeOutgoing(): Uint8Array[];
  peerSpki(): Uint8Array | null;
  /** SHA-256 of the peer leaf certificate DER, for diagnostics. */
  peerCertificateSha256(): Uint8Array | null;
  negotiated(): { version: string; cipher: string; group: string };
  exporter(label: string, context: Bytes | null, length: number): Uint8Array;
  write(plaintext: Bytes): void;
  read(): Uint8Array[];
  close(): void;
}

/**
 * Load from wasm bytes, a compiled module, or a same-origin URL. Rejects (never hangs) on fetch failure, non-2xx,
 * compile or instantiate error, or missing crypto.getRandomValues. Nothing is cached; a later call may retry.
 */
export declare function loadFtownTls(wasm: Bytes | WebAssembly.Module | string | URL): Promise<FtownTls>;
