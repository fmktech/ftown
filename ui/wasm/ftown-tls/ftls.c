/*
 * ftls.c — minimal OpenSSL glue for the FTown browser TLS / ML-DSA module.
 *
 * Exported surface (all return 1 on success / 0 on failure unless noted):
 *
 *   int  ftls_init(void)
 *        Self-test: pulls 32 bytes from the OpenSSL DRBG (seeded only from
 *        getentropy(), i.e. crypto.getRandomValues). Must return 1 before
 *        anything else is used; the JS wrapper refuses to continue otherwise.
 *   int  ftls_sha256(const uint8_t *in, size_t len, uint8_t out32[32])
 *   int  ftls_mldsa87_public_from_seed(const uint8_t seed[32], uint8_t pub[2592])
 *   int  ftls_mldsa87_sign(const uint8_t seed[32], const uint8_t *msg, size_t len,
 *                          uint8_t sig[4627])
 *        Pure ML-DSA-87 (FIPS 204, empty context, hedged/randomised signing).
 *        The private key is rebuilt from the seed per call and freed
 *        (OpenSSL cleanses ML-DSA key material on free).
 *   int  ftls_mldsa87_verify(const uint8_t pub[2592], const uint8_t *msg, size_t len,
 *                            const uint8_t sig[4627])                -> 1 valid / 0
 *
 *   TLS 1.3 client over memory BIOs, fixed profile:
 *     TLS 1.3 only, group SecP384r1MLKEM1024 only, sigalg mldsa87 only,
 *     TLS_AES_256_GCM_SHA384 only, no tickets / resumption / 0-RTT,
 *     no client certificate. X.509 chain validation is replaced by pins on
 *     the leaf certificate, checked in constant time inside the certificate
 *     verify callback; any mismatch aborts the handshake before Finished, so
 *     no application data can flow to an unpinned server. The TLS layer still
 *     checks the server's CertificateVerify signature with the leaf key.
 *
 *   ftls_conn *ftls_client_new(const uint8_t *spki, size_t spki_len,
 *                              const uint8_t *spki_sha256, const uint8_t *cert_sha256)
 *        Exactly one of spki (full DER, spki_len > 0) or spki_sha256 (32 bytes,
 *        SHA-256 of the leaf SPKI DER) must be non-NULL. cert_sha256 (32 bytes,
 *        SHA-256 of the leaf certificate DER) is optional; when non-NULL it must
 *        also match. Returns NULL on error (see ftls_last_error).
 *   int  ftls_feed(c, const uint8_t *in, size_t len)        ciphertext in; bytes accepted
 *   int  ftls_pending_out(c)                                ciphertext bytes queued
 *   int  ftls_drain(c, uint8_t *out, size_t cap)            ciphertext out; bytes written
 *   int  ftls_handshake(c)   1 done, 0 want more I/O, -1 failed (fatal)
 *   int  ftls_write(c, const uint8_t *p, size_t len)        bytes written, -1 fatal
 *   int  ftls_read(c, uint8_t *out, size_t cap)             bytes read, 0 none, -1 fatal/closed
 *   int  ftls_peer_spki(c, uint8_t *out, size_t cap)        DER length (call with cap 0 for size)
 *   int  ftls_peer_cert_sha256(c, uint8_t out32[32])        1 if a peer certificate is present
 *   const char *ftls_version(c) / ftls_cipher(c) / ftls_group(c)
 *   int  ftls_export(c, label, label_len, ctx, ctx_len, use_ctx, out, out_len)
 *        RFC 8446 exporter; use_ctx=0 passes no context (in TLS 1.3 identical to an empty one)
 *   int  ftls_close(c)                                      queue close_notify
 *   void ftls_free(c)
 *   const char *ftls_last_error(void)                       last OpenSSL / glue error
 */
#include <stdint.h>
#include <string.h>
#include <openssl/ssl.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <openssl/x509.h>
#include <openssl/core_names.h>
#include <openssl/params.h>
#include <openssl/crypto.h>
#include <emscripten/emscripten.h>

