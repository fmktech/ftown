import { PING_INTERVAL_MS } from './contract';

const WAKE_PROBE_TIMEOUT_MS = 5_000;

/** Keepalive and on-demand liveness checks on an ordered, authenticated direct channel. */
export class PeerHeartbeat {
  private interval: ReturnType<typeof setInterval> | null = null;
  private missedPongs = 0;
  private outstandingPings = 0;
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

  private ping(): void {
    this.outstandingPings++;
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
    this.ping();
    return result;
  }

  onPong(): void {
    this.missedPongs = 0;
    // The wire protocol has no ping ID. Consume replies to pre-wake pings
    // first, so replaying buffered traffic cannot certify the current path.
    if (this.outstandingPings === 0) return;
    this.outstandingPings--;
    if (this.outstandingPings === 0) this.pending?.finish(true);
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    this.pending?.finish(false);
  }
}
