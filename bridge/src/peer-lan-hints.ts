import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lanAddress, type PeerLanAddress } from './peer-lan-address.js';

export const LAN_HINT_TTL = 30 * 86_400_000;
export type PeerLanHint = PeerLanAddress & { endpoint: string; fingerprint: string; at: number; statePort?: number };

export function peerLanCachePath(dir: string, scope: string, local: string): string {
  const key = createHash('sha256').update(JSON.stringify([scope, local])).digest('hex');
  return join(dir, 'security', 'peer-lan', key + '.json');
}
export function readPeerLanHints(file: string): PeerLanHint[] {
  try {
    const rows: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(rows) ? rows.slice(0, 256).filter((row: PeerLanHint) => lanAddress(row) && typeof row.endpoint === 'string'
      && typeof row.fingerprint === 'string' && row.at > Date.now() - LAN_HINT_TTL && row.at <= Date.now()) : [];
  } catch { return []; }
}