#define EXPORT EMSCRIPTEN_KEEPALIVE
#define MLDSA87_PUB 2592
#define MLDSA87_SIG 4627

static char last_err[256];

static void set_err(const char *where) {
    unsigned long e = ERR_get_error();
    if (e) {
        char buf[200];
        ERR_error_string_n(e, buf, sizeof buf);
        snprintf(last_err, sizeof last_err, "%s: %s", where, buf);
    } else {
        snprintf(last_err, sizeof last_err, "%s", where);
    }
    ERR_clear_error();
}

EXPORT const char *ftls_last_error(void) { return last_err; }

static int rng_ok = 0;

EXPORT int ftls_init(void) {
    unsigned char probe[32];
    if (RAND_status() != 1 || RAND_bytes(probe, sizeof probe) != 1) {
        set_err("ftls_init: no entropy source");
        rng_ok = 0;
        return 0;
    }
    OPENSSL_cleanse(probe, sizeof probe);
    rng_ok = 1;
    return 1;
}

EXPORT int ftls_sha256(const uint8_t *in, size_t len, uint8_t *out32) {
    unsigned int n = 0;
    if (EVP_Digest(in, len, out32, &n, EVP_sha256(), NULL) != 1 || n != 32) { set_err("sha256"); return 0; }
    return 1;
}

static EVP_PKEY *mldsa_from_seed(const uint8_t *seed) {
    EVP_PKEY *pkey = NULL;
    EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_from_name(NULL, "ML-DSA-87", NULL);
    OSSL_PARAM params[2];
    params[0] = OSSL_PARAM_construct_octet_string(OSSL_PKEY_PARAM_ML_DSA_SEED, (void *)seed, 32);
    params[1] = OSSL_PARAM_construct_end();
    if (ctx == NULL || EVP_PKEY_fromdata_init(ctx) != 1
        || EVP_PKEY_fromdata(ctx, &pkey, EVP_PKEY_KEYPAIR, params) != 1) {
        set_err("mldsa87 key from seed");
        pkey = NULL;
    }
    EVP_PKEY_CTX_free(ctx);
    return pkey;
}

EXPORT int ftls_mldsa87_public_from_seed(const uint8_t *seed, uint8_t *pub) {
    size_t n = MLDSA87_PUB;
    EVP_PKEY *k = mldsa_from_seed(seed);
    int ok = k && EVP_PKEY_get_octet_string_param(k, OSSL_PKEY_PARAM_PUB_KEY, pub, MLDSA87_PUB, &n) == 1 && n == MLDSA87_PUB;
    if (!ok) set_err("mldsa87 public key");
    EVP_PKEY_free(k);
    return ok;
}

EXPORT int ftls_mldsa87_sign(const uint8_t *seed, const uint8_t *msg, size_t len, uint8_t *sig) {
    if (!rng_ok) { snprintf(last_err, sizeof last_err, "not initialised"); return 0; }
    size_t n = MLDSA87_SIG;
    int ok = 0;
    EVP_PKEY *k = mldsa_from_seed(seed);
    EVP_PKEY_CTX *ctx = k ? EVP_PKEY_CTX_new_from_pkey(NULL, k, NULL) : NULL;
    EVP_SIGNATURE *alg = EVP_SIGNATURE_fetch(NULL, "ML-DSA-87", NULL);
    if (ctx && alg && EVP_PKEY_sign_message_init(ctx, alg, NULL) == 1
        && EVP_PKEY_sign(ctx, sig, &n, msg, len) == 1 && n == MLDSA87_SIG) ok = 1;
    if (!ok) set_err("mldsa87 sign");
    EVP_SIGNATURE_free(alg);
    EVP_PKEY_CTX_free(ctx);
    EVP_PKEY_free(k);
    return ok;
}

