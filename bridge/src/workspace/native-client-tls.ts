import { constants, type X509Certificate } from 'node:crypto';
import { connect, createSecureContext, type SecureContextOptions, type TLSSocket } from 'node:tls';
import { lanAddress, type PeerLanAddress } from '../peer-lan-address.js';
import { isPeerPqCertificate, type PeerPqIdentity } from '../peer-pq-identity.js';

/** Native control is a distinct TLS protocol from bridge links and browser authentication. */
export const nativeClientAlpn = 'ftown-native-client/1';
export const nativeTlsProfile: SecureContextOptions = {
  minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
  ecdhCurve: 'SecP384r1MLKEM1024', sigalgs: 'mldsa87', ciphers: 'TLS_AES_256_GCM_SHA384',
  secureOptions: constants.SSL_OP_NO_TICKET,
};

export function nativePeerCertificate(socket: TLSSocket, protocol = nativeClientAlpn): X509Certificate {
  const cert = socket.getPeerX509Certificate();
  if (socket.getProtocol() !== 'TLSv1.3' || socket.alpnProtocol !== protocol || socket.isSessionReused()
    || !cert || !isPeerPqCertificate(cert)) throw new Error('Native connection failed strict TLS verification');
  return cert;
}

export async function connectNativeTls(address: PeerLanAddress, identity: PeerPqIdentity, pin: string): Promise<{
  socket: TLSSocket; peerCertificate: X509Certificate;
}> {
  if (!lanAddress(address) || !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(pin)) throw new Error('Expected a private bridge address and enrolled certificate pin');
  const secureContext = createSecureContext({ ...nativeTlsProfile, cert: identity.cert, key: identity.key });
  const socket = connect({ ...address, secureContext, ALPNProtocols: [nativeClientAlpn], rejectUnauthorized: false });
  // Prevent idle TLS or a partial frame from keeping a short-lived control connection open.
  const deadline = setTimeout(() => socket.destroy(new Error('Native connection timed out')), 15_000);
  socket.on('error', () => socket.destroy());
  socket.once('close', () => clearTimeout(deadline));
  try {
    const peerCertificate = await new Promise<X509Certificate>((resolve, reject) => {
      socket.once('secureConnect', () => {
        try {
          // Node 22 may return the peer certificate only on the first lookup.
          const cert = nativePeerCertificate(socket);
          if (cert.fingerprint256 !== pin) throw new Error('Certificate does not match the enrolled bridge');
          resolve(cert);
        } catch (error) { reject(error); }
      });
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('Native connection closed')));
    });
    return { socket, peerCertificate };
  } catch (error) { socket.destroy(); throw error; }
}

export const nativeMaxRosterBytes = 64 * 1024 * 1024;
export const nativeMaxResultBytes = 384 * 1024;
export const nativeMaxRequestBytes = 16 * 1024;

/** A connection carries a bounded number of length-prefixed JSON messages in each direction. */
export class NativeWire {
  private readonly chunks: AsyncIterator<Buffer>;
  private chunk: Buffer = Buffer.alloc(0);

  constructor(private readonly socket: TLSSocket) {
    this.chunks = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  private async fill(buffer: Buffer): Promise<void> {
    let offset = 0;
    while (offset < buffer.length) {
      if (!this.chunk.length) {
        const next = await this.chunks.next();
        if (next.done) throw new Error('Native connection closed');
        this.chunk = next.value;
      }
      const copied = this.chunk.copy(buffer, offset);
      this.chunk = this.chunk.subarray(copied);
      offset += copied;
    }
  }

  async receive(maxBytes: number): Promise<unknown> {
    const header = Buffer.allocUnsafe(4);
    await this.fill(header);
    const length = header.readUInt32BE(0);
    if (length < 1 || length > maxBytes) throw new Error('Invalid native message size');
    const body = Buffer.allocUnsafe(length);
    await this.fill(body);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  }

  async send(value: unknown, maxBytes: number): Promise<void> {
    const body = Buffer.from(JSON.stringify(value));
    if (!body.length || body.length > maxBytes) throw new Error('Native message exceeds size limit');
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(body.length);
    const write = (bytes: Buffer) => new Promise<void>((resolve, reject) => {
      this.socket.write(bytes, error => error ? reject(error) : resolve());
    });
    await write(header);
    await write(body);
  }
}
