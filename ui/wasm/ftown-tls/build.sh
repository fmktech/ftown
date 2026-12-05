#!/usr/bin/env bash
# Reproducible build of dist/ftown-tls.{mjs,wasm}: OpenSSL (static, Emscripten) + ftls.c.
# Toolchain and build trees live in $FTOWN_PQ_BUILD (default $HOME/.cache/ftown-pq-build).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${FTOWN_PQ_BUILD:-$HOME/.cache/ftown-pq-build}"
EMSDK_VERSION="7.0.2"
EMSDK_COMMIT="d18346021965ececf2500a728fa45aaa1f6e6639"   # emsdk repo commit used for install
OPENSSL_VERSION="3.6.5"
OPENSSL_SHA256="a2157c2830efdec3788939b00c9b0638306d3f0bbb76dc4832ee503bb397df98"
JOBS="${JOBS:-$(nproc)}"

mkdir -p "$ROOT/dl" "$ROOT/src"

# ---- toolchain ----
if [ ! -d "$ROOT/emsdk" ]; then
  git clone https://github.com/emscripten-core/emsdk "$ROOT/emsdk"
fi
git -C "$ROOT/emsdk" checkout -q "$EMSDK_COMMIT"
"$ROOT/emsdk/emsdk" install "$EMSDK_VERSION" >/dev/null
"$ROOT/emsdk/emsdk" activate "$EMSDK_VERSION" >/dev/null
# shellcheck disable=SC1091
source "$ROOT/emsdk/emsdk_env.sh" >/dev/null 2>&1
emcc --version | head -1

# ---- OpenSSL source (official GitHub release, SHA-256 pinned and cross-checked with the published .sha256) ----
TARBALL="$ROOT/dl/openssl-$OPENSSL_VERSION.tar.gz"
URL="https://github.com/openssl/openssl/releases/download/openssl-$OPENSSL_VERSION/openssl-$OPENSSL_VERSION.tar.gz"
[ -f "$TARBALL" ] || curl -fsSL -o "$TARBALL" "$URL"
[ -f "$TARBALL.sha256" ] || curl -fsSL -o "$TARBALL.sha256" "$URL.sha256"
echo "$OPENSSL_SHA256  $TARBALL" | sha256sum -c -
[ "$(cut -d' ' -f1 "$TARBALL.sha256")" = "$OPENSSL_SHA256" ] || { echo "published .sha256 disagrees with pin" >&2; exit 1; }

BUILD="$ROOT/build/openssl-$OPENSSL_VERSION"
STAGE="$ROOT/build/openssl-$OPENSSL_VERSION-stage"
PREFIX="$STAGE/opt/ftown-openssl"   # fixed --prefix so no build-host path is embedded
if [ ! -f "$PREFIX/lib/libssl.a" ] || [ "${CLEAN:-0}" = 1 ]; then
  rm -rf "$BUILD" "$STAGE"
  mkdir -p "$ROOT/build"
  tar -xzf "$TARBALL" -C "$ROOT/build"
  cd "$BUILD"
  # Seeding: only getentropy() (Emscripten -> crypto.getRandomValues). No /dev/urandom fallback, no jitter.
  OPENSSL_CONFIG=(linux-generic32 --prefix=/opt/ftown-openssl --openssldir=/nonexistent --libdir=lib
    --with-rand-seed=getrandom
    no-asm no-threads no-shared no-dso no-engine no-ui-console no-sock no-afalgeng no-tests no-apps
    no-docs no-module no-legacy no-dtls no-ssl3 no-tls1 no-tls1_1 no-srp no-psk no-srtp no-quic
    no-comp no-ct no-ocsp no-cms no-cmp no-ts no-http no-gost no-idea no-rc2 no-rc4 no-rc5 no-md2 no-md4
    no-mdc2 no-whirlpool no-seed no-camellia no-aria no-bf no-cast no-des no-sm2 no-sm3 no-sm4
    no-siphash no-scrypt no-dsa no-ec2m no-padlockeng no-capieng no-loadereng no-slh-dsa no-lms
    no-ecx no-sm2-precomp no-ssl-trace)
  emconfigure ./Configure "${OPENSSL_CONFIG[@]}" \
    -Os -D__STDC_NO_ATOMICS__ -ffile-prefix-map="$BUILD"=/openssl >/dev/null
  sed -i 's|^CROSS_COMPILE=.*|CROSS_COMPILE=|' Makefile
  emmake make -j"$JOBS" build_libs >/dev/null
  emmake make install_dev DESTDIR="$STAGE" >/dev/null
