// Shared logic for the ftown-tls wrapper. Environment-neutral: no imports at all.
// Entry points: ftown-tls.web.mjs (browser/worker) and ftown-tls.node.mjs (Node). Types: ftown-tls-core.d.ts.

const PUB = 2592, SIG = 4627, SEED = 32;
const MAX_CHUNK = 16384;

function bytes(v, name) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new TypeError(name + ' must be bytes');
}

function exact(v, n, name) {
  const b = bytes(v, name);
  if (b.length !== n) throw new RangeError(`${name} must be ${n} bytes`);
  return b;
}

const why = e => (e && e.message) || String(e);

/** Resolve the caller's wasm argument to a compiled module; every failure throws a descriptive error. */
async function compileWasm(wasm) {
  if (wasm instanceof WebAssembly.Module) return wasm;
  if (typeof wasm === 'string' || wasm instanceof URL) {
    const url = String(wasm);
    let res;
    try { res = await fetch(url, { credentials: 'same-origin' }); }
    catch (e) { throw new Error(`ftown-tls: fetching ${url} failed: ${why(e)}`); }
    if (!res.ok) throw new Error(`ftown-tls: fetching ${url} failed: HTTP ${res.status}`);
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    try {
      // Streaming compile requires application/wasm; otherwise (MIME misconfiguration) compile from the bytes.
      if (type === 'application/wasm' && typeof WebAssembly.compileStreaming === 'function') return await WebAssembly.compileStreaming(res);
      return await WebAssembly.compile(await res.arrayBuffer());
    } catch (e) { throw new Error(`ftown-tls: compiling ${url} failed: ${why(e)}`); }
  }
  let b;
  try { b = bytes(wasm, 'wasm'); } catch { throw new TypeError('ftown-tls: wasm must be bytes, a WebAssembly.Module or a URL'); }
  try { return await WebAssembly.compile(b); } catch (e) { throw new Error(`ftown-tls: compiling wasm bytes failed: ${why(e)}`); }
}

/**
 * Builds loadFtownTls for one Emscripten factory. Nothing is cached between calls, so a failed load
 * leaves no state behind and a later call starts from scratch.
 */
export function makeLoader(createFtownTls) {
  return async function loadFtownTls(wasm) {
    // Fail closed: OpenSSL is seeded only from getentropy() -> crypto.getRandomValues.
    if (typeof globalThis.crypto?.getRandomValues !== 'function') {
      throw new Error('crypto.getRandomValues is unavailable; refusing to load');
    }
    const module = await compileWasm(wasm);
    let fail;
    const failed = new Promise((_, reject) => { fail = reject; });
    const ready = createFtownTls({
      instantiateWasm(imports, done) {
        WebAssembly.instantiate(module, imports).then(
          instance => { try { done(instance); } catch (e) { fail(new Error('ftown-tls: start-up failed: ' + why(e))); } },
          e => fail(new Error('ftown-tls: instantiating wasm failed: ' + why(e))));
        return {};
      },
    });
    let m;
    try { m = await Promise.race([ready, failed]); }
    catch (e) { ready.catch(() => {}); throw e.message?.startsWith('ftown-tls:') ? e : new Error('ftown-tls: start-up failed: ' + why(e)); }
    if (m._ftls_init() !== 1) throw new Error('OpenSSL RNG self-test failed: ' + m.UTF8ToString(m._ftls_last_error()));
    return new FtownTls(m);
  };
}

