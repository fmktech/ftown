# ftown-tls provenance

## Toolchain
- emsdk repo commit `d18346021965ececf2500a728fa45aaa1f6e6639`, SDK `7.0.2`
  (release hash `37507073fae362a05ae25400b361901be4d35ce0`; `emcc 7.0.2 (c2d8bae9271de8ff135df8b0943e10c7c6ef80c0)`).
  emcc prints `warning: unexpected binaryen version: 134 (expected 133)`; this is the binaryen that 7.0.2 ships.
- Build host: Linux x86_64. Toolchain and build trees live in `$HOME/.cache/ftown-pq-build/`.

## OpenSSL source
- `openssl-3.6.5.tar.gz` from
  `https://github.com/openssl/openssl/releases/download/openssl-3.6.5/openssl-3.6.5.tar.gz`
- SHA-256 `a2157c2830efdec3788939b00c9b0638306d3f0bbb76dc4832ee503bb397df98`. It matches the published
  `openssl-3.6.5.tar.gz.sha256` file. `build.sh` checks the pinned value and the published file every time it runs.
- Licence: Apache License 2.0 (OpenSSL 3.x). `ftls.c` and the wrapper belong to this repository.

## Configure line (via `emconfigure ./Configure`)
```
linux-generic32 --prefix=/opt/ftown-openssl --openssldir=/nonexistent --libdir=lib --with-rand-seed=getrandom
no-asm no-threads no-shared no-dso no-engine no-ui-console no-sock no-afalgeng no-tests no-apps no-docs no-module
no-legacy no-dtls no-ssl3 no-tls1 no-tls1_1 no-srp no-psk no-srtp no-quic no-comp no-ct no-ocsp no-cms no-cmp no-ts
no-http no-gost no-idea no-rc2 no-rc4 no-rc5 no-md2 no-md4 no-mdc2 no-whirlpool no-seed no-camellia no-aria no-bf
no-cast no-des no-sm2 no-sm3 no-sm4 no-siphash no-scrypt no-dsa no-ec2m no-padlockeng no-capieng no-loadereng
no-slh-dsa no-lms no-ecx no-sm2-precomp no-ssl-trace
-Os -D__STDC_NO_ATOMICS__ -ffile-prefix-map=<build dir>=/openssl
```
Then `CROSS_COMPILE=` is emptied in the Makefile, followed by `make build_libs` and `make install_dev DESTDIR=<stage>`.
TLS 1.2 stays compiled in, but the client sets min = max = TLS 1.3. `no-ecx` removes X25519/X448/Ed25519, which the profile does not use.

## Randomness
`--with-rand-seed=getrandom` is the only seed source (`OPENSSL_RAND_SEED_GETRANDOM` in `configuration.h`).
There is no `/dev/urandom` fallback and no jitter source. In `providers/implementations/rands/seeding/rand_unix.c`,
`syscall_random()` on `__EMSCRIPTEN__` calls `getentropy()`. Emscripten's `getentropy` import (`randomFill`) calls
`crypto.getRandomValues` in browsers and workers, and `node:crypto.randomFillSync` in Node.
`loadFtownTls` refuses to load when `globalThis.crypto.getRandomValues` is missing. The test covers this.
`ftls_init()` must also return 1 (`RAND_status()` and a 32-byte `RAND_bytes`), or loading fails.

## Link flags
The module is linked twice from the same inputs. Only `-sENVIRONMENT` and the output name change between the two links:
```
emcc -Os -flto -ffile-prefix-map=<dir>=/ftown-tls ftls.c libssl.a libcrypto.a -o dist/ftown-tls.{web,node}.mjs
 -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createFtownTls -sENVIRONMENT={web,worker | node} -sFILESYSTEM=0
 -sDYNAMIC_EXECUTION=0 -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16MB -sSTACK_SIZE=1MB
 -sINCOMING_MODULE_JS_API=wasmBinary,instantiateWasm
 -sEXPORTED_FUNCTIONS=<ftls_* , malloc, free> -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString -sASSERTIONS=0
```
Both links must produce byte-identical wasm, and `build.sh` fails if they do not (`cmp`).
`build.sh` also fails if `dist/ftown-tls.web.mjs` contains `node:`, `require(` or `process.`; the current build contains none.
The wrapper compiles the wasm itself and always passes `instantiateWasm`, so the loaders never fetch the wasm on their own.

`build.sh` post-processes the web loader. Each of these patterns must occur exactly once, or the build fails:
- `var _scriptName=import.meta.url;` becomes `var _scriptName="";`
- `return new URL("ftown-tls.wasm",import.meta.url).href` becomes `return "ftown-tls.wasm"`

The build then fails if `import.meta` appears anywhere in `dist/ftown-tls.web.mjs`. Without this step, bundlers would treat the web loader as owning the wasm asset.
Both replaced code paths are unreachable, because the wrapper always supplies `instantiateWasm`.

`dist/manifest.json` records the OpenSSL version, the tarball SHA-256, the emsdk version, and the size and SHA-256 of each artifact. `ui/scripts/sync-ftown-tls.mjs` checks the wasm against it.

## Artifacts (build of 2026-12-04)
| file | raw | gzip -9 | brotli | SHA-256 |
|---|---|---|---|---|
| dist/ftown-tls.wasm | 1,534,788 | 645,734 | 529,562 | `f946797af19ba223aba572a4cb7e08b2251008a62ad1172ccee5e0898534af98` |
| dist/ftown-tls.web.mjs | 12,358 | 4,437 | 4,021 | `875e61eadc878ee987581c1e4f510bd58d9e54f4adf451ce68af3c6df4101ecc` |
| dist/ftown-tls.node.mjs | 12,699 | 4,519 | 4,127 | `213c14cdcc7282bc4ae52afbb5eb01944b99958edc9f945cee3de72efd3e3730` |
| dist/manifest.json | 566 | – | – | `6e2e53d01e963de74ce48f5f05cd95c2948bcee40cdeaa861139208211958fea` |

Reproducibility: I ran two consecutive `CLEAN=1 ./build.sh` builds. Each fully rebuilt OpenSSL from the tarball and relinked both loaders. Both runs gave byte-identical artifacts, `manifest.json` included.
The emsdk system-library cache was reused between the two builds. Both builds used the same host path.
The binary contains no build-host paths: `strings | grep /home` finds nothing.
Wall time was about 21 s per clean build on 20 cores, after the one-time emsdk install.
