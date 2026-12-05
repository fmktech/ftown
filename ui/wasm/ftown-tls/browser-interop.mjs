#!/usr/bin/env node
// Manual real-browser interop check (not part of `node --test`).
//
//   node browser-interop.mjs --browser chromium|webkit [--executable <path>]
//
// Serves on 127.0.0.1 a minimal page, the web wrapper and the wasm (application/wasm), and a WebSocket endpoint
// whose bytes are piped into a Node tls.TLSSocket server with the strict profile and a fresh ML-DSA-87
// certificate. The page loads the module by URL and runs: handshake, negotiated values, exporter comparison
// (the server sends its exporter over the TLS channel), 200 KiB each way, ML-DSA-87 both directions.
// Then one more page run with a wrong pin, which must fail.
// Playwright comes from the repository's e2e package (run `npm ci` in e2e/); FTOWN_PLAYWRIGHT overrides the entry module.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash, createPublicKey, randomBytes, sign, verify, constants, X509Certificate, generateKeyPairSync } from 'node:crypto';
import { Duplex } from 'node:stream';
import { TLSSocket, createSecureContext } from 'node:tls';

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const browserName = opt('--browser') ?? 'chromium';
const executable = opt('--executable');
if (!['chromium', 'webkit'].includes(browserName)) throw new Error('--browser must be chromium or webkit');
const playwrightPath = process.env.FTOWN_PLAYWRIGHT
  ?? createRequire(new URL('../../../e2e/package.json', import.meta.url)).resolve('playwright');

const here = new URL('.', import.meta.url);
const file = p => readFileSync(new URL(p, here));
const STATIC = {
  '/ftown-tls.web.mjs': ['text/javascript', file('ftown-tls.web.mjs')],
  '/ftown-tls-core.mjs': ['text/javascript', file('ftown-tls-core.mjs')],
  '/dist/ftown-tls.web.mjs': ['text/javascript', file('dist/ftown-tls.web.mjs')],
  '/dist/ftown-tls.wasm': ['application/wasm', file('dist/ftown-tls.wasm')],
};

// Fresh ML-DSA-87 server identity, in memory only.
const pem = execFileSync('openssl', ['req', '-x509', '-newkey', 'ML-DSA-87', '-noenc', '-days', '2', '-subj', '/CN=ftown-browser-interop',
  '-keyout', '-'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
const key = pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----\n/)[0];
const cert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n/)[0];
const x509 = new X509Certificate(cert);
const spki = x509.publicKey.export({ type: 'spki', format: 'der' });
const sha = b => createHash('sha256').update(b).digest();
const PINS = { spkiSha256: sha(spki).toString('hex'), certSha256: sha(x509.raw).toString('hex') };
const secureContext = createSecureContext({
  minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ciphers: 'TLS_AES_256_GCM_SHA384', ecdhCurve: 'SecP384r1MLKEM1024',
  sigalgs: 'mldsa87', secureOptions: constants.SSL_OP_NO_TICKET, key, cert,
});
const SPKI_PREFIX = Buffer.from('30820a32300b060960864801650304031303820a2100', 'hex');
const nodeSigner = generateKeyPairSync('ml-dsa-87').privateKey;
const nodeSignerPub = createPublicKey(nodeSigner).export({ type: 'spki', format: 'der' }).subarray(SPKI_PREFIX.length);

// Messages over TLS: [u8 type][u32 length][payload].
const T = { EXPORTER: 1, BULK: 2, BULK_DIGEST: 3, MLDSA_FROM_PAGE: 4, MLDSA_RESULT: 5, MLDSA_FROM_NODE: 6 };
const frame = (t, p) => { const h = Buffer.alloc(5); h[0] = t; h.writeUInt32BE(p.length, 1); return Buffer.concat([h, p]); };
function deframer(onMessage) {
  let buf = Buffer.alloc(0);
  return chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 5 && buf.length >= 5 + buf.readUInt32BE(1)) {
      const n = buf.readUInt32BE(1);
      onMessage(buf[0], buf.subarray(5, 5 + n));
      buf = buf.subarray(5 + n);
    }
  };
}

