import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The name a workspace page gives a computer when it connects to the computer's fixed port with no signaling.
 *
 * Over a proven, unlocked session the computer hands each device a ticket. The page signs the ICE credentials of one connection
 * with it and puts the result into the name it chooses for the computer, so the very first packet tells the computer whether a
 * current device of its workspace knocks. Everything else is dropped before anything is built.
 *
 * A ticket opens the door and proves nothing more: the TLS session with the pinned key and the proof of the device follow on
 * the connection, as on every other way.
 */
export const LOCAL_NAME_PREFIX = 'ftown+workspace+v1/';
/** How long the name of an answered connection stays used up. */
export const USED_NAME_MS = 10 * 60_000;
const MAX_USED_NAMES = 4_096;

export interface LocalTicket { keyId: string; key: string }

const ICE_CHARS = /^[A-Za-z0-9+/]+$/;
const MAX_NAME = 256, SECRET_BYTES = 32;
/** Base64 without padding is made of ICE characters only. */
const KEY_ID_CHARS = 16, MAC_CHARS = 43;
const HEAD = LOCAL_NAME_PREFIX.length + KEY_ID_CHARS + MAC_CHARS;

function mac(key: Uint8Array, ...parts: string[]): Buffer {
  const hmac = createHmac('sha256', key);
  // Each part with its length: no two lists of parts are the same bytes.
  for (const part of parts) hmac.update(`${Buffer.byteLength(part)}:`).update(part);
  return hmac.digest();
}
const text = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');
const signature = (ticket: LocalTicket, ufrag: string, password: string) => text(mac(Buffer.from(ticket.key, 'base64'), 'connection', ticket.keyId, ufrag, password));

/** What the page does with its ticket. */
export function localName(ticket: LocalTicket, ufrag: string, password: string): string {
  const name = `${LOCAL_NAME_PREFIX}${ticket.keyId}${signature(ticket, ufrag, password)}${password}`;
  if (name.length > MAX_NAME || !ICE_CHARS.test(name)) throw new Error('unusable ICE credentials');
  return name;
}

export interface LocalKnocksOptions {
  /** Known to this computer only. */
  secret: Uint8Array;
  /** The browser devices of the current workspace list, without removed ones. */
  members: () => Iterable<string>;
  now?: () => number;
}

export class LocalKnocks {
  readonly #secret: Uint8Array;
  readonly #members: () => Iterable<string>;
  readonly #now: () => number;
  readonly #used = new Map<string, number>();

  constructor(options: LocalKnocksOptions) {
    if (options.secret.byteLength !== SECRET_BYTES) throw new Error('Invalid secret for local connections');
    this.#secret = new Uint8Array(options.secret);
    this.#members = options.members;
    this.#now = options.now ?? Date.now;
  }

  /** Only for the device of a proven, unlocked session. */
  ticket(memberId: string): LocalTicket {
    for (const id of this.#members()) if (id === memberId) return this.#ticket(id);
    throw new Error('Not a device of this workspace');
  }

  /** Who knocks, or null for everything that is not the name of a current device for this very connection. */
  read(name: string, ufrag: string): { memberId: string; password: string } | null {
    if (name.length <= HEAD || name.length > MAX_NAME || !name.startsWith(LOCAL_NAME_PREFIX) || !ICE_CHARS.test(name)) return null;
    const usedAt = this.#used.get(name);
    if (usedAt !== undefined && this.#now() - usedAt < USED_NAME_MS) return null;
    const keyId = name.slice(LOCAL_NAME_PREFIX.length, LOCAL_NAME_PREFIX.length + KEY_ID_CHARS);
    const given = Buffer.from(name.slice(LOCAL_NAME_PREFIX.length + KEY_ID_CHARS, HEAD));
    const password = name.slice(HEAD);
    for (const memberId of this.#members()) {
      const ticket = this.#ticket(memberId);
      if (ticket.keyId === keyId) return timingSafeEqual(given, Buffer.from(signature(ticket, ufrag, password))) ? { memberId, password } : null;
    }
    return null;
  }

  /** The browser answered: from now on somebody who overheard the name cannot use it. */
  answered(name: string): void {
    const now = this.#now();
    for (const [old, at] of this.#used) if (now - at >= USED_NAME_MS || this.#used.size >= MAX_USED_NAMES) this.#used.delete(old); else break;
    this.#used.set(name, now);
  }

  #ticket(memberId: string): LocalTicket {
    return { keyId: text(mac(this.#secret, 'id', memberId)).slice(0, KEY_ID_CHARS), key: text(mac(this.#secret, 'key', memberId)) };
  }
}
