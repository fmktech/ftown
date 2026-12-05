// node --test ui/wasm/ftown-tls/interop.test.mjs
// Interop of the WASM OpenSSL client/ML-DSA/SHA-256 against Node's own TLS and crypto.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify, X509Certificate, constants } from 'node:crypto';
import { duplexPair } from 'node:stream';
import { TLSSocket, createSecureContext } from 'node:tls';
import { createServer } from 'node:http';
import { loadFtownTls } from './ftown-tls.node.mjs';
import * as webEntry from './ftown-tls.web.mjs';

const lib = await loadFtownTls(readFileSync(new URL('./dist/ftown-tls.wasm', import.meta.url)));

const PROFILE = {
  minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ciphers: 'TLS_AES_256_GCM_SHA384',
  ecdhCurve: 'SecP384r1MLKEM1024', sigalgs: 'mldsa87', secureOptions: constants.SSL_OP_NO_TICKET,
};

// Certificates are generated in memory (openssl writes key+cert to stdout); nothing touches disk.
function selfSigned(...newkey) {
  const pem = execFileSync('openssl', ['req', '-x509', '-newkey', ...newkey, '-noenc', '-days', '2', '-subj', '/CN=ftown-test',
    '-keyout', '-'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  const key = pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----\n/)[0];
  const cert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n/)[0];
  const x = new X509Certificate(cert);
  const spki = new Uint8Array(x.publicKey.export({ type: 'spki', format: 'der' }));
  return { key, cert, spki, spkiSha256: createHash('sha256').update(spki).digest(), certSha256: createHash('sha256').update(x.raw).digest() };
}
const mldsa = selfSigned('ML-DSA-87');

/** Connect the WASM client to a Node TLSSocket server over an in-memory duplex pair. */
function connect(serverOpts, { pins, cert = mldsa } = {}) {
  const [a, b] = duplexPair();
  const server = new TLSSocket(b, { isServer: true, secureContext: createSecureContext({ ...serverOpts, key: cert.key, cert: cert.cert }) });
  const client = lib.tlsClient(pins ?? { spki: cert.spki });
  const received = [];
  let serverError = null;
  server.on('error', e => { serverError = e; });
  const flush = () => { for (const c of client.takeOutgoing()) a.write(c); };
  const result = new Promise(resolve => {
    let secure = false;
    const check = () => {
      received.push(...client.read());
      if (client.state === 'established' && secure) resolve('ok');
      if (client.state === 'failed') resolve('failed');
    };
    server.on('secure', () => { secure = true; check(); });
    a.on('data', d => { client.receive(d); flush(); check(); });
    a.on('end', () => setImmediate(() => resolve(client.state === 'established' && secure ? 'ok' : 'failed')));
    server.on('close', () => setImmediate(() => resolve(client.state === 'established' && secure ? 'ok' : 'failed')));
  });
  client.start();
  flush();
  return { client, server, a, result, received, flush, get serverError() { return serverError; } };
}

const eq = (x, y) => Buffer.from(x).equals(Buffer.from(y));

