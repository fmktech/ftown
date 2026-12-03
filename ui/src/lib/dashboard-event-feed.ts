import type { ApplicationJson, DashboardEventPosition } from "@security/protocol";
import { isDashboardEventChannel } from "@security/ledger/channels";

interface Cursor { active: boolean; retryAt: number; failures: number }
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function eventPosition(value: unknown): DashboardEventPosition | null {
  if (!record(value) || typeof value.epoch !== "string" || value.epoch.length < 1 || value.epoch.length > 100
    || typeof value.cursor !== "number" || !Number.isSafeInteger(value.cursor) || value.cursor < 0) return null;
  return { cursor: value.cursor, epoch: value.epoch };
}

/** The last accepted position in this tab. A fresh visit starts from the owner's session snapshot. */
export class DashboardEventPositions {
  private readonly positions = new Map<string, DashboardEventPosition>();
  constructor(private account: string) {}
  private key(owner: string) { return "ftown:dashboard-events:" + JSON.stringify([this.account, owner]); }
  get(owner: string): DashboardEventPosition | null {
    const known = this.positions.get(owner);
    if (known) return known;
    try {
      const saved = JSON.parse(sessionStorage.getItem(this.key(owner)) ?? "null");
      const age = Date.now() - saved?.savedAt;
      const position = age >= 0 && age < 120_000 ? eventPosition(saved) : null;
      if (position) this.positions.set(owner, position);
      return position;
    } catch { return null; }
  }
  snapshot(owner: string, value: unknown): void {
    const position = eventPosition(value);
    if (position && this.get(owner)?.epoch !== position.epoch) this.save(owner, position);
  }
  save(owner: string, position: DashboardEventPosition, resumeCursor = position.cursor): void {
    this.positions.set(owner, position);
    try { sessionStorage.setItem(this.key(owner), JSON.stringify({ epoch: position.epoch, cursor: resumeCursor, savedAt: Date.now() })); }
    catch { /* The in-memory cursor remains authoritative in this tab. */ }
  }
}

/** One bounded, authenticated long poll per reachable owner, independent of the account relay connection. */
export function startDashboardEvents(
  userId: string, positions: DashboardEventPositions, reachable: () => Set<string>,
  request: (bridgeId: string, after: number, epoch: string | null) => Promise<unknown>,
  deliver: (bridgeId: string, channel: string, data: ApplicationJson, epoch: string, sequence: number) => void,
  reconcile: (bridgeId: string) => void,
  resumeCursor: (bridgeId: string, epoch: string, cursor: number) => number,
): () => void {
  const cursors = new Map<string, Cursor>();
  let stopped = false;
  let inFlight = 0;
  let lastStarted = "";
  // A browser channel handles 32 concurrent commands; reserve capacity for foreground operations.
  const maxConcurrent = 8;
  const poll = async (id: string, cursor: Cursor, previous: DashboardEventPosition) => {
    cursor.active = true;
    inFlight++;
    lastStarted = id;
    try {
      const response = await request(id, previous.cursor, previous.epoch);
      if (stopped || positions.get(id)?.epoch !== previous.epoch) return;
      const page = record(response) && response.success === true ? response.data : null;
      if (!record(page) || typeof page.epoch !== "string" || !page.epoch
        || !Number.isSafeInteger(page.cursor) || (page.cursor as number) < 0
        || typeof page.reset !== "boolean" || !Array.isArray(page.events)) throw new Error("Invalid event page");
      if (page.epoch === previous.epoch && !page.reset && (page.cursor as number) < previous.cursor) throw new Error("Event cursor regressed");
      for (const event of page.events) {
        if (record(event) && typeof event.cursor === "number" && Number.isSafeInteger(event.cursor) && event.cursor > 0
          && event.cursor <= (page.cursor as number) && typeof event.channel === "string" && isDashboardEventChannel(event.channel, userId)) {
          deliver(id, event.channel, event.data as ApplicationJson, page.epoch, event.cursor);
        }
      }
      positions.save(id, { cursor: page.cursor as number, epoch: page.epoch }, resumeCursor(id, page.epoch, page.cursor as number));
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
      if (!cursor) { cursor = { active: false, retryAt: 0, failures: 0 }; cursors.set(id, cursor); }
      const position = positions.get(id);
      if (position && !cursor.active && Date.now() >= cursor.retryAt) void poll(id, cursor, position);
    }
  };
  // Discover newly opened links and gateways; an existing worker stays in its long poll.
  const timer = setInterval(refresh, 1500);
  document.addEventListener("visibilitychange", refresh);
  refresh();
  return () => { stopped = true; clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
}