class FtownTls {
  constructor(m) {
    this.m = m;
    this.mlDsa87 = {
      publicFromSeed: seed => this.#call([exact(seed, SEED, 'seed')], PUB,
        (p, o) => m._ftls_mldsa87_public_from_seed(p[0], o), 'ML-DSA-87 public key'),
      sign: (seed, msg) => this.#call([exact(seed, SEED, 'seed'), bytes(msg, 'message')], SIG,
        (p, o, l) => m._ftls_mldsa87_sign(p[0], p[1], l[1], o), 'ML-DSA-87 sign'),
      verify: (pub, msg, sig) => {
        const b = [bytes(pub, 'public key'), bytes(msg, 'message'), bytes(sig, 'signature')];
        if (b[0].length !== PUB || b[2].length !== SIG) return false;
        let ok = 0;
        this.#with(b, (p, l) => { ok = m._ftls_mldsa87_verify(p[0], p[1], l[1], p[2]); });
        return ok === 1;
      },
    };
  }

  /** Copies inputs into wasm memory, runs fn, then zeroes and frees every buffer. */
  #with(inputs, fn) {
    const m = this.m, ptrs = [], lens = [];
    try {
      for (const b of inputs) {
        const p = m._malloc(Math.max(1, b.length));
        if (!p) throw new Error('out of memory');
        m.HEAPU8.set(b, p);
        ptrs.push(p); lens.push(b.length);
      }
      return fn(ptrs, lens);
    } finally {
      ptrs.forEach((p, i) => { m.HEAPU8.fill(0, p, p + lens[i]); m._free(p); });
    }
  }

  #call(inputs, outLen, fn, what) {
    const m = this.m;
    const o = m._malloc(outLen);
    try {
      const ok = this.#with(inputs, (p, l) => fn(p, o, l));
      if (ok !== 1) throw new Error(what + ' failed: ' + m.UTF8ToString(m._ftls_last_error()));
      return m.HEAPU8.slice(o, o + outLen);
    } finally { m.HEAPU8.fill(0, o, o + outLen); m._free(o); }
  }

  sha256(data) {
    return this.#call([bytes(data, 'data')], 32, (p, o, l) => this.m._ftls_sha256(p[0], l[0], o), 'SHA-256');
  }

  /** TLS 1.3 client pinned to the server leaf: { spki } or { spkiSha256 }, optionally plus { certSha256 }. */
  tlsClient(pins) { return new TlsClient(this, pins); }
}

export class TlsClient {
  #m; #c = 0; #out = []; #in = []; #buf; #bufLen = MAX_CHUNK;
  /** 'new' | 'handshaking' | 'established' | 'failed' | 'closed' */
  state = 'new';
  error = '';