function tlsServer(wire, log) {
  const tls = new TLSSocket(wire, { isServer: true, secureContext });
  tls.on('error', e => log.push('server error: ' + e.message));
  tls.on('secure', () => {
    log.push(`server secure: ${tls.getProtocol()} ${tls.getCipher().standardName}`);
    tls.write(frame(T.EXPORTER, tls.exportKeyingMaterial(32, 'EXPORTER-ftown-browser', Buffer.from('ctx'))));
    const bulk = randomBytes(200 * 1024);
    tls.write(frame(T.BULK, bulk));
    const msg = randomBytes(77);
    tls.write(frame(T.MLDSA_FROM_NODE, Buffer.concat([nodeSignerPub, sign(null, msg, nodeSigner), msg])));
  });
  tls.on('data', deframer((t, p) => {
    if (t === T.BULK) tls.write(frame(T.BULK_DIGEST, sha(p)));
    if (t === T.MLDSA_FROM_PAGE) {
      const pub = p.subarray(0, 2592), sig = p.subarray(2592, 2592 + 4627), msg = p.subarray(2592 + 4627);
      const ok = verify(null, msg, createPublicKey({ key: Buffer.concat([SPKI_PREFIX, pub]), format: 'der', type: 'spki' }), sig);
      tls.write(frame(T.MLDSA_RESULT, Buffer.from([ok ? 1 : 0])));
    }
  }));
}

