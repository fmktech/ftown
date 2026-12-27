import { validPeerAddress } from '../direct-transport/webrtc-peer';
import { installedSince } from '../../hooks/useBridgeUpdates';
import { openLocalCarrier, type DirectCarrier } from './direct-carrier';

/**
 * The way to a computer in the same network with no signaling, so also while there is no internet. While connected, the page
 * learns where the computer listens and gets a ticket for its door. Both only open a line: who is at either end is
 * proved by the session on it, as on every other way.
 */
export const LOCAL_WAYS_STORAGE_KEY = 'ftown.workspaceLocalWays.v1';
/** Must match `LOCAL_NAME_PREFIX` in the computer's local-way. */
const NAME_PREFIX = 'ftown+workspace+v1/';
const MAX_COMPUTERS = 32, MAX_TRIED = 4;
const ICE_CHARS = /^[A-Za-z0-9+/]+$/, TICKET = /^[A-Za-z0-9+/]{43}$/, ID = /^[A-Za-z0-9_-]{1,200}$/;

export interface LocalWay { port: number; fingerprint: string; addresses: string[]; ticket: string }

/** Networks at home and at work, and those of a VPN such as Tailscale. A public address is never tried. */
function nearby(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128);
}

export function parseLocalWay(address: unknown, ticket: unknown): LocalWay | null {
  if (!address || typeof address !== 'object' || typeof ticket !== 'string' || !TICKET.test(ticket)) return null;
  const { port, fingerprint, addresses } = address as Record<string, unknown>;
  if (!Array.isArray(addresses)) return null;
  const usable = addresses.filter((ip): ip is string => validPeerAddress({ ip, port, fingerprint }) && nearby(ip as string)).slice(0, MAX_TRIED);
  return usable.length ? { port: port as number, fingerprint: fingerprint as string, addresses: usable, ticket } : null;
}

/** Best effort: storage may be blocked or hold anything. */
function stored(): Map<string, LocalWay> {
  const ways = new Map<string, LocalWay>();
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LOCAL_WAYS_STORAGE_KEY) ?? '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) for (const [id, entry] of Object.entries(value)) {
      const way = parseLocalWay(entry, (entry as { ticket?: unknown } | null)?.ticket);
      if (way && ID.test(id) && ways.size < MAX_COMPUTERS) ways.set(id, way);
    }
  } catch { /* nothing remembered */ }
  return ways;
}

export const localWay = (bridgeId: string): LocalWay | null => stored().get(bridgeId) ?? null;

/** What the computer said last counts: null when it has no local way any more. */
export function rememberLocalWay(bridgeId: string, way: LocalWay | null): void {
  if (!ID.test(bridgeId)) return;
  const ways = stored(), before = ways.get(bridgeId);
  if (JSON.stringify(before ?? null) === JSON.stringify(way)) return;
  ways.delete(bridgeId);
  if (way) ways.set(bridgeId, way);
  while (ways.size > MAX_COMPUTERS) ways.delete(ways.keys().next().value!);
  try { localStorage.setItem(LOCAL_WAYS_STORAGE_KEY, JSON.stringify(Object.fromEntries(ways))); } catch { /* storage is full or blocked */ }
}

/** Unpairing removes them all: another workspace learns its own anew with its next connection. */
export function forgetLocalWays(): void {
  try { localStorage.removeItem(LOCAL_WAYS_STORAGE_KEY); } catch { /* storage is blocked, so nothing is in it */ }
}

/** The name the page chooses for the computer. Must give the same as `localName` in the computer's local-way. */
export async function localName(ticket: string, ufrag: string, password: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(ticket), c => c.charCodeAt(0)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const parts = ['connection', ufrag, password].map(part => `${part.length}:${part}`).join('');
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(parts)));
  return `${NAME_PREFIX}${btoa(String.fromCharCode(...mac)).replace(/=+$/, '')}${password}`;
}

