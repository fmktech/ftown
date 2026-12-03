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

interface PeerTrust {
  pins: Pin[];
  retiredEndpoints: Set<string>;
  retiredFingerprints: Set<string>;
}

function withPins<T>(dataDir: string, local: string, action: (db: DatabaseSync) => T): T {
  peerEndpointId(local);
  const dir = join(dataDir, 'security');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'peer-pq-pins.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS pins (
        local TEXT NOT NULL, bridge TEXT NOT NULL, endpoint TEXT NOT NULL, fingerprint TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(local, endpoint), UNIQUE(local, fingerprint), UNIQUE(local, bridge)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS retired_pins (
        local TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('endpoint','fingerprint')), value TEXT NOT NULL,
        PRIMARY KEY(local,kind,value)
      ) STRICT`);
    const other = db.prepare('SELECT local FROM pins WHERE local<>? UNION ALL SELECT local FROM retired_pins WHERE local<>? LIMIT 1').get(local, local);
    if (other) throw new Error(`Peer trust belongs to another local endpoint (${other.local}). Verify the original local PQ fingerprint and run ftown security pq rebind-local.`);
    const result = action(db);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); } // Closing rolls back any unfinished transaction, including retirement records.
}

export function readPeerTrust(dataDir: string, local: string): PeerTrust {
  return withPins(dataDir, local, db => {
    const pins = db.prepare('SELECT bridge, endpoint, fingerprint, revoked FROM pins WHERE local=? ORDER BY endpoint')
      .all(local).map(row => {
        if (row.revoked !== 0 && row.revoked !== 1) throw new Error('Invalid peer trust record');
        return { bridge: peerBridgeId(String(row.bridge)), endpoint: peerEndpointId(String(row.endpoint)), fingerprint: certFingerprint(String(row.fingerprint)), revoked: Number(row.revoked) };
      });
    const retiredEndpoints = new Set<string>(), retiredFingerprints = new Set<string>();
    for (const row of db.prepare('SELECT kind,value FROM retired_pins WHERE local=?').all(local)) {
      if (row.kind === 'endpoint') retiredEndpoints.add(peerEndpointId(String(row.value)));
      else if (row.kind === 'fingerprint') retiredFingerprints.add(certFingerprint(String(row.value)));
      else throw new Error('Invalid retired peer binding');
    }
    return { pins, retiredEndpoints, retiredFingerprints };
  });
}

export function readPeerPins(dataDir: string, local: string): Pin[] {
  return readPeerTrust(dataDir, local).pins;
}

function assertUnretired(db: DatabaseSync, local: string, endpoint: string, fingerprint: string): void {
  if (db.prepare("SELECT 1 FROM retired_pins WHERE local=? AND ((kind='endpoint' AND value=?) OR (kind='fingerprint' AND value=?))").get(local, endpoint, fingerprint)) {
    throw new Error('Cannot reuse a retired peer identity');
  }
}

/** Trust is provisioned from the OS-local CLI; relay announcements never call this. Existing bindings cannot be overwritten. */
export function trustPeer(dataDir: string, local: string, bridge: string, remote: string, fingerprint: string): void {
  peerBridgeId(bridge); peerEndpointId(remote);
  const fp = certFingerprint(fingerprint);
  if (local === remote) throw new Error('Cannot pin this bridge as its own peer');
  withPins(dataDir, local, db => {
    assertUnretired(db, local, remote, fp);
    db.prepare('INSERT OR IGNORE INTO pins(local, bridge, endpoint, fingerprint) VALUES(?, ?, ?, ?)').run(local, bridge, remote, fp);
    const row = db.prepare('SELECT bridge, fingerprint, revoked FROM pins WHERE local=? AND endpoint=?').get(local, remote);
    if (!row || row.bridge !== bridge || row.fingerprint !== fp || row.revoked) throw new Error('Peer identity conflicts with an existing or revoked binding');
  });
}

export function rotatePeerPin(dataDir: string, local: string, bridge: string, oldEndpoint: string, oldFingerprint: string,
  newEndpoint: string, newFingerprint: string): void {
  peerBridgeId(bridge); peerEndpointId(oldEndpoint); peerEndpointId(newEndpoint);
  const previous = certFingerprint(oldFingerprint), replacement = certFingerprint(newFingerprint);
  if (local === newEndpoint) throw new Error('Cannot pin this bridge as its own peer');
  if (oldEndpoint === newEndpoint && previous === replacement) throw new Error('The replacement peer binding must change');
  withPins(dataDir, local, db => {
    const row = db.prepare('SELECT revoked FROM pins WHERE local=? AND bridge=? AND endpoint=? AND fingerprint=?')
      .get(local, bridge, oldEndpoint, previous);
    if (!row) throw new Error('Previous peer binding does not match the current pin');
    if (row.revoked && (oldEndpoint === newEndpoint || previous === replacement)) throw new Error('Replace both keys for a revoked endpoint');
    assertUnretired(db, local, newEndpoint, replacement);
    const swapped = db.prepare('UPDATE OR IGNORE pins SET endpoint=?,fingerprint=?,revoked=0 WHERE local=? AND bridge=? AND endpoint=? AND fingerprint=?')
      .run(newEndpoint, replacement, local, bridge, oldEndpoint, previous);
    if (!swapped.changes) throw new Error('Replacement peer identity conflicts with another bridge');
    const retire = db.prepare('INSERT INTO retired_pins(local,kind,value) VALUES(?,?,?)');
    if (oldEndpoint !== newEndpoint) retire.run(local, 'endpoint', oldEndpoint);
    if (previous !== replacement) retire.run(local, 'fingerprint', previous);
  });
}

export function revokePeerPin(dataDir: string, local: string, remote: string): void {
  withPins(dataDir, local, db => {
    const result = db.prepare('UPDATE pins SET revoked=1 WHERE local=? AND endpoint=?').run(local, peerEndpointId(remote));
    if (!result.changes) throw new Error('No local post-quantum pin for that endpoint');
  });
}

/** Keep all trust records and retirement history when the local classical endpoint is re-paired. */
export function rebindLocalPins(dataDir: string, previous: string, replacement: string): void {
  peerEndpointId(replacement);
  if (previous === replacement) throw new Error('Local endpoint has not changed');
  withPins(dataDir, previous, db => {
    if (db.prepare("SELECT 1 FROM pins WHERE endpoint=? UNION ALL SELECT 1 FROM retired_pins WHERE kind='endpoint' AND value=? LIMIT 1").get(replacement, replacement)) {
      throw new Error('New local endpoint conflicts with a peer binding');
    }
    const updated = db.prepare('UPDATE pins SET local=? WHERE local=?').run(replacement, previous);
    if (!updated.changes) throw new Error('No local pins for the previous endpoint');
    db.prepare('UPDATE retired_pins SET local=? WHERE local=?').run(replacement, previous);
  });
}
