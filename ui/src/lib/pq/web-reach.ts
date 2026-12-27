import { endBrokerPause } from '../../../../bridge/src/workspace/pq/broker-gate';

/**
 * Whether the web address of ftown answers. Asked only when something points to an outage, and from then on every 15 s while somebody looks
 * at the page, until it answers well again. For "is there internet" any answer counts, also an error.
 */
const FILE = '/workspace/manifest.json';
export const WEB_TIMEOUT_MS = 10_000;
export const WEB_AGAIN_MS = 15_000;
/** After a fault of the server all pages see its return together: each goes on after a random part of this. */
export const WEB_SPREAD_MS = 5_000;

let silent = false, asking = false, askedAt = -Infinity, troubleAt = -Infinity, timer: ReturnType<typeof setTimeout> | undefined;
/** The address was silent and has not answered well since. */
let owed = false, spread: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>(), returns = new Set<() => void>();
const listen = (set: Set<() => void>, listener: () => void) => { set.add(listener); return () => { set.delete(listener); }; };

export const webSilent = (): boolean => silent;
/** Something points to an outage that has just been or still is. */
export const TROUBLE_MS = 10 * 60_000;
export const webTrouble = (): boolean => Math.abs(Date.now() - troubleAt) < TROUBLE_MS;
export const onWebReach = (listener: () => void) => listen(listeners, listener);
/** The internet is back: what waits only because of the outage can go on now. */
export const onWebBack = (listener: () => void) => listen(returns, listener);

function comeBack(good: boolean, delayMs = Math.random() * WEB_SPREAD_MS) {
  clearTimeout(spread);
  spread = setTimeout(() => {
    if (silent) return;
    // An error is a way to the server, but not a reason to ask it for more.
    const wait = good ? endBrokerPause(location.origin) : 0;
    if (wait) { comeBack(good, wait); return; }
    for (const listener of returns) listener();
  }, delayMs);
}

function set(answer: Response | null) {
  const before = silent, good = !!answer && (answer.ok || answer.status === 304);
  silent = !answer;
  if (silent) { owed = true; troubleAt = Date.now(); }
  if (silent !== before) for (const listener of listeners) listener();
  if (answer && (before || (owed && good))) comeBack(good);
  if (good) owed = false;
  later(owed ? WEB_AGAIN_MS : undefined);
}

function later(ms?: number) {
  clearTimeout(timer);
  timer = ms === undefined ? undefined : setTimeout(() => { timer = undefined; void askWeb(); }, ms);
}

export async function askWeb(): Promise<void> {
  if (asking) return;
  if (document.hidden) { if (owed) later(WEB_AGAIN_MS); return; }
  asking = true; askedAt = Date.now();
  // HEAD: the saved page answers only GET.
  const answer = await fetch(FILE, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(WEB_TIMEOUT_MS) }).catch(() => null);
  asking = false;
  set(answer);
}

/** A request got no answer, or was not even sent because of that. Looks at most every 15 s. */
export function suspectOutage(): void {
  troubleAt = Date.now();
  if (asking || timer) return;
  const wait = askedAt + WEB_AGAIN_MS - Date.now();
  // Longer: the clock was set back.
  if (wait > 0 && wait <= WEB_AGAIN_MS) later(wait); else void askWeb();
}
