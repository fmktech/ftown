import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataChannel, PeerConnection } from 'node-datachannel';
import { validSender, type AddressedListener } from '../direct-transport/addressed-listener.js';
import { carryLocal } from './browser-rtc.js';
import type { BrowserSessionServer } from './browser-session.js';
import { LocalKnocks } from './local-way.js';

/** From the first answer of the browser until its channel is open. */
const OPEN_MS = 5_000;

/** Kept, so that a page finds this computer again after a restart without the internet. Without the file every page asks once more. */
function localSecret(dataDir: string): Buffer {
  const path = join(dataDir, 'local-way-secret');
  try {
    const kept = readFileSync(path);
    if (kept.length === 32) return kept;
  } catch { /* The first start. */ }
  const secret = randomBytes(32), next = `${path}.${process.pid}`;
  try {
    writeFileSync(next, secret, { mode: 0o600 });
    renameSync(next, path);
  } catch (error) {
    console.warn(`[Bridge] Local connections: the secret could not be saved, so pages ask for a new ticket after a restart (${error instanceof Error ? error.message : String(error)})`);
  }
  return secret;
}

export interface LocalDoor {
  /** What a page needs to knock. Only for the device of an unlocked session. */
  ticket(memberId: string): string | null;
}

/**
 * Lets the workspace pages in at the fixed port: with no signaling, so also while there is no internet. The connection only
 * carries bytes. The same session server as for the relay runs the same TLS session, proof and unlock on it.
 */
export function openLocalDoor(dataDir: string, listener: Pick<AddressedListener, 'open'>, sessions: () => BrowserSessionServer | undefined): LocalDoor {
  const knocks = new LocalKnocks({ secret: localSecret(dataDir), members: () => sessions()?.devices() ?? [] });
  const held = new Map<string, { end(): void }>();
  listener.open<string>({
    read(request) {
      const { ufrag: clientUfrag, localUfrag: serverUfrag, host, port } = request;
      if (typeof serverUfrag !== 'string' || !validSender(request)) return null;
      const from = knocks.read(serverUfrag, clientUfrag);
      return from && { clientUfrag, clientPwd: from.password, serverUfrag, host, port, who: from.memberId };
    },
    adopt(pc, channel, { pairId, who, host }) {
      if (held.has(pairId)) return false;
      held.set(pairId, carryLocal(pc as unknown as PeerConnection, channel as unknown as DataChannel, { openMs: OPEN_MS, onEnd: () => { held.delete(pairId); },
        onCarrier(carrier) {
          const server = sessions();
          if (server) server.acceptLocal(carrier, { memberId: who, address: host }); else carrier.close();
        } }));
      return true;
    },
    drop: pairId => held.get(pairId)?.end(),
    answered: knock => knocks.answered(knock.serverUfrag),
  });
  return { ticket(memberId) { try { return knocks.ticket(memberId); } catch { return null; } } };
}