test('handshake with the fixed profile; both sides observe TLS 1.3 / AES-256-GCM / SecP384r1MLKEM1024', async () => {
  const s = connect(PROFILE);
  assert.equal(await s.result, 'ok', s.client.error);
  const neg = s.client.negotiated();
  assert.deepEqual(neg, { version: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384', group: 'SecP384r1MLKEM1024' });
  assert.equal(s.server.getProtocol(), 'TLSv1.3');
  assert.equal(s.server.getCipher().standardName, 'TLS_AES_256_GCM_SHA384');
  // Node exposes no server-side negotiated-group API; record what it reports.
  console.log('# server getEphemeralKeyInfo():', JSON.stringify(s.server.getEphemeralKeyInfo?.()), 'server sigalgs:', JSON.stringify(s.server.getSharedSigalgs?.()));
  assert.equal(Object.keys(s.server.getPeerCertificate() ?? {}).length, 0, 'client presented no certificate');
  assert.ok(eq(s.client.peerSpki(), mldsa.spki), 'client-observed SPKI equals server certificate SPKI');
  s.client.close(); s.server.destroy();
});

test('a different pinned SPKI fails the handshake before any application data', async () => {
  const other = selfSigned('ML-DSA-87').spki;
  const s = connect(PROFILE, { pins: { spki: other } });
  assert.equal(await s.result, 'failed');
  assert.match(s.client.error, /SPKI does not match pin/);
  assert.throws(() => s.client.write(new Uint8Array([1])), /not established/);
  assert.throws(() => s.client.exporter('x', null, 32), /not established/);
  s.client.close(); s.server.destroy();
});

test('exporter matches Node on both sides and differs across sessions', async () => {
  const values = [];
  for (let i = 0; i < 2; i++) {
    const s = connect(PROFILE);
    assert.equal(await s.result, 'ok', s.client.error);
    const ctx = new TextEncoder().encode('ftown-ctx');
    const w = s.client.exporter('EXPORTER-ftown-test', ctx, 64);
    const n = s.server.exportKeyingMaterial(64, 'EXPORTER-ftown-test', Buffer.from(ctx));
    assert.ok(eq(w, n), 'exporter equal');
    const w0 = s.client.exporter('EXPORTER-ftown-test', new Uint8Array(0), 32);
    assert.ok(eq(w0, s.server.exportKeyingMaterial(32, 'EXPORTER-ftown-test', Buffer.alloc(0))), 'empty context equal');
    values.push(Buffer.from(w));
    s.client.close(); s.server.destroy();
  }
  assert.ok(!values[0].equals(values[1]), 'exporter differs across sessions');
});

test('application data round-trips both ways (200 KiB and 1000 small writes)', async () => {
  const s = connect(PROFILE);
  assert.equal(await s.result, 'ok', s.client.error);
  const big = randomBytes(200 * 1024);
  // client -> server
  const got = [];
  let total = 0;
  const serverGot = new Promise(r => s.server.on('data', d => { got.push(d); total += d.length; if (total >= big.length + 1000 * 3) r(); }));
  s.client.write(big);
  for (let i = 0; i < 1000; i++) s.client.write(new TextEncoder().encode(String(i % 1000).padStart(3, '0')));
  s.flush();
  await serverGot;
  const all = Buffer.concat(got);
  assert.ok(all.subarray(0, big.length).equals(big));
  for (let i = 0; i < 1000; i++) assert.equal(all.subarray(big.length + i * 3, big.length + i * 3 + 3).toString(), String(i).padStart(3, '0'));
  // server -> client
  const big2 = randomBytes(200 * 1024);
  const want = Buffer.concat([big2, ...Array.from({ length: 1000 }, (_, i) => Buffer.from([i & 255]))]);
  s.received.length = 0;
  const clientGot = new Promise(r => {
    const t = setInterval(() => { if (s.received.reduce((n, c) => n + c.length, 0) >= want.length) { clearInterval(t); r(); } }, 5);
  });
  s.server.write(big2);
  for (let i = 0; i < 1000; i++) s.server.write(Buffer.from([i & 255]));
  await clientGot;
  assert.ok(Buffer.concat(s.received).equals(want));
  s.client.close(); s.server.destroy();
});

for (const [name, opts, cert] of [
  ['only X25519', { ...PROFILE, ecdhCurve: 'X25519' }],
  ['only X25519MLKEM768', { ...PROFILE, ecdhCurve: 'X25519MLKEM768' }],
  ['only an ECDSA P-256 certificate', { ...PROFILE, sigalgs: undefined }, () => selfSigned('EC', '-pkeyopt', 'ec_paramgen_curve:P-256')],
  ['only an RSA certificate', { ...PROFILE, sigalgs: undefined }, () => selfSigned('rsa:2048')],
  ['only TLS 1.2', { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384', ecdhCurve: 'P-384' }],
]) {
  test(`negative: server with ${name} fails on the client side`, async () => {
    const c = cert ? cert() : mldsa;
    const s = connect(opts, { cert: c });
    assert.equal(await s.result, 'failed');
    assert.equal(s.client.state, 'failed');
    console.log(`# ${name}: client error = ${s.client.error}`);
    s.client.close(); s.server.destroy();
  });
}

// ML-DSA-87 seed-only PKCS#8 (RFC 9881 / draft-ietf-lamps-dilithium-certificates "seed" CHOICE).
const seedPkcs8 = seed => createPrivateKey({ key: Buffer.concat([Buffer.from('3034020100300b0609608648016503040313042280 20'.replace(/ /g, ''), 'hex'), seed]), format: 'der', type: 'pkcs8' });
const rawPub = key => createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(22);
const pubKeyFromRaw = raw => createPublicKey({ key: Buffer.concat([Buffer.from('30820a32300b060960864801650304031303820a2100', 'hex'), raw]), format: 'der', type: 'spki' });

test('ML-DSA-87: seed-derived public keys, cross sign/verify, tamper rejection', () => {
  for (let i = 0; i < 3; i++) {
    const seed = randomBytes(32);
    const node = seedPkcs8(seed);
    const pub = lib.mlDsa87.publicFromSeed(seed);
    assert.equal(pub.length, 2592);
    assert.ok(eq(pub, rawPub(node)), 'WASM and Node derive the same public key from a seed');
    const msg = randomBytes(100 + i * 1000);
    const sigW = lib.mlDsa87.sign(seed, msg);
    assert.equal(sigW.length, 4627);
    assert.ok(verify(null, msg, pubKeyFromRaw(pub), sigW), 'Node verifies WASM signature');
    const sigN = sign(null, msg, node);
    assert.ok(lib.mlDsa87.verify(pub, msg, sigN), 'WASM verifies Node signature');
    const badMsg = Buffer.from(msg); badMsg[0] ^= 1;
    const badSig = Buffer.from(sigN); badSig[10] ^= 1;
    assert.equal(lib.mlDsa87.verify(pub, badMsg, sigN), false);
    assert.equal(lib.mlDsa87.verify(pub, msg, badSig), false);
    assert.equal(lib.mlDsa87.verify(pub, msg, sigN.subarray(1)), false);
    assert.equal(verify(null, badMsg, pubKeyFromRaw(pub), sigW), false);
  }
});

test('SHA-256 matches Node', () => {
  for (const n of [0, 1, 55, 56, 64, 1000, 1 << 20]) {
    const d = randomBytes(n);
    assert.ok(eq(lib.sha256(d), createHash('sha256').update(d).digest()), `len ${n}`);
  }
  assert.equal(Buffer.from(lib.sha256(new TextEncoder().encode('abc'))).toString('hex'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('fails closed without crypto.getRandomValues', async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    await assert.rejects(loadFtownTls(readFileSync(new URL('./dist/ftown-tls.wasm', import.meta.url))), /getRandomValues is unavailable/);
  } finally { Object.defineProperty(globalThis, 'crypto', saved); }
});

const shaOf = b => createHash('sha256').update(b).digest();
const flip = b => { const c = Buffer.from(b); c[0] ^= 1; return c; };

test('pin forms: spki, spkiSha256, each with and without certSha256, succeed', async () => {
  for (const pins of [
    { spki: mldsa.spki }, { spkiSha256: mldsa.spkiSha256 },
    { spki: mldsa.spki, certSha256: mldsa.certSha256 }, { spkiSha256: mldsa.spkiSha256, certSha256: mldsa.certSha256 },
  ]) {
    const s = connect(PROFILE, { pins });
    assert.equal(await s.result, 'ok', `${Object.keys(pins)}: ${s.client.error}`);
    assert.ok(eq(s.client.peerCertificateSha256(), mldsa.certSha256));
    assert.ok(eq(shaOf(s.client.peerSpki()), mldsa.spkiSha256));
    s.client.close(); s.server.destroy();
  }
});

test('pin failures: wrong spkiSha256, wrong certSha256 with right SPKI', async () => {
  for (const [pins, re] of [
    [{ spkiSha256: flip(mldsa.spkiSha256) }, /SPKI does not match pin/],
    [{ spki: mldsa.spki, certSha256: flip(mldsa.certSha256) }, /certificate does not match pin/],
    [{ spkiSha256: mldsa.spkiSha256, certSha256: flip(mldsa.certSha256) }, /certificate does not match pin/],
  ]) {
    const s = connect(PROFILE, { pins });
    assert.equal(await s.result, 'failed');
    assert.match(s.client.error, re);
    assert.throws(() => s.client.write(new Uint8Array([1])), /not established/);
    s.client.close(); s.server.destroy();
  }
});

test('pin construction errors: both, neither, wrong digest length, bare bytes', () => {
  assert.throws(() => lib.tlsClient({ spki: mldsa.spki, spkiSha256: mldsa.spkiSha256 }), /exactly one/);
  assert.throws(() => lib.tlsClient({}), /exactly one/);
  assert.throws(() => lib.tlsClient({ certSha256: mldsa.certSha256 }), /exactly one/);
  assert.throws(() => lib.tlsClient({ spkiSha256: new Uint8Array(31) }), /32 bytes/);
  assert.throws(() => lib.tlsClient({ spki: mldsa.spki, certSha256: new Uint8Array(33) }), /32 bytes/);
  assert.throws(() => lib.tlsClient(mldsa.spki), /expects/);
});

const wasmBytes = readFileSync(new URL('./dist/ftown-tls.wasm', import.meta.url));

async function withServer(fn) {
  const server = createServer((req, res) => {
    if (req.url === '/ftown-tls.wasm') { res.writeHead(200, { 'content-type': 'application/wasm' }); res.end(wasmBytes); }
    else if (req.url === '/octet.wasm') { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(wasmBytes); }
    else if (req.url === '/truncated.wasm') { res.writeHead(200, { 'content-type': 'application/wasm' }); res.end(wasmBytes.subarray(0, 100000)); }
    else { res.writeHead(404); res.end('missing'); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await fn(base); } finally { server.close(); }
}

const smoke = async l => assert.equal(Buffer.from(l.sha256(new TextEncoder().encode('abc'))).toString('hex').slice(0, 8), 'ba7816bf');

for (const [name, load] of [['node entry', loadFtownTls], ['web entry', webEntry.loadFtownTls]]) {
  test(`loader (${name}): URL path rejects 404, truncated and unreachable; retry succeeds; MIME fallback`, async () => {
    await withServer(async base => {
      await assert.rejects(load(`${base}/missing.wasm`), /HTTP 404/);
      await assert.rejects(load(`${base}/truncated.wasm`), /compiling .* failed/);
      await assert.rejects(load('http://127.0.0.1:1/ftown-tls.wasm'), /fetching .* failed/);
      await smoke(await load(`${base}/ftown-tls.wasm`));
      await smoke(await load(new URL(`${base}/octet.wasm`)));
    });
  });
  test(`loader (${name}): bytes and WebAssembly.Module paths, corrupt input rejects, retry succeeds`, async () => {
    await assert.rejects(load(wasmBytes.subarray(0, 5000)), /compiling wasm bytes failed/);
    await assert.rejects(load(new Uint8Array([0, 1, 2, 3])), /compiling wasm bytes failed/);
    await assert.rejects(load(new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))), /ftown-tls: (instantiating wasm|start-up) failed/);
    await assert.rejects(load(42), /must be bytes/);
    await smoke(await load(new WebAssembly.Module(wasmBytes)));
    await smoke(await load(wasmBytes));
  });
}
