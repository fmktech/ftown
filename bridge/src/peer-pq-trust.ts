import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function peerEndpointId(value: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('Invalid bridge endpoint ID');
  return value;
}

export function certFingerprint(value: string): string {
  const fp = value.toUpperCase();
  if (!/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fp)) throw new Error('Expected the full SHA-256 certificate fingerprint');
  return fp;
}

export function peerBridgeId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new Error('Invalid bridge ID');
  return value;
}

interface Pin { bridge: string; endpoint: string; fingerprint: string; revoked: number }

function withPins<T>(dataDir: string, action: (db: DatabaseSync) => T): T {
  const dir = join(dataDir, 'security');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'peer-pq-pins.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS pins (
        local TEXT NOT NULL, bridge TEXT NOT NULL, endpoint TEXT NOT NULL, fingerprint TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(local, endpoint), UNIQUE(local, fingerprint), UNIQUE(local, bridge)
      ) STRICT`);
    return action(db);
  } finally { db.close(); }
}

export function readPeerPins(dataDir: string, local: string): Pin[] {
  return withPins(dataDir, db => db.prepare('SELECT bridge, endpoint, fingerprint, revoked FROM pins WHERE local=? ORDER BY endpoint')
    .all(peerEndpointId(local)).map(row => {
      if (row.revoked !== 0 && row.revoked !== 1) throw new Error('Invalid peer trust record');
      return { bridge: peerBridgeId(String(row.bridge)), endpoint: peerEndpointId(String(row.endpoint)), fingerprint: certFingerprint(String(row.fingerprint)), revoked: row.revoked };
    }));
}

/** Trust is provisioned from the OS-local CLI; relay announcements never call this. Existing bindings cannot be overwritten. */
export function trustPeer(dataDir: string, local: string, bridge: string, remote: string, fingerprint: string): void {
  peerEndpointId(local); peerBridgeId(bridge); peerEndpointId(remote);
  const fp = certFingerprint(fingerprint);
  if (local === remote) throw new Error('Cannot pin this bridge as its own peer');
  withPins(dataDir, db => {
    db.prepare('INSERT OR IGNORE INTO pins(local, bridge, endpoint, fingerprint) VALUES(?, ?, ?, ?)').run(local, bridge, remote, fp);
    const row = db.prepare('SELECT bridge, fingerprint, revoked FROM pins WHERE local=? AND endpoint=?').get(local, remote);
    if (!row || row.bridge !== bridge || row.fingerprint !== fp || row.revoked) throw new Error('Peer identity conflicts with an existing or revoked binding');
  });
}

export function revokePeerPin(dataDir: string, local: string, remote: string): void {
  withPins(dataDir, db => {
    const result = db.prepare('UPDATE pins SET revoked=1 WHERE local=? AND endpoint=?').run(peerEndpointId(local), peerEndpointId(remote));
    if (!result.changes) throw new Error('No local post-quantum pin for that endpoint');
  });
}