  constructor(lib, pins) {
    this.#m = lib.m;
    const m = this.#m;
    if (pins == null || typeof pins !== 'object' || ArrayBuffer.isView(pins) || pins instanceof ArrayBuffer) {
      throw new TypeError('tlsClient expects { spki } or { spkiSha256 }, optionally with certSha256');
    }
    if ((pins.spki == null) === (pins.spkiSha256 == null)) throw new TypeError('exactly one of spki or spkiSha256 is required');
    const spki = pins.spki == null ? null : bytes(pins.spki, 'spki');
    if (spki && spki.length === 0) throw new RangeError('spki must not be empty');
    const spkiSha = pins.spkiSha256 == null ? null : exact(pins.spkiSha256, 32, 'spkiSha256');
    const certSha = pins.certSha256 == null ? null : exact(pins.certSha256, 32, 'certSha256');
    const alloc = b => { if (!b) return 0; const p = m._malloc(b.length); m.HEAPU8.set(b, p); return p; };
    const ps = alloc(spki), ph = alloc(spkiSha), pc = alloc(certSha);
    try { this.#c = m._ftls_client_new(ps, spki ? spki.length : 0, ph, pc); }
    finally { for (const p of [ps, ph, pc]) if (p) m._free(p); }
    if (!this.#c) throw new Error('TLS client: ' + this.#err());
    this.#buf = m._malloc(this.#bufLen);
  }

  #err() { return this.#m.UTF8ToString(this.#m._ftls_last_error()); }

  #fail() {
    if (this.state !== 'failed') { this.error = this.#err() || 'TLS failure'; this.state = 'failed'; }
    this.#pump();
  }

  #pump() {
    const m = this.#m;
    for (;;) {
      const n = m._ftls_drain(this.#c, this.#buf, this.#bufLen);
      if (n <= 0) break;
      this.#out.push(m.HEAPU8.slice(this.#buf, this.#buf + n));
    }
  }

  #step() {
    const m = this.#m;
    if (this.state === 'handshaking') {
      const r = m._ftls_handshake(this.#c);
      if (r < 0) return this.#fail();
      if (r === 1) this.state = 'established';
    }
    if (this.state === 'established') {
      for (;;) {
        const n = m._ftls_read(this.#c, this.#buf, this.#bufLen);
        if (n > 0) { this.#in.push(m.HEAPU8.slice(this.#buf, this.#buf + n)); continue; }
        if (n < 0) {
          if (this.#err() === 'closed by peer') this.state = 'closed'; else return this.#fail();
        }
        break;
      }
    }
    this.#pump();
  }

  #live() { if (!this.#c) throw new Error('TLS client freed'); }

  start() {
    this.#live();
    if (this.state !== 'new') throw new Error('already started');
    this.state = 'handshaking';
    this.#step();
  }

  receive(data) {
    this.#live();
    const b = bytes(data, 'ciphertext');
    if (this.state === 'failed' || this.state === 'closed') return;
    const m = this.#m;
    for (let off = 0; off < b.length; off += this.#bufLen) {
      const part = b.subarray(off, off + this.#bufLen);
      m.HEAPU8.set(part, this.#buf);
      if (m._ftls_feed(this.#c, this.#buf, part.length) !== part.length) { this.error = 'feed failed'; this.state = 'failed'; return; }
    }
    this.#step();
  }

  takeOutgoing() { const o = this.#out; this.#out = []; return o; }

  #established() {
    this.#live();
    if (this.state !== 'established') throw new Error('TLS session not established (' + this.state + (this.error ? ': ' + this.error : '') + ')');
  }

  peerSpki() {
    this.#live();
    const m = this.#m;
    const n = m._ftls_peer_spki(this.#c, 0, 0);
    if (n <= 0) return null;
    const p = m._malloc(n);
    try { m._ftls_peer_spki(this.#c, p, n); return m.HEAPU8.slice(p, p + n); } finally { m._free(p); }
  }

  /** SHA-256 of the peer leaf certificate DER (diagnostics), or null before the server certificate arrived. */
  peerCertificateSha256() {
    this.#live();
    const m = this.#m, p = m._malloc(32);
    try { return m._ftls_peer_cert_sha256(this.#c, p) === 1 ? m.HEAPU8.slice(p, p + 32) : null; } finally { m._free(p); }
  }

  negotiated() {
    this.#established();
    const m = this.#m, s = f => m.UTF8ToString(f(this.#c));
    return { version: s(m._ftls_version), cipher: s(m._ftls_cipher), group: s(m._ftls_group) };
  }

  exporter(label, context, length) {
    this.#established();
    const m = this.#m;
    const lab = new TextEncoder().encode(label);
    const ctx = context == null ? new Uint8Array(0) : bytes(context, 'context');
    const o = m._malloc(length);
    const lp = m._malloc(lab.length + 1), cp = m._malloc(Math.max(1, ctx.length));
    try {
      m.HEAPU8.set(lab, lp); m.HEAPU8[lp + lab.length] = 0; m.HEAPU8.set(ctx, cp);
      if (m._ftls_export(this.#c, lp, lab.length, cp, ctx.length, context == null ? 0 : 1, o, length) !== 1) {
        throw new Error('exporter failed: ' + this.#err());
      }
      return m.HEAPU8.slice(o, o + length);
    } finally { m.HEAPU8.fill(0, o, o + length); m._free(o); m._free(lp); m._free(cp); }
  }

  write(data) {
    this.#established();
    const m = this.#m, b = bytes(data, 'plaintext');
    for (let off = 0; off < b.length; off += this.#bufLen) {
      const part = b.subarray(off, off + this.#bufLen);
      m.HEAPU8.set(part, this.#buf);
      const n = m._ftls_write(this.#c, this.#buf, part.length);
      if (n !== part.length) { this.#fail(); throw new Error('write failed: ' + this.error); }
    }
    this.#pump();
  }

  read() { this.#live(); const i = this.#in; this.#in = []; return i; }

  /** Queues close_notify (drain with takeOutgoing) and frees native state. */
  close() {
    if (!this.#c) return;
    const m = this.#m;
    if (this.state === 'established') { m._ftls_close(this.#c); this.#pump(); }
    m._ftls_free(this.#c);
    m.HEAPU8.fill(0, this.#buf, this.#buf + this.#bufLen);
    m._free(this.#buf);
    this.#c = 0;
    if (this.state !== 'failed') this.state = 'closed';
  }
}
