/** When an agent last did something, on its own computer's clock, and how far that clock is ahead of this browser's (ms). */
export interface LastActivity { at: number; offset?: number }

/** Beyond this, a time ahead of "now" is a changed clock and not network delay. */
const FUTURE_TOLERANCE_MS = 60_000;

/** Age in ms, or null when it is not known. Never negative. */
export function lastActivityAge(at: number | undefined, offset: number | undefined, now: number): number | null {
  if (at === undefined || offset === undefined || !Number.isFinite(at)) return null;
  const age = now + offset - at;
  return age < -FUTURE_TOLERANCE_MS ? null : Math.max(0, age);
}

/** Events can arrive late or be replayed, so the newest time wins. `computerNow` drops a known time that this clock has not reached yet. */
export function mergeActivityTime(known: number | undefined, incoming: number, computerNow?: number): number {
  if (known === undefined || (computerNow !== undefined && known > computerNow + FUTURE_TOLERANCE_MS)) return incoming;
  return Math.max(known, incoming);
}

/**
 * The offset after an event. An event cannot come from the computer's future, so a time ahead of its clock means that clock was
 * set forward. A clock set back looks the same as replayed history and waits for the next summary.
 */
export function offsetAfterEvent(offset: number | undefined, at: number, receivedAt: number): number | undefined {
  return offset !== undefined && at - receivedAt > offset + FUTURE_TOLERANCE_MS ? at - receivedAt : offset;
}

function parseTime(value: unknown): number | null {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : null;
}

/** The time a hook event carries. Older bridges send none, and the event's arrival time is no substitute: history is replayed on connect. */
export function eventTime(event: unknown): number | null {
  return parseTime((event as { at?: unknown } | null)?.at);
}

export interface ActivityReport { now: number; offset: number; times: Map<string, number> }

/** The activity half of a get_attention_summary reply; null from a bridge that does not send it. */
export function readActivityReport(data: unknown, requested: ReadonlySet<string>, receivedAt: number): ActivityReport | null {
  const { now: rawNow, lastActivity } = (data ?? {}) as { now?: unknown; lastActivity?: unknown };
  const now = parseTime(rawNow);
  if (now === null || !lastActivity || typeof lastActivity !== "object" || Array.isArray(lastActivity)) return null;
  const times = new Map<string, number>();
  for (const [id, value] of Object.entries(lastActivity)) {
    const time = parseTime(value);
    if (time !== null && requested.has(id)) times.set(id, time);
  }
  return { now, offset: now - receivedAt, times };
}

export function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