/** The answer the computer would have sent. All its addresses in one, so that one connection finds the one that works. */
export async function localAnswer(way: LocalWay, offer: string): Promise<string> {
  const ufrag = /^a=ice-ufrag:(\S+)\s*$/m.exec(offer)?.[1], password = /^a=ice-pwd:(\S+)\s*$/m.exec(offer)?.[1];
  if (!ufrag || !password || !ICE_CHARS.test(ufrag) || !ICE_CHARS.test(password) || password.length < 22 || password.length > 190) throw new Error('unusable ICE credentials');
  const name = await localName(way.ticket, ufrag, password);
  return ['v=0', `o=- 0 0 IN IP4 ${way.addresses[0]}`, 's=-', 't=0 0', 'a=ice-lite',
    `m=application ${way.port} UDP/DTLS/SCTP webrtc-datachannel`, `c=IN IP4 ${way.addresses[0]}`, 'a=mid:0', 'a=setup:passive',
    `a=ice-ufrag:${name}`, `a=ice-pwd:${name}`, `a=fingerprint:sha-256 ${way.fingerprint}`, 'a=sctp-port:5000', 'a=max-message-size:262144',
    ...way.addresses.map((ip, n) => `a=candidate:${n + 1} 1 UDP ${way.addresses.length - n} ${ip} ${way.port} typ host`), 'a=end-of-candidates', ''].join('\r\n');
}

export const dialLocal = (way: LocalWay, signal: AbortSignal): Promise<DirectCarrier> => openLocalCarrier(signal, offer => localAnswer(way, offer));

/** Beside a relay that is silent. Null: this computer has no known address. */
export function dialRemembered(memberId: string, signal: AbortSignal): Promise<DirectCarrier> | null {
  const way = localWay(memberId);
  if (!way || typeof RTCPeerConnection === 'undefined') { noteLocalTry(memberId, 'no-address'); return null; }
  return dialLocal(way, signal).then(carrier => { noteLocalTry(memberId, 'no-session'); return carrier; }, error => { noteLocalTry(memberId, 'no-answer'); throw error; });
}

/** How far the last try got, for the connection details. */
export type LocalStep = 'no-address' | 'no-answer' | 'no-session' | 'refused' | 'slower' | 'connected';
export interface LocalTry { at: number; step: LocalStep }
const tries = new Map<string, LocalTry>();
const listeners = new Set<() => void>();
export const lastLocalTry = (bridgeId: string): LocalTry | undefined => tries.get(bridgeId);
export function onLocalTry(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function noteLocalTry(bridgeId: string, step: LocalStep): void {
  tries.set(bridgeId, { at: Date.now(), step });
  for (const listener of listeners) listener();
}

/** Since this version a computer tells the page how to reach it without internet. */
export const LOCAL_WAY_SINCE = '0.30.143';
/** Without internet, while no computer is connected. Without an address nobody was asked, so nobody can have failed to answer. */
export const nobodyNearbyText = (tries: readonly (LocalTry | undefined)[]): string => tries.some(last => last && last.step !== 'no-address')
  ? 'No internet, and no computer on this network answers. ftown keeps trying.'
  : 'No internet. ftown does not know yet how to reach your computers over this network. It keeps trying.';

/** For the card of a computer: what the last try over the own network came to, and when. `version`: of ftown there, if known. */
export function localTryText({ at, step }: LocalTry, version?: string): string {
  if (step === 'no-address' && !(version && installedSince(version, LOCAL_WAY_SINCE))) {
    return version ? `Without internet: this computer needs ftown ${LOCAL_WAY_SINCE} for that`
      : `Over this network: no address known yet. The computer needs ftown ${LOCAL_WAY_SINCE} or later for that`;
  }
  const when = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const what: Record<LocalStep, string> = {
    'no-address': 'no address known yet', 'no-answer': 'the computer did not answer at its address',
    'no-session': 'something answered, but no encrypted connection with this computer', refused: 'the computer refused this device',
    slower: 'not needed, the relay was first', connected: 'connected',
  };
  return `Over this network: ${what[step]} (${when})`;
}