EXPORT int ftls_mldsa87_verify(const uint8_t *pub, const uint8_t *msg, size_t len, const uint8_t *sig) {
    int ok = 0;
    EVP_PKEY *k = NULL;
    EVP_PKEY_CTX *kctx = EVP_PKEY_CTX_new_from_name(NULL, "ML-DSA-87", NULL);
    OSSL_PARAM params[2];
    params[0] = OSSL_PARAM_construct_octet_string(OSSL_PKEY_PARAM_PUB_KEY, (void *)pub, MLDSA87_PUB);
    params[1] = OSSL_PARAM_construct_end();
    if (kctx && EVP_PKEY_fromdata_init(kctx) == 1 && EVP_PKEY_fromdata(kctx, &k, EVP_PKEY_PUBLIC_KEY, params) == 1) {
        EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_from_pkey(NULL, k, NULL);
        EVP_SIGNATURE *alg = EVP_SIGNATURE_fetch(NULL, "ML-DSA-87", NULL);
        if (ctx && alg && EVP_PKEY_verify_message_init(ctx, alg, NULL) == 1
            && EVP_PKEY_verify(ctx, sig, MLDSA87_SIG, msg, len) == 1) ok = 1;
        EVP_SIGNATURE_free(alg);
        EVP_PKEY_CTX_free(ctx);
    }
    ERR_clear_error();
    EVP_PKEY_free(k);
    EVP_PKEY_CTX_free(kctx);
    return ok;
}

/* ---------------- TLS client ---------------- */

typedef struct ftls_conn {
    SSL_CTX *ctx;
    SSL *ssl;
    BIO *in;   /* network -> ssl */
    BIO *out;  /* ssl -> network */
    uint8_t *pin;          /* full SPKI DER, or NULL */
    size_t pin_len;
    uint8_t spki_sha[32];
    int has_spki_sha;
    uint8_t cert_sha[32];
    int has_cert_sha;
    int failed;
} ftls_conn;

static int conn_idx = -1;

static int leaf_spki(X509 *leaf, uint8_t **der) {
    X509_PUBKEY *pk = leaf ? X509_get_X509_PUBKEY(leaf) : NULL;
    return pk ? i2d_X509_PUBKEY(pk, der) : -1;
}

/* Replaces chain validation: the leaf SPKI must equal the pin exactly. */
static int pin_verify(X509_STORE_CTX *store, void *arg) {
    (void)arg;
    SSL *ssl = X509_STORE_CTX_get_ex_data(store, SSL_get_ex_data_X509_STORE_CTX_idx());
    ftls_conn *c = ssl ? SSL_get_ex_data(ssl, conn_idx) : NULL;
    X509 *leaf = X509_STORE_CTX_get0_cert(store);
    uint8_t *der = NULL;
    int n = leaf_spki(leaf, &der);
    int spki_ok = 0, cert_ok = 1;
    uint8_t h[32];
    if (c && n > 0) {
        if (c->pin)
            spki_ok = (size_t)n == c->pin_len && CRYPTO_memcmp(der, c->pin, c->pin_len) == 0;
        else if (c->has_spki_sha)
            spki_ok = ftls_sha256(der, (size_t)n, h) && CRYPTO_memcmp(h, c->spki_sha, 32) == 0;
        if (c->has_cert_sha) {
            uint8_t *cder = NULL;
            int cn = i2d_X509(leaf, &cder);
            cert_ok = cn > 0 && ftls_sha256(cder, (size_t)cn, h) && CRYPTO_memcmp(h, c->cert_sha, 32) == 0;
            OPENSSL_free(cder);
        }
    }
    OPENSSL_free(der);
    if (!spki_ok || !cert_ok) {
        X509_STORE_CTX_set_error(store, X509_V_ERR_CERT_REJECTED);
        snprintf(last_err, sizeof last_err, !spki_ok ? "server SPKI does not match pin" : "server certificate does not match pin");
        return 0;
    }
    return 1;
}

EXPORT void ftls_free(ftls_conn *c) {
    if (!c) return;
    SSL_free(c->ssl); /* frees both BIOs */
    SSL_CTX_free(c->ctx);
    OPENSSL_free(c->pin);
    OPENSSL_free(c);
}

