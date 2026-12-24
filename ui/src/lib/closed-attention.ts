/** Enough for replays of recent events. An older one is still refused by its sequence number. */
export const CLOSED_IDS_PER_SESSION = 50;

type Item = { id: string; sequence: number };

/** The attention items this dashboard dismissed or answered, per session. */
export class ClosedAttention {
  private readonly sessions = new Map<string, { ids: Set<string>; through: number }>();

  close(sessionId: string, item: Item): void {
    const closed = this.sessions.get(sessionId) ?? { ids: new Set<string>(), through: 0 };
    closed.ids.delete(item.id);
    closed.ids.add(item.id);
    // A set keeps the order of insertion, so the first id is the oldest.
    for (const id of closed.ids) {
      if (closed.ids.size <= CLOSED_IDS_PER_SESSION) break;
      closed.ids.delete(id);
    }
    closed.through = Math.max(closed.through, item.sequence);
    this.sessions.set(sessionId, closed);
  }

  /** A snapshot names an item that is open now, so only a closed item itself is refused: an older question can still be open. */
  refusesSnapshot(sessionId: string, id: string): boolean {
    return this.sessions.get(sessionId)?.ids.has(id) === true;
  }

  /** A live event can be a replay: everything up to the last closed item is refused, except the item the bridge reports as open. */
  refusesEvent(sessionId: string, item: Item, openId: string | null | undefined): boolean {
    const closed = this.sessions.get(sessionId);
    return !!closed && (closed.ids.has(item.id) || (item.sequence <= closed.through && item.id !== openId));
  }

  clear(): void { this.sessions.clear(); }
  /** For tests. */
  size(sessionId: string): number { return this.sessions.get(sessionId)?.ids.size ?? 0; }
}