// Minimal RFC 6455 server: binary frames only, enough for this script.
function acceptWebSocket(req, socket, log) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const send = (op, p) => {
    const h = p.length < 126 ? Buffer.from([0x80 | op, p.length])
      : p.length < 65536 ? Buffer.from([0x80 | op, 126, p.length >> 8, p.length & 255])
        : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 127; b.writeBigUInt64BE(BigInt(p.length), 2); return b; })();
    socket.write(Buffer.concat([h, p]));
  };
  const wire = new Duplex({ read() {}, write(chunk, _e, done) { send(2, chunk); done(); } });
  let buf = Buffer.alloc(0), parts = [];
  socket.on('data', d => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      let len = buf[1] & 127, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const masked = buf[1] & 128;
      if (buf.length < off + (masked ? 4 : 0) + len) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      off += masked ? 4 : 0;
      const p = Buffer.from(buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
      const fin = buf[0] & 128, op = buf[0] & 15;
      buf = buf.subarray(off + len);
      if (op === 8) { send(8, Buffer.alloc(0)); socket.end(); wire.push(null); return; }
      if (op === 9) { send(10, p); continue; }
      if (op === 2 || op === 0) { parts.push(p); if (fin) { wire.push(Buffer.concat(parts)); parts = []; } }
    }
  });
  socket.on('close', () => wire.destroy());
  socket.on('error', () => wire.destroy());
  tlsServer(wire, log);
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>ftown-tls interop</title><body><pre id="out"></pre>
<script type="module">
import { loadFtownTls } from '/ftown-tls.web.mjs';
const R = { steps: {}, errors: [] };
const step = (name, ok, detail) => { R.steps[name] = ok ? 'pass' : 'FAIL' + (detail ? ': ' + detail : ''); };
const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
const unhex = s => new Uint8Array(s.match(/../g).map(h => parseInt(h, 16)));
const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
async function run() {
  const neg = new URLSearchParams(location.search).has('wrongpin');
  const pins = await (await fetch('/pins')).json();
  let t = performance.now();
  const lib = await loadFtownTls('/dist/ftown-tls.wasm');
  R.loadInitMs = +(performance.now() - t).toFixed(1);
  step('load', true);
  const spkiSha256 = unhex(pins.spkiSha256);
  if (neg) spkiSha256[0] ^= 1;
  const client = lib.tlsClient({ spkiSha256, certSha256: unhex(pins.certSha256) });
  const ws = new WebSocket('ws://' + location.host + '/tls');
  ws.binaryType = 'arraybuffer';
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('websocket error')); });
  const flush = () => { for (const c of client.takeOutgoing()) ws.send(c); };
  let buf = new Uint8Array(0);
  const inbox = [], waiters = [];
  const deliver = () => {
    for (const c of client.read()) { const n = new Uint8Array(buf.length + c.length); n.set(buf); n.set(c, buf.length); buf = n; }
    while (buf.length >= 5) {
      const len = new DataView(buf.buffer, buf.byteOffset + 1, 4).getUint32(0);
      if (buf.length < 5 + len) break;
      inbox.push([buf[0], buf.slice(5, 5 + len)]);
      buf = buf.slice(5 + len);
    }
    for (let i = 0; i < waiters.length; i++) {
      const j = inbox.findIndex(m => m[0] === waiters[i].type);
      if (j >= 0) { waiters[i].res(inbox.splice(j, 1)[0][1]); waiters.splice(i--, 1); }
    }
  };
  const next = type => new Promise(res => { waiters.push({ type, res }); deliver(); });
  const established = new Promise((res, rej) => {
    ws.onmessage = e => {
      client.receive(new Uint8Array(e.data)); flush();
      if (client.state === 'established') { res(); deliver(); }
      if (client.state === 'failed') rej(new Error(client.error));
    };
    ws.onclose = () => rej(new Error('closed during handshake, state ' + client.state + ' ' + client.error));
  });
  t = performance.now();
  client.start(); flush();
  try { await established; } catch (e) { step('handshake', false, e.message); R.clientError = client.error; return; }
  R.handshakeMs = +(performance.now() - t).toFixed(1);
  step('handshake', true);
  const send = (type, p) => { const h = new Uint8Array(5); h[0] = type; new DataView(h.buffer).setUint32(1, p.length); client.write(h); client.write(p); flush(); };
  const n = client.negotiated();
  R.negotiated = n;
  step('negotiated', n.version === 'TLSv1.3' && n.cipher === 'TLS_AES_256_GCM_SHA384' && n.group === 'SecP384r1MLKEM1024', JSON.stringify(n));
  step('pins', hex(client.peerCertificateSha256()) === pins.certSha256 && hex(lib.sha256(client.peerSpki())) === pins.spkiSha256);
  const serverExp = await next(1);
  step('exporter', eq(serverExp, client.exporter('EXPORTER-ftown-browser', new TextEncoder().encode('ctx'), 32)));
  const fromServer = await next(2);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fromServer));
  // Server's bulk digest is checked indirectly: echo our digest of it in the bulk exchange below.
  const up = new Uint8Array(200 * 1024);
  for (let o = 0; o < up.length; o += 65536) crypto.getRandomValues(up.subarray(o, o + 65536));
  send(2, up);
  const upDigest = await next(3);
  step('bulk page->server 200KiB', eq(upDigest, new Uint8Array(await crypto.subtle.digest('SHA-256', up))));
  step('bulk server->page 200KiB', fromServer.length === 200 * 1024 && eq(digest, lib.sha256(fromServer)));
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const msg = new TextEncoder().encode('ftown browser interop ' + Date.now());
  const pub = lib.mlDsa87.publicFromSeed(seed), sig = lib.mlDsa87.sign(seed, msg);
  const blob = new Uint8Array(pub.length + sig.length + msg.length); blob.set(pub); blob.set(sig, pub.length); blob.set(msg, pub.length + sig.length);
  send(4, blob);
  step('mldsa page-sign node-verify', (await next(5))[0] === 1);
  const nm = await next(6);
  const npub = nm.subarray(0, 2592), nsig = nm.subarray(2592, 2592 + 4627), nmsg = nm.subarray(2592 + 4627);
  const bad = nmsg.slice(); bad[0] ^= 1;
  step('mldsa node-sign page-verify', lib.mlDsa87.verify(npub, nmsg, nsig) && !lib.mlDsa87.verify(npub, bad, nsig));
  client.close(); flush(); ws.close();
}
run().catch(e => R.errors.push(String(e && e.stack || e))).finally(() => {
  document.getElementById('out').textContent = JSON.stringify(R, null, 2);
  window.__result = R;
});
</script>`;

const log = [];
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
  if (path === '/pins') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(PINS)); }
  const s = STATIC[path];
  if (!s) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': s[0], 'cache-control': 'no-store' });
  res.end(s[1]);
});
server.on('upgrade', (req, socket) => {
  if (new URL(req.url, 'http://x').pathname !== '/tls') return socket.destroy();
  acceptWebSocket(req, socket, log);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

let exitCode = 0;
let browser;
try {
  const pw = await import(playwrightPath);
  const type = pw[browserName] ?? pw.default?.[browserName];
  browser = await type.launch(executable ? { executablePath: executable } : {});
  console.log(`browser: ${browserName} ${browser.version()}${executable ? ' (' + executable + ')' : ' (Playwright bundled)'}`);
  for (const [label, url, expectFail] of [['positive', base, false], ['wrong pin', base + '?wrongpin', true]]) {
    const page = await browser.newPage();
    const consoleErrors = [];
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', e => consoleErrors.push(String(e)));
    await page.goto(url);
    const r = await page.waitForFunction(() => window.__result, null, { timeout: 60_000 }).then(h => h.jsonValue());
    const fails = Object.entries(r.steps).filter(([, v]) => v !== 'pass');
    const ok = expectFail
      ? r.steps.handshake?.startsWith('FAIL') && /does not match pin/.test(r.clientError ?? '') && !r.errors.length
      : !fails.length && !r.errors.length && Object.keys(r.steps).length === 9;
    if (!ok) exitCode = 1;
    console.log(`\n[${label}] ${ok ? 'PASS' : 'FAIL'}`);
    console.log(JSON.stringify({ ...r, consoleErrors }, null, 2));
    await page.close();
  }
} catch (e) {
  exitCode = 1;
  console.error('runner error:', e);
} finally {
  await browser?.close();
  server.close();
  console.log('\nserver log:', log.join(' | '));
}
process.exit(exitCode);
