import { PING_INTERVAL_MS } from './contract';

const WAKE_PROBE_TIMEOUT_MS = 5_000;

/** Keepalive and on-demand liveness checks on an ordered, authenticated direct channel. */
export class PeerHeartbeat {
  private interval: ReturnType<typeof setInterval> | null = null;
  private missedPongs = 0;
  /** One entry per ping on its way. The wire protocol has no ping ID, but the channel keeps order: each pong answers the oldest. */
  private replies: Array<(() => void) | undefined> = [];
  private pending: { result: Promise<boolean>; finish: (alive: boolean) => void } | null = null;

  constructor(private readonly sendPing: () => void, private readonly onUnresponsive: () => void) {}

  start(): void {
    this.interval = setInterval(() => {
      // A wake check already has a shorter deadline. Give it the full window even
      // if the previous two periodic pings are still queued after suspension.
      if (this.pending) return;
      if (this.missedPongs >= 2) {
        this.onUnresponsive();
        return;
      }
      this.missedPongs++;
      this.ping();
    }, PING_INTERVAL_MS);
  }

  /** `onReply` runs once the computer has answered this very ping, and so has received everything sent before it. */
  ping(onReply?: () => void): void {
    this.replies.push(onReply);
    this.sendPing();
  }

  probe(): Promise<boolean> {
    if (!this.interval) return Promise.resolve(false);
    if (this.pending) return this.pending.result;

    let finish!: (alive: boolean) => void;
    const result = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => finish(false), WAKE_PROBE_TIMEOUT_MS);
      finish = alive => {
        clearTimeout(timer);
        this.pending = null;
        resolve(alive);
      };
    });
    this.pending = { result, finish };
    // Replies to pings from before the wake-up come first, so replaying buffered traffic cannot certify the current path.
    this.ping(() => finish(true));
    return result;
  }

  /** Something else than a pong has proved that the computer answers. */
  alive(): void { this.missedPongs = 0; }

  onPong(): void {
    this.alive();
    this.replies.shift()?.();
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    this.replies = [];
    this.pending?.finish(false);
  }
}
