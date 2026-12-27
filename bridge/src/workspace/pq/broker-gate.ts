/**
 * One cool-down per hosted broker origin, shared by everything in this process or page that calls it. Relay connections,
 * channel renewals, grants and mailbox polls each retry on their own timers; without a shared limit an outage multiplies
 * them into a request storm. A failing broker is retried by one request at a time, with growing delays.
 */
const FIRST_COOLDOWN_MS = 5_000;
export const MAX_BROKER_COOLDOWN_MS = 5 * 60_000;
/** The broker's window. It never asks for a longer wait, and a reply cannot either. */
const RATE_LIMIT_COOLDOWN_MS = 60_000;
/** How long a refused caller waits: until the broker's window ends if it says so, else a whole window. */
function rateLimitWait(response: Response): number {
  const seconds = Number(response.headers.get('retry-after') || NaN);
  return seconds > 0 ? Math.min(seconds * 1000, RATE_LIMIT_COOLDOWN_MS) : RATE_LIMIT_COOLDOWN_MS;
}
/** While one request tests a failing broker, the others wait at least this long for its result. */
const PROBE_MS = 15_000;

/** Refused locally: the broker failed recently and no request was sent. */
export class BrokerCooldownError extends Error {
  constructor(readonly retryAt: number) { super('The relay broker is unavailable; waiting before the next request'); this.name = 'BrokerCooldownError'; }
}

const RATE_WINDOW_MS = 60_000;

/** A pause that is ended early leaves no chance for a second one within this time. */
const END_AGAIN_MS = 60_000;

interface Gate {
  failures: number; until: number; round: number; sent: number[];
  /** Since the last success nothing was heard at all: no error and no limit. */
  unanswered: boolean;
  endedAt: number;
  /** Counts the signals of `endBrokerPause`. What was sent before one and gets no answer says nothing about the time after it. */
  signals: number;
  /** After an early end one request goes first. The others wait here for its result. */
  first?: 'free' | Promise<void>;
}
const gates = new Map<string, Gate>();

/** Tests share one process and often one broker origin. */
export function resetBrokerGates(): void { gates.clear(); }

/** How many requests this process or page sent to the broker within the last minute, of any kind. */
export function recentBrokerRequests(endpoint: string | URL): number {
  const since = performance.now() - RATE_WINDOW_MS;
  return gates.get(new URL(String(endpoint)).origin)?.sent.filter(at => at > since).length ?? 0;
}

/**
 * The way to the server is open again, as another request has shown. Ends a pause that came only from requests without any answer; the
 * length of the next one is not forgotten. A server that answered with an error or a limit keeps its pause.
 * Returns 0, or how many milliseconds to wait before asking for this again.
 */
export function endBrokerPause(endpoint: string | URL): number {
  const gate = gates.get(new URL(String(endpoint)).origin), now = Date.now();
  if (!gate?.failures || !gate.unanswered || gate.first) return 0;
  if (now < gate.until) {
    const wait = gate.endedAt + END_AGAIN_MS - now;
    if (wait > 0 && wait <= END_AGAIN_MS) return Math.min(wait, gate.until - now);
    gate.endedAt = gate.until = now;
  }
  gate.signals++;
  gate.first = 'free';
  return 0;
}

export async function brokerFetch(
  endpoint: string | URL, init: RequestInit, fetcher: (input: string, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  const url = String(endpoint);
  const { origin } = new URL(url);
  let gate = gates.get(origin);
  if (!gate) { gate = { failures: 0, until: 0, round: 0, sent: [], unanswered: true, endedAt: -Infinity, signals: 0 }; gates.set(origin, gate); }
  const current = gate;
  if (current.first instanceof Promise) {
    // Its own time is no failure of the server, nor is it a try.
    const ended = new Promise<void>(resolve => { if (init.signal?.aborted) resolve(); else init.signal?.addEventListener('abort', () => resolve(), { once: true }); });
    await Promise.race([current.first, ended]);
    if (init.signal?.aborted) {
      const { reason } = init.signal;
      throw reason instanceof Error && reason.name === 'TimeoutError' ? new BrokerCooldownError(Math.max(current.until, Date.now())) : reason;
    }
  }
  const now = Date.now();
  // A cool-down longer than the maximum means the clock moved back.
  if (current.failures && now < current.until && current.until - now <= 2 * MAX_BROKER_COOLDOWN_MS) throw new BrokerCooldownError(current.until);
  if (current.failures) current.until = now + PROBE_MS;
  let settled = () => {};
  if (current.first === 'free') {
    const mine = current.first = new Promise<void>(resolve => { settled = resolve; });
    void mine.then(() => { if (current.first === mine) current.first = undefined; });
  }
  try { return await ask(current, url, init, fetcher); } finally { settled(); }
}

async function ask(current: Gate, url: string, init: RequestInit, fetcher: (input: string, init: RequestInit) => Promise<Response>): Promise<Response> {
  const { round, signals } = current;
  const failed = (answered?: 'error' | number) => {
    // Requests already in flight when the broker failed count as one failure.
    if (current.round !== round || (answered === undefined && current.signals !== signals)) return;
    current.round++;
    current.unanswered = answered === undefined && (current.unanswered || !current.failures);
    const grown = Math.min(MAX_BROKER_COOLDOWN_MS, FIRST_COOLDOWN_MS * 2 ** Math.min(current.failures++, 10));
    // A limit ends at a known time: a little later is right, earlier is refused again.
    current.until = Date.now() + Math.round(typeof answered === 'number' ? answered * (1 + Math.random() * 0.1) : grown * (0.8 + Math.random() * 0.4));
  };
  const sentAt = performance.now();
  current.sent = [...current.sent.filter(at => at > sentAt - RATE_WINDOW_MS), sentAt];
  let response: Response;
  try { response = await fetcher(url, init); }
  catch (error) {
    // Being offline costs the broker nothing, and must not delay the return of connectivity. A timed-out request does.
    if (error instanceof Error && error.name === 'TimeoutError') failed();
    else if (current.failures && current.round === round) current.until = Math.min(current.until, Date.now() + FIRST_COOLDOWN_MS);
    throw error;
  }
  if (response.status >= 500) failed('error');
  else if (response.status === 429) failed(rateLimitWait(response));
  else if (current.round === round) { current.failures = 0; current.until = 0; }
  return response;
}
