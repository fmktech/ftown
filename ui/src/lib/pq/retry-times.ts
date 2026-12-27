import { BrokerCooldownError } from '../../../../bridge/src/workspace/pq/broker-gate';

/** After an outage a computer needs a moment itself, so a missing one is tried a few times in short order. Each counts from the end of the try before. */
export const SERIES_MS = [5_000, 15_000, 45_000];
/** Nothing speaks for an outage: a computer that is switched off costs one more try. */
export const ONCE_MS = [15_000];
export const RETRY_MIN_MS = 60_000;
export const RETRY_MAX_MS = 30 * 60_000;

/** When each missing computer is tried next: the short series first, then pauses from a minute, doubling to half an hour. */
export class RetryTimes {
  private readonly times = new Map<string, { at: number; delayMs: number; quick: readonly number[] }>();
  /** `full`: whether a computer that fails for the first time gets the whole series. */
  constructor(private readonly full: (id: string) => boolean) {}

  at(id: string): number { return this.times.get(id)?.at ?? 0; }
  delete(id: string): void { this.times.delete(id); }
  clear(): void { this.times.clear(); }

  /** Tried at once, and then as after a first failure. */
  begin(id: string, full = this.full(id)): void { this.times.set(id, { at: 0, delayMs: RETRY_MIN_MS / 2, quick: full ? SERIES_MS : ONCE_MS }); }

  failed(id: string, error?: unknown): void {
    if (!this.times.has(id)) this.begin(id);
    const time = this.times.get(id)!;
    // Not a try: no request was sent. It comes when one may be.
    if (error instanceof BrokerCooldownError) { time.at = error.retryAt + Math.random() * 1_000; return; }
    const [quick, ...rest] = time.quick;
    if (quick !== undefined) { time.at = Date.now() + quick * (1 + Math.random() * 0.2); time.quick = rest; return; }
    time.delayMs = Math.min(RETRY_MAX_MS, 2 * time.delayMs);
    time.at = Date.now() + time.delayMs;
  }

  /** It answers, but is locked: only a person can change that. */
  locked(id: string): void {
    if (!this.times.has(id)) this.begin(id);
    this.times.get(id)!.quick = [];
    this.failed(id);
  }
}
