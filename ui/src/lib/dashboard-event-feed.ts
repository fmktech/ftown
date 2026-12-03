import type { ApplicationJson } from "@security/protocol";
import { isDashboardEventChannel } from "@security/ledger/channels";

interface Cursor { after: number; epoch: string | null; active: boolean; retryAt: number; failures: number }
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One bounded, authenticated long poll per reachable owner, independent of the account relay connection. */
export function startDashboardEvents(
  userId: string, reachable: () => Set<string>,
  request: (bridgeId: string, after: number, epoch: string | null) => Promise<unknown>,
  deliver: (bridgeId: string, channel: string, data: ApplicationJson) => void,
  reconcile: (bridgeId: string) => void,
): () => void {
  const cursors = new Map<string, Cursor>();
  let stopped = false;
  let inFlight = 0;
  let lastStarted = "";
  // A browser channel handles 32 concurrent commands; reserve capacity for foreground operations.
  const maxConcurrent = 8;
  const poll = async (id: string, cursor: Cursor) => {
    cursor.active = true;
    inFlight++;
    lastStarted = id;
    try {
      const response = await request(id, cursor.after, cursor.epoch);
      if (stopped) return;
      const page = record(response) && response.success === true ? response.data : null;
      if (!record(page) || typeof page.epoch !== "string" || !page.epoch
        || !Number.isSafeInteger(page.cursor) || (page.cursor as number) < 0
        || typeof page.reset !== "boolean" || !Array.isArray(page.events)) throw new Error("Invalid event page");
      if (page.epoch === cursor.epoch && !page.reset && (page.cursor as number) < cursor.after) throw new Error("Event cursor regressed");
      for (const event of page.events) {
        if (record(event) && typeof event.channel === "string" && isDashboardEventChannel(event.channel, userId)) {
          deliver(id, event.channel, event.data as ApplicationJson);
        }
      }
      cursor.after = page.cursor as number;
      cursor.epoch = page.epoch;
      cursor.failures = 0;
      if (page.reset) reconcile(id);
    } catch {
      cursor.failures++;
      cursor.retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(cursor.failures - 1, 5));
    } finally {
      cursor.active = false;
      inFlight--;
      refresh();
    }
  };
  const refresh = () => {
    if (stopped || document.hidden) return;
    const ids = [...reachable()];
    const start = ids.indexOf(lastStarted) + 1;
    for (let n = 0; n < ids.length && inFlight < maxConcurrent; n++) {
      const id = ids[(start + n) % ids.length];
      let cursor = cursors.get(id);
      if (!cursor) { cursor = { after: 0, epoch: null, active: false, retryAt: 0, failures: 0 }; cursors.set(id, cursor); }
      if (!cursor.active && Date.now() >= cursor.retryAt) void poll(id, cursor);
    }
  };
  // Discover newly opened links and gateways; an existing worker stays in its long poll.
  const timer = setInterval(refresh, 1500);
  document.addEventListener("visibilitychange", refresh);
  refresh();
  return () => { stopped = true; clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
}
