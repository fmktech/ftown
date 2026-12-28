/**
 * A connection that stood this long, the time it needed to open included, was in use. On a slow line opening alone takes that long, and a
 * line that breaks often leaves it only a few seconds. Dials that lie so far apart are no more than those of tries that fail.
 */
export const USED_MS = 10_000;
/** After this long the next end counts as the first one again. */
const STABLE_MS = 60_000;
const USED_PAUSE_MS = 8_000, USED_PAUSE_BUSY_MS = 15_000, PAUSE_MAX_MS = 5 * 60_000;
/** Somebody who types can shorten the pause of a connection that never lasts only this often. */
export const HURRY_AGAIN_MS = 30_000;
/** A longer pause is told in words. */
export const TOLD_FROM_MS = 10_000;

/**
 * How long a computer whose relay connection ended waits before it is dialled again: the first time not at all, then 1 s, 2 s, 4 s ...
 * `busy`: this page has asked for a lot of connections just now.
 */
export class DropPause {
  private drops = 0;
  private used = false;
  private hurriedAt = -Infinity;
  constructor(private readonly busy: () => boolean) {}

  /** `reserve`: a direct connection stands, so nobody waits for this one. `openedInMs`: from the dial until it stood. */
  after(lastedMs: number, reserve: boolean, openedInMs = 0): number {
    this.used = lastedMs + openedInMs >= USED_MS && !reserve;
    const most = !this.used ? PAUSE_MAX_MS : this.busy() ? USED_PAUSE_BUSY_MS : USED_PAUSE_MS;
    this.drops = lastedMs >= STABLE_MS ? 1 : this.drops + 1;
    if (this.drops <= 1) return 0;
    const pause = Math.min(most, 1000 * 2 ** (this.drops - 2));
    // A line that breaks at random also breaks early at times. Those ends must not add up to minutes, so a used connection takes the count
    // back to where its own longest pause begins.
    if (this.used) this.drops = Math.min(this.drops, Math.ceil(Math.log2(most / 1000)) + 1);
    // One break hits all computers and all tabs in the same moment.
    const spread = pause * (0.9 + Math.random() * 0.2);
    // The next one needs as long to open again. That time already keeps the dials apart.
    return this.used ? Math.max(0, spread - openedInMs) : spread;
  }

  /** Somebody waits for this computer: when it may be dialled, if that is before `dueAt`. */
  hurry(dueAt: number): number | null {
    const now = Date.now(), at = this.used ? now : Math.max(now, this.hurriedAt + HURRY_AGAIN_MS);
    if (at >= dueAt) return null;
    this.hurriedAt = at;
    return at;
  }
}
