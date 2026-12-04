import { constants, X509Certificate } from 'node:crypto';
import { Duplex } from 'node:stream';
import { connect, createSecureContext, TLSSocket, type SecureContext, type SecureContextOptions } from 'node:tls';
import type { LinkDataChannel } from './peer-link.js';
import { isPeerPqCertificate } from './peer-pq-identity.js';

const profile: SecureContextOptions = {
  minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768',
  ciphers: 'TLS_AES_256_GCM_SHA384', secureOptions: constants.SSL_OP_NO_TICKET,
};
const WIRE_CHUNK = 12 * 1024;
const MAX_FRAME = 256 * 1024;
const DRAIN_THRESHOLD = 2 * 1024 * 1024;
const MAX_BUFFER = 8 * 1024 * 1024;
const READY = 0, TEXT = 1, BINARY = 2;

function tlsProfile(requireMlDsa: boolean): SecureContextOptions {
  return requireMlDsa ? { ...profile, ecdhCurve: 'SecP384r1MLKEM1024', sigalgs: 'mldsa87' } : profile;
}

export function peerHybridTlsAvailable(requireMlDsa = false): boolean {
  try { createSecureContext(tlsProfile(requireMlDsa)); return true; } catch { return false; }
}

/** TLS authenticates possession of the certificate whose SHA-256 hash arrived in authenticated peer signaling. */
export function wrapPeerTlsChannel(dc: LinkDataChannel, opts: {
  server: boolean; cert: string; key: string; peerFingerprint: string; requireMlDsa?: boolean;
}): LinkDataChannel {
  if (!dc.sendMessageBinary || !/^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(opts.peerFingerprint)) {
    throw new Error('Invalid hybrid TLS peer channel or certificate fingerprint');
  }
  const expected = opts.peerFingerprint.toUpperCase();
  const context = peerContext(opts.cert, opts.key, opts.requireMlDsa === true);
  const { wire, ...transport } = peerDataTransport(dc);
  return secureChannel(wire, context, { ...opts, accepts: fingerprint => fingerprint === expected }, transport);
}

/** Ordered SCTP byte stream for protocols which manage and verify their own TLS socket. */
export function openPeerDataStream(dc: LinkDataChannel, onOpen: (wire: Duplex) => void): Duplex {
  const transport = peerDataTransport(dc);
  const { wire } = transport;
  wire.once('close', () => transport.close());
  transport.bind(() => onOpen(wire), reason => wire.destroy(reason ? new Error(reason) : undefined));
  return wire;
}

function peerDataTransport(dc: LinkDataChannel) {
  if (!dc.sendMessageBinary) throw new Error('Binary peer channel required');
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let blockedWrite: ((error?: Error | null) => void) | undefined;
  // Node TLS expects a byte stream. SCTP delivers ordered, reliable binary messages, each with a size limit.
  const wire: Duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      let offset = 0;
      const flush = () => {
        drainTimer = undefined;
        blockedWrite = undefined;
        try {
          while (offset < chunk.length) {
            if (wire.destroyed || !dc.isOpen()) throw new Error('Peer channel closed');
            if ((dc.bufferedAmount?.() ?? 0) > DRAIN_THRESHOLD) {
              blockedWrite = done;
              drainTimer = setTimeout(flush, 4);
              drainTimer.unref();
              return;
            }
            const end = Math.min(offset + WIRE_CHUNK, chunk.length);
            // libdatachannel returns false for an accepted, buffered send.
            if (!dc.sendMessageBinary!(chunk.subarray(offset, end)) && !(dc.isOpen() && dc.bufferedAmount)) {
              throw new Error('Peer channel send failed');
            }
            offset = end;
          }
          done();
        } catch (error) { done(error instanceof Error ? error : new Error('Peer channel send failed')); }
      };
      flush();
    },
  });

  return {
    wire,
    bufferedAmount: () => dc.bufferedAmount?.() ?? 0,
    close() {
      clearTimeout(drainTimer);
      blockedWrite?.(new Error('Peer channel closed'));
      blockedWrite = undefined;
      try { dc.close(); } catch { /* Underlying channel may already have closed. */ }
    },
    bind(start: () => void, close: (reason?: string) => void) {
      dc.onClosed(() => close());
      dc.onError(() => close('Peer transport failed'));
      dc.onMessage(message => {
        if (wire.destroyed) return;
        if (typeof message === 'string' || message.byteLength > WIRE_CHUNK || wire.readableLength + message.byteLength > MAX_BUFFER) {
          return close('Invalid peer TLS transport data');
        }
        wire.push(Buffer.isBuffer(message) ? message : Buffer.from(message));
      });
      dc.onOpen(start);
      if (dc.isOpen()) queueMicrotask(start);
    },
  };
}

function peerContext(cert: string, key: string, strict: boolean): SecureContext {
  if (strict && !isPeerPqCertificate(new X509Certificate(cert))) throw new Error('The pinned TLS profile requires an ML-DSA-87 identity');
  return createSecureContext({ ...tlsProfile(strict), cert, key });
}

