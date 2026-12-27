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

const ICE_CHARS = /^[A-Za-z0-9+/]+$/;
const MAX_NAME = 256, SECRET_BYTES = 32, MIN_PASSWORD = 22;
/** Base64 without padding is made of ICE characters only. */
const MAC_CHARS = 43;
const HEAD = LOCAL_NAME_PREFIX.length + MAC_CHARS;

function mac(key: Uint8Array, ...parts: string[]): Buffer {
  const hmac = createHmac('sha256', key);
  // Each part with its length: no two lists of parts are the same bytes.
  for (const part of parts) hmac.update(`${Buffer.byteLength(part)}:`).update(part);
  return hmac.digest();
}
const text = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');
const signature = (key: Uint8Array, ufrag: string, password: string) => text(mac(key, 'connection', ufrag, password));

/** What the page does with its ticket. */
export function localName(ticket: string, ufrag: string, password: string): string {
  const name = `${LOCAL_NAME_PREFIX}${signature(Buffer.from(ticket, 'base64'), ufrag, password)}${password}`;
  if (password.length < MIN_PASSWORD || name.length > MAX_NAME || !ICE_CHARS.test(name)) throw new Error('unusable ICE credentials');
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
  /** The keys of the current devices. A key follows from the secret, so this only saves work. */
  #keys = new Map<string, Buffer>();

  constructor(options: LocalKnocksOptions) {
    if (options.secret.byteLength !== SECRET_BYTES) throw new Error('Invalid secret for local connections');
    this.#secret = new Uint8Array(options.secret);
    this.#members = options.members;
    this.#now = options.now ?? Date.now;
  }

  /** Only for the device of a proven, unlocked session. */
  ticket(memberId: string): string {
    const key = this.#current().get(memberId);
    if (!key) throw new Error('Not a device of this workspace');
    return text(key);
  }

  /** Who knocks, or null for everything that is not the name of a current device for this very connection. */
  read(name: string, ufrag: string): { memberId: string; password: string } | null {
    if (name.length < HEAD + MIN_PASSWORD || name.length > MAX_NAME || !name.startsWith(LOCAL_NAME_PREFIX) || !ICE_CHARS.test(name)) return null;
    const usedAt = this.#used.get(name);
    if (usedAt !== undefined && this.#now() - usedAt < USED_NAME_MS) return null;
    const given = Buffer.from(name.slice(LOCAL_NAME_PREFIX.length, HEAD));
    const password = name.slice(HEAD);
    // The name shows nothing that comes back from one connection to the next, so each current device is tried.
    for (const [memberId, key] of this.#current()) if (timingSafeEqual(given, Buffer.from(signature(key, ufrag, password)))) return { memberId, password };
    return null;
  }

  /** The browser answered: from now on somebody who overheard the name cannot use it. */
  answered(name: string): void {
    const now = this.#now();
    for (const [old, at] of this.#used) if (now - at >= USED_NAME_MS || this.#used.size >= MAX_USED_NAMES) this.#used.delete(old); else break;
    this.#used.set(name, now);
  }

  #current(): Map<string, Buffer> {
    const keys = new Map<string, Buffer>();
    for (const id of this.#members()) keys.set(id, this.#keys.get(id) ?? mac(this.#secret, 'key', id));
    return this.#keys = keys;
  }
}
