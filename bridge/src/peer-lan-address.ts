import { isIP } from 'node:net';

export interface PeerLanAddress { host: string; port: number }

export function privateHost(host: string): boolean {
  const family = isIP(host);
  if (family === 6) {
    if (/^::ffff:/i.test(host)) {
      const mapped = host.slice(7);
      return isIP(mapped) === 4 && privateHost(mapped);
    }
    return host === '::1' || /^f[cd]/i.test(host);
  }
  if (family !== 4) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
}

export function lanAddress(value: unknown): value is PeerLanAddress {
  if (!value || typeof value !== 'object') return false;
  const { host, port } = value as PeerLanAddress;
  return typeof host === 'string' && privateHost(host) && Number.isInteger(port) && port > 0 && port <= 65535;
}

/** Host-local overrides are dial hints and are validated before reaching the peer listener. */
export function parsePeerLanAddressOverrides(value: string | undefined): ReadonlyMap<string, PeerLanAddress> {
  if (!value) return new Map();
  const error = () => new Error('FTOWN_PEER_LAN_ADDRESSES must map bridge IDs to private {host, port} addresses');
  if (value.length > 131_072) throw error();
  let decoded: unknown;
  try { decoded = JSON.parse(value); } catch { throw error(); }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw error();
  const entries = Object.entries(decoded);
  if (entries.length > 512) throw error();
  const addresses = new Map<string, PeerLanAddress>();
  for (const [id, address] of entries) {
    if (!/^[\w-]{1,200}$/.test(id) || !lanAddress(address)) throw error();
    addresses.set(id, { host: address.host, port: address.port });
  }
  return addresses;
}