/** Prepare one strict TLS context for a listener and all its outbound connections. */
export function createPeerLanTls(cert: string, key: string) {
  const context = peerContext(cert, key, true);
  return (wire: Duplex, opts: { server: boolean; accepts: (fingerprint: string) => boolean }): LinkDataChannel =>
    secureChannel(wire, context, { ...opts, requireMlDsa: true }, {
      bind: start => queueMicrotask(start), close: () => wire.destroy(), bufferedAmount: () => 0,
    });
}

function secureChannel(wire: Duplex, secureContext: SecureContext, opts: {
  server: boolean; requireMlDsa?: boolean; accepts: (fingerprint: string) => boolean;
}, transport: {
  bufferedAmount(): number; close(): void; bind(start: () => void, close: (reason?: string) => void): void;
}): LinkDataChannel {
  const requireMlDsa = opts.requireMlDsa === true;
  let socket: TLSSocket | undefined;
  let closed = false, verified = false, ready = false;
  let onOpen: (() => void) | undefined, onClosed: (() => void) | undefined;
  let onError: ((reason: string) => void) | undefined, onMessage: ((message: string | Buffer) => void) | undefined;

  function close(reason?: string) {
    if (closed) return;
    closed = true;
    socket?.destroy();
    wire.destroy();
    try { transport.close(); } catch { /* Underlying channel may already have closed. */ }
    try { if (reason) onError?.(reason); } finally { onClosed?.(); }
  }
  wire.on('error', () => close('Peer TLS transport failed'));

  // TLS plaintext is a byte stream. Prefix each logical message with a type and a four-byte network-order length.
  // Fill one bounded frame incrementally; a split header or a large frame arriving in small records stays linear.
  const header = Buffer.alloc(5);
  let headerUsed = 0, body: Buffer | undefined, bodyUsed = 0;
  function receive(data: Buffer) {
    if (!verified) return close('Unverified peer TLS data');
    let offset = 0;
    while (!closed && offset < data.length) {
      if (!body) {
        const count = data.copy(header, headerUsed, offset, offset + Math.min(5 - headerUsed, data.length - offset));
        offset += count; headerUsed += count;
        if (headerUsed < 5) return;
        const length = header.readUInt32BE(1);
        if (length > MAX_FRAME || (ready ? header[0] !== TEXT && header[0] !== BINARY : header[0] !== READY || length !== 0)) {
          return close('Invalid peer TLS frame');
        }
        body = Buffer.allocUnsafe(length);
        bodyUsed = 0;
      }
      const count = data.copy(body, bodyUsed, offset, offset + Math.min(body.length - bodyUsed, data.length - offset));
      offset += count;
      bodyUsed += count;
      if (bodyUsed < body.length) return;
      const frame = body, type = header[0];
      body = undefined; headerUsed = 0;
      if (type === READY) {
        ready = true;
        onOpen?.();
      } else {
        onMessage?.(type === TEXT ? frame.toString('utf8') : frame);
      }
    }
  }
  function authenticate() {
    if (!socket || closed) return close('Peer TLS handshake failed');
    try {
      const peer = socket.getPeerX509Certificate();
      if (socket.getProtocol() !== 'TLSv1.3' || !peer || (requireMlDsa && !isPeerPqCertificate(peer))
        || !opts.accepts(peer.fingerprint256)) {
        return close('Peer TLS certificate verification failed');
      }
    } catch { return close('Peer TLS certificate verification failed'); }
    verified = true;
    // No caller sees an open channel until the peer also confirms that it has checked our certificate.
    socket.write(Buffer.alloc(5));
  }
  function start() {
    if (closed || socket || wire.destroyed) return;
    try {
      if (opts.server) {
        socket = new TLSSocket(wire, { secureContext, isServer: true, requestCert: true, rejectUnauthorized: false });
        socket.once('secure', authenticate);
      } else {
        socket = connect({ socket: wire, secureContext, rejectUnauthorized: false }, authenticate);
      }
      socket.on('error', () => close('Peer TLS handshake or transport failed'));
      socket.once('close', () => close());
      socket.once('end', () => close());
      socket.on('data', receive);
    } catch { close('Peer TLS setup failed'); }
  }
  transport.bind(start, close);

  function bufferedAmount() {
    return wire.writableLength + (socket?.writableLength ?? 0) + transport.bufferedAmount();
  }
  function send(type: number, data: string | Buffer) {
    if (!ready || closed || !socket) return false;
    const size = Buffer.byteLength(data);
    if (size > MAX_FRAME || bufferedAmount() + size + 5 > MAX_BUFFER) {
      close('Peer TLS send buffer exceeded'); return false;
    }
    const frame = Buffer.allocUnsafe(5 + size);
    frame[0] = type; frame.writeUInt32BE(size, 1);
    if (typeof data === 'string') frame.write(data, 5); else data.copy(frame, 5);
    return socket.write(frame);
  }
  return {
    sendMessage: message => send(TEXT, message), sendMessageBinary: message => send(BINARY, message),
    isOpen: () => ready && !closed, bufferedAmount, close: () => close(),
    onOpen: cb => { onOpen = cb; }, onClosed: cb => { onClosed = cb; },
    onError: cb => { onError = cb; }, onMessage: cb => { onMessage = cb; },
  };
}
