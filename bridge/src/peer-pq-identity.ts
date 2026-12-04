import { execFile } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, X509Certificate, type KeyPairKeyObjectResult } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { selfSignedCertificate } from './direct-transport/dtls-identity.js';

export interface PeerPqIdentity { cert: string; key: string; fingerprint256: string }

const FILE = 'peer-pq-identity.json';
const invalid = () => new Error('Invalid stored post-quantum bridge identity. Restore the original identity from a trusted backup.');

// Node 22 can verify these keys with OpenSSL 3.5 but does not expose their key type.
// RFC 9881 defines an absent-parameters algorithm identifier and a 2592-byte public key.
const ML_DSA_87_SPKI_PREFIX = Buffer.from('30820a32300b060960864801650304031303820a2100', 'hex');

export function isPeerPqCertificate(cert: X509Certificate): boolean {
  const publicKey = cert.publicKey;
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const now = Date.now();
  return spki.length === ML_DSA_87_SPKI_PREFIX.length + 2592 && spki.subarray(0, ML_DSA_87_SPKI_PREFIX.length).equals(ML_DSA_87_SPKI_PREFIX)
    && Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo) && cert.verify(publicKey);
}

function validate(cert: string, key: string): PeerPqIdentity {
  try {
    const x509 = new X509Certificate(cert);
    if (isPeerPqCertificate(x509) && x509.checkPrivateKey(createPrivateKey(key))) return { cert, key, fingerprint256: x509.fingerprint256 };
  } catch { /* Only the operator recovery message leaves this boundary. */ }
  throw invalid();
}

/** A missing identity is normal until the operator generates one. Reading never writes or repairs it. */
export function loadPeerPqIdentity(dataDir: string): PeerPqIdentity | null {
  let fd: number;
  try { fd = openSync(join(dataDir, 'security', FILE), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024 || (process.platform !== 'win32' && (stat.mode & 0o077))) throw invalid();
    let stored: { cert: string; key: string };
    try { stored = JSON.parse(readFileSync(fd, 'utf8')); } catch { throw invalid(); }
    if (!stored || typeof stored.cert !== 'string' || typeof stored.key !== 'string') throw invalid();
    return validate(stored.cert, stored.key);
  } finally { closeSync(fd); }
}

async function generate(directory: string): Promise<PeerPqIdentity> {
  // Our Node 22 type declarations predate native ML-DSA key generation on Node 24.
  const generateNative = generateKeyPairSync as typeof generateKeyPairSync & ((algorithm: 'ml-dsa-87') => KeyPairKeyObjectResult);
  try {
    const key = generateNative('ml-dsa-87').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const now = Date.now();
    return validate(selfSignedCertificate(key, 'ftown-peer-pq', new Date(now - 86_400_000), new Date(now + 3652 * 86_400_000)), key);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ERR_INVALID_ARG_VALUE' && code !== 'ERR_OSSL_EVP_UNSUPPORTED') throw error;
  }
  try {
    await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'ML-DSA-87', '-noenc', '-days', '3652', '-subj', '/CN=ftown-peer-pq',
      '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'keyUsage=critical,digitalSignature', '-keyout', 'key.pem', '-out', 'cert.pem'],
    { cwd: directory, timeout: 30_000, windowsHide: true });
  } catch { throw new Error('Creating this identity requires Node with ML-DSA-87 key generation or OpenSSL 3.5+ on PATH.'); }
  const [cert, key] = await Promise.all([readFile(join(directory, 'cert.pem'), 'utf8'), readFile(join(directory, 'key.pem'), 'utf8')]);
  return validate(cert, key);
}

/** Publish the certificate and key together. Concurrent operators always receive the winning identity. */
export async function createPeerPqIdentity(dataDir: string): Promise<PeerPqIdentity> {
  const existing = loadPeerPqIdentity(dataDir);
  if (existing) return existing;
  const directory = join(dataDir, 'security');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(directory, '.peer-pq-'));
  try {
    const { cert, key } = await generate(temporary);
    const staged = join(temporary, FILE);
    const handle = await open(staged, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify({ cert, key })); await handle.sync(); } finally { await handle.close(); }
    try { await link(staged, join(directory, FILE)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (process.platform !== 'win32') {
      const parent = await open(directory, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    }
    const winner = loadPeerPqIdentity(dataDir);
    if (!winner) throw invalid();
    return winner;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
