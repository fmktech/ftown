/**
 * One cool-down per hosted broker origin, shared by everything in this process or page that calls it. Relay connections,
 * channel renewals, grants and mailbox polls each retry on their own timers; without a shared limit an outage multiplies
 * them into a request storm. A failing broker is retried by one request at a time, with growing delays.
 */
const FIRST_COOLDOWN_MS = 5_000;
export const MAX_BROKER_COOLDOWN_MS = 5 * 60_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
/** While one request tests a failing broker, the others wait at least this long for its result. */
const PROBE_MS = 15_000;

/** Refused locally: the broker failed recently and no request was sent. */
export class BrokerCooldownError extends Error {
  constructor(readonly retryAt: number) { super('The relay broker is unavailable; waiting before the next request'); this.name = 'BrokerCooldownError'; }
}

const RATE_WINDOW_MS = 60_000;

interface Gate { failures: number; until: number; round: number; sent: number[] }
const gates = new Map<string, Gate>();

/** Tests share one process and often one broker origin. */
export function resetBrokerGates(): void { gates.clear(); }

/** How many requests this process or page sent to the broker within the last minute, of any kind. */
export function recentBrokerRequests(endpoint: string | URL): number {
  const since = performance.now() - RATE_WINDOW_MS;
  return gates.get(new URL(String(endpoint)).origin)?.sent.filter(at => at > since).length ?? 0;
}

export async function brokerFetch(
  endpoint: string | URL, init: RequestInit, fetcher: (input: string, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  const url = String(endpoint);
  const { origin } = new URL(url);
  let gate = gates.get(origin);
  if (!gate) { gate = { failures: 0, until: 0, round: 0, sent: [] }; gates.set(origin, gate); }
  const current = gate;
  const now = Date.now();
  // A cool-down longer than the maximum means the clock moved back.
  if (current.failures && now < current.until && current.until - now <= 2 * MAX_BROKER_COOLDOWN_MS) throw new BrokerCooldownError(current.until);
  if (current.failures) current.until = now + PROBE_MS;
  const round = current.round;
  const failed = (minimum: number) => {
    // Requests already in flight when the broker failed count as one failure.
    if (current.round !== round) return;
    current.round++;
    const wait = Math.max(minimum, Math.min(MAX_BROKER_COOLDOWN_MS, FIRST_COOLDOWN_MS * 2 ** Math.min(current.failures++, 10)));
    current.until = Date.now() + Math.round(wait * (0.8 + Math.random() * 0.4));
  };
  const sentAt = performance.now();
  current.sent = [...current.sent.filter(at => at > sentAt - RATE_WINDOW_MS), sentAt];
  let response: Response;
  try { response = await fetcher(url, init); }
  catch (error) {
    // Being offline costs the broker nothing, and must not delay the return of connectivity. A timed-out request does.
    if (error instanceof Error && error.name === 'TimeoutError') failed(0);
    else if (current.failures && current.round === round) current.until = Math.min(current.until, Date.now() + FIRST_COOLDOWN_MS);
    throw error;
  }
  if (response.status >= 500) failed(0);
  else if (response.status === 429) failed(RATE_LIMIT_COOLDOWN_MS);
  else if (current.round === round) { current.failures = 0; current.until = 0; }
  return response;
}