fi

# ---- module ----
cd "$HERE"
mkdir -p dist
EXPORTS='_malloc,_free,_ftls_init,_ftls_last_error,_ftls_sha256,_ftls_mldsa87_public_from_seed,_ftls_mldsa87_sign,_ftls_mldsa87_verify,_ftls_client_new,_ftls_feed,_ftls_pending_out,_ftls_drain,_ftls_handshake,_ftls_write,_ftls_read,_ftls_peer_spki,_ftls_peer_cert_sha256,_ftls_version,_ftls_cipher,_ftls_group,_ftls_export,_ftls_close,_ftls_free'
rm -f dist/ftown-tls.mjs
# Two JS loaders (web+worker / node) around one wasm. The wasm is built from identical inputs both times; the
# second link must reproduce it byte for byte, which is checked below.
link() { # $1 = environment, $2 = output js
  emcc -Os -flto -ffile-prefix-map="$HERE"=/ftown-tls -I"$PREFIX/include" ftls.c \
    "$PREFIX/lib/libssl.a" "$PREFIX/lib/libcrypto.a" \
    -o "$2" \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createFtownTls \
    -sENVIRONMENT="$1" -sFILESYSTEM=0 -sDYNAMIC_EXECUTION=0 \
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16MB -sSTACK_SIZE=1MB \
    -sINCOMING_MODULE_JS_API=wasmBinary,instantiateWasm \
    -sEXPORTED_FUNCTIONS="$EXPORTS" -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString \
    -sASSERTIONS=0
}
link web,worker dist/ftown-tls.web.mjs
mv dist/ftown-tls.web.wasm dist/ftown-tls.wasm
link node dist/ftown-tls.node.mjs
cmp dist/ftown-tls.wasm dist/ftown-tls.node.wasm || { echo "web and node wasm differ" >&2; exit 1; }
rm dist/ftown-tls.node.wasm
# The loaders never fetch the wasm themselves (the wrapper always passes instantiateWasm), but rename the default
# so a stray fallback would point at the shared file.
sed -i 's/ftown-tls\.\(web\|node\)\.wasm/ftown-tls.wasm/g' dist/ftown-tls.web.mjs dist/ftown-tls.node.mjs
if grep -E "node:|require\(|process\." dist/ftown-tls.web.mjs; then echo "web loader contains Node-specific code" >&2; exit 1; fi
# Remove the web loader's import.meta.url uses so bundlers do not treat it as owning (and re-emitting) the wasm.
# Both are on paths the wrapper never reaches (it always supplies instantiateWasm). Each pattern must occur exactly once.
node - dist/ftown-tls.web.mjs <<'JS'
const fs = require('fs'), f = process.argv[2];
let s = fs.readFileSync(f, 'utf8');
for (const [from, to] of [
  ['var _scriptName=import.meta.url;', 'var _scriptName="";'],
  ['return new URL("ftown-tls.wasm",import.meta.url).href', 'return "ftown-tls.wasm"'],
]) {
  const n = s.split(from).length - 1;
  if (n !== 1) { console.error(`web loader patch: expected 1 occurrence of ${from}, found ${n}`); process.exit(1); }
  s = s.replace(from, to);
}
fs.writeFileSync(f, s);
JS
if grep -n "import\.meta" dist/ftown-tls.web.mjs; then echo "web loader still references import.meta" >&2; exit 1; fi
# Machine-readable manifest (consumed by ui/scripts/sync-ftown-tls.mjs).
node - "$OPENSSL_VERSION" "$OPENSSL_SHA256" "$EMSDK_VERSION" <<'JS' > dist/manifest.json
const fs = require('fs'), { createHash } = require('crypto');
const [openssl, opensslSha256, emsdk] = process.argv.slice(2);
const files = {};
for (const n of ['ftown-tls.wasm', 'ftown-tls.web.mjs', 'ftown-tls.node.mjs']) {
  const b = fs.readFileSync('dist/' + n);
  files[n] = { bytes: b.length, sha256: createHash('sha256').update(b).digest('hex') };
}
console.log(JSON.stringify({ openssl, opensslSha256, emsdk, files }, null, 2));
JS
ls -l dist
sha256sum dist/ftown-tls.wasm dist/ftown-tls.web.mjs dist/ftown-tls.node.mjs dist/manifest.json