EXPORT ftls_conn *ftls_client_new(const uint8_t *pin, size_t pin_len, const uint8_t *spki_sha, const uint8_t *cert_sha) {
    if (!rng_ok) { snprintf(last_err, sizeof last_err, "not initialised"); return NULL; }
    if ((pin != NULL) == (spki_sha != NULL)) {
        snprintf(last_err, sizeof last_err, "exactly one of spki or spkiSha256 is required"); return NULL;
    }
    if (pin != NULL && (pin_len == 0 || pin_len > 8192)) { snprintf(last_err, sizeof last_err, "invalid spki pin"); return NULL; }
    if (conn_idx < 0) conn_idx = SSL_get_ex_new_index(0, NULL, NULL, NULL, NULL);
    ftls_conn *c = OPENSSL_zalloc(sizeof *c);
    if (!c) return NULL;
    if (pin) {
        c->pin = OPENSSL_memdup(pin, pin_len);
        c->pin_len = pin_len;
        if (!c->pin) goto fail;
    } else {
        memcpy(c->spki_sha, spki_sha, 32);
        c->has_spki_sha = 1;
    }
    if (cert_sha) { memcpy(c->cert_sha, cert_sha, 32); c->has_cert_sha = 1; }
    c->ctx = SSL_CTX_new(TLS_client_method());
    if (!c->ctx
        || !SSL_CTX_set_min_proto_version(c->ctx, TLS1_3_VERSION)
        || !SSL_CTX_set_max_proto_version(c->ctx, TLS1_3_VERSION)
        || !SSL_CTX_set1_groups_list(c->ctx, "SecP384r1MLKEM1024")
        || !SSL_CTX_set1_sigalgs_list(c->ctx, "mldsa87")
        || !SSL_CTX_set_ciphersuites(c->ctx, "TLS_AES_256_GCM_SHA384")) goto fail;
    /* The TLS 1.2 cipher list is unused: min = max = TLS 1.3. */
    SSL_CTX_set_options(c->ctx, SSL_OP_NO_TICKET | SSL_OP_NO_COMPRESSION | SSL_OP_NO_RENEGOTIATION);
    SSL_CTX_set_session_cache_mode(c->ctx, SSL_SESS_CACHE_OFF);
    SSL_CTX_set_max_early_data(c->ctx, 0);
    SSL_CTX_set_verify(c->ctx, SSL_VERIFY_PEER, NULL);
    SSL_CTX_set_cert_verify_callback(c->ctx, pin_verify, NULL);
    c->ssl = SSL_new(c->ctx);
    c->in = BIO_new(BIO_s_mem());
    c->out = BIO_new(BIO_s_mem());
    if (!c->ssl || !c->in || !c->out) { BIO_free(c->in); BIO_free(c->out); goto fail; }
    BIO_set_mem_eof_return(c->in, -1);
    BIO_set_mem_eof_return(c->out, -1);
    SSL_set_bio(c->ssl, c->in, c->out);
    SSL_set_ex_data(c->ssl, conn_idx, c);
    SSL_set_connect_state(c->ssl);
    return c;
fail:
    set_err("client_new");
    ftls_free(c);
    return NULL;
}

EXPORT int ftls_feed(ftls_conn *c, const uint8_t *in, size_t len) {
    int n = BIO_write(c->in, in, (int)len);
    return n < 0 ? 0 : n;
}

EXPORT int ftls_pending_out(ftls_conn *c) { return (int)BIO_ctrl_pending(c->out); }

EXPORT int ftls_drain(ftls_conn *c, uint8_t *out, size_t cap) {
    int n = BIO_read(c->out, out, (int)cap);
    return n < 0 ? 0 : n;
}

static int io_result(ftls_conn *c, int r, const char *where) {
    int e = SSL_get_error(c->ssl, r);
    if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) { ERR_clear_error(); return 0; }
    if (e == SSL_ERROR_ZERO_RETURN) { snprintf(last_err, sizeof last_err, "closed by peer"); return -1; }
    c->failed = 1;
    if (last_err[0]) ERR_clear_error(); /* keep the specific reason (e.g. pin mismatch) */
    else if (ERR_peek_error()) set_err(where);
    else if (!last_err[0]) snprintf(last_err, sizeof last_err, "%s: error %d", where, e);
    return -1;
}

EXPORT int ftls_handshake(ftls_conn *c) {
    if (c->failed) return -1;
    if (SSL_is_init_finished(c->ssl)) return 1;
    last_err[0] = 0;
    int r = SSL_do_handshake(c->ssl);
    if (r == 1) {
        /* Defence in depth: re-check the negotiated profile. */
        const char *g = SSL_get0_group_name(c->ssl);
        if (SSL_version(c->ssl) != TLS1_3_VERSION || g == NULL || strcmp(g, "SecP384r1MLKEM1024") != 0
            || strcmp(SSL_get_cipher_name(c->ssl), "TLS_AES_256_GCM_SHA384") != 0) {
            c->failed = 1;
            snprintf(last_err, sizeof last_err, "negotiated profile mismatch");
            return -1;
        }
        return 1;
    }
    return io_result(c, r, "handshake") == 0 ? 0 : -1;
}

EXPORT int ftls_write(ftls_conn *c, const uint8_t *p, size_t len) {
    if (c->failed || !SSL_is_init_finished(c->ssl)) return -1;
    size_t w = 0;
    last_err[0] = 0;
    int r = SSL_write_ex(c->ssl, p, len, &w);
    if (r == 1) return (int)w;
    return io_result(c, r, "write") == 0 ? 0 : -1;
}

EXPORT int ftls_read(ftls_conn *c, uint8_t *out, size_t cap) {
    if (c->failed || !SSL_is_init_finished(c->ssl)) return -1;
    size_t n = 0;
    last_err[0] = 0;
    int r = SSL_read_ex(c->ssl, out, cap, &n);
    if (r == 1) return (int)n;
    return io_result(c, r, "read");
}

EXPORT int ftls_peer_spki(ftls_conn *c, uint8_t *out, size_t cap) {
    X509 *leaf = SSL_get0_peer_certificate(c->ssl);
    uint8_t *der = NULL;
    int n = leaf_spki(leaf, &der);
    if (n <= 0) { OPENSSL_free(der); return 0; }
    if (cap >= (size_t)n && out) memcpy(out, der, n);
    OPENSSL_free(der);
    return n;
}

EXPORT int ftls_peer_cert_sha256(ftls_conn *c, uint8_t *out32) {
    X509 *leaf = SSL_get0_peer_certificate(c->ssl);
    uint8_t *der = NULL;
    int n = leaf ? i2d_X509(leaf, &der) : -1;
    int ok = n > 0 && ftls_sha256(der, (size_t)n, out32);
    OPENSSL_free(der);
    return ok;
}

EXPORT const char *ftls_version(ftls_conn *c) { return SSL_get_version(c->ssl); }
EXPORT const char *ftls_cipher(ftls_conn *c) { return SSL_get_cipher_name(c->ssl); }
EXPORT const char *ftls_group(ftls_conn *c) {
    const char *g = SSL_get0_group_name(c->ssl);
    return g ? g : "";
}

EXPORT int ftls_export(ftls_conn *c, const char *label, size_t label_len, const uint8_t *ctx, size_t ctx_len,
                       int use_ctx, uint8_t *out, size_t out_len) {
    if (c->failed || !SSL_is_init_finished(c->ssl)) return 0;
    if (SSL_export_keying_material(c->ssl, out, out_len, label, label_len, ctx, ctx_len, use_ctx) != 1) {
        set_err("export");
        return 0;
    }
    return 1;
}

EXPORT int ftls_close(ftls_conn *c) {
    int r = SSL_shutdown(c->ssl);
    ERR_clear_error();
    return r >= 0;
}
