import { BridgeUpdatingError } from './security/bridge/errors.js';

/** What a dashboard sends through this computer to another one. It is sealed, may be a change, and often only waits. */
export const FORWARDED = 'forward_peer_packet';
const MAX_DEFERRED = 1_000;

/** Work that did not end in time. Operation names only: a path would hold the ID of a session. */
export class StillOpenError extends Error {
  constructor(readonly operations: ReadonlyMap<string, number>, timeoutMs: number) {
    super(`still open after ${Math.round(timeoutMs / 1000)} s: ${[...operations].map(([name, count]) => `${name} (${count})`).join(', ')}`);
  }
}

/**
 * Admission fence shared by mutating requests and session launches. It closes in two steps: first for what a dashboard sends through this
 * computer, so that those that wait can end while everything else goes on, then for all.
 */
export class UpdateAdmission {
  private closed = false;
  private forwardsClosed = false;
  private readonly active = new Map<symbol, string>();
  private readonly waiters = new Set<() => void>();
  private deferred: Array<(release: () => void) => void> = [];
  private lost = 0;

  enter(operation = 'internal'): () => void {
    if (this.closed || (this.forwardsClosed && operation === FORWARDED)) throw new BridgeUpdatingError();
    const token = Symbol();
    this.active.set(token, operation);
    return () => this.leave(token);
  }
  private leave(token: symbol): void { if (this.active.delete(token)) for (const waiter of [...this.waiters]) waiter(); }

  /** For what cannot be refused, such as the event of an agent: it runs now or, while closed, in its order once it opens again. */
  whenOpen(task: (release: () => void) => void): void {
    if (!this.closed) return task(this.enter());
    if (this.deferred.length < MAX_DEFERRED) this.deferred.push(task); else this.lost++;
  }

  /** The last chance for what came while closed, before this process ends. */
  async finishDeferred(timeoutMs: number): Promise<void> {
    const tasks = this.deferred; this.deferred = [];
    for (const task of tasks) { const token = Symbol(); this.active.set(token, 'event'); task(() => this.leave(token)); }
    await this.drain(timeoutMs);
  }

  holdForwards(): void { this.forwardsClosed = true; }
  /** Called each time the door closes for all, to end what only waits. */
  onFreeze: () => void = () => {};
  freeze(): void { this.closed = true; this.onFreeze(); }
  reopen(): void {
    this.closed = this.forwardsClosed = false;
    const tasks = this.deferred;
    if (this.lost) console.warn(`[Bridge] ${this.lost} events of agents came while an update waited and were too many to keep`);
    this.deferred = []; this.lost = 0;
    for (const task of tasks) this.whenOpen(task);
  }
  get isFrozen(): boolean { return this.closed; }

  /** Waits until nothing goes on, or nothing of this one operation. */
  async drain(timeoutMs: number, operation?: string): Promise<void> {
    const open = () => {
      const counts = new Map<string, number>();
      for (const name of this.active.values()) if (operation === undefined || name === operation) counts.set(name, (counts.get(name) ?? 0) + 1);
      return counts;
    };
    if (!open().size) return;
    await new Promise<void>((resolve, reject) => {
      const done = () => { if (open().size) return; clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(() => { this.waiters.delete(done); reject(new StillOpenError(open(), timeoutMs)); }, timeoutMs);
      this.waiters.add(done);
    });
  }
}

/** A response is eligible only after audit/seal and actual transport handoff. */
export class UpdateResponseTicket {
  private sealed = false;
  private delivered = false;
  private finished = false;
  constructor(private readonly start: () => void, private readonly abort: () => void) {}
  markSealed(): void { if (!this.finished) { this.sealed = true; this.maybeStart(); } }
  markDelivered(): void { if (!this.finished) { this.delivered = true; this.maybeStart(); } }
  cancel(): void { if (!this.finished) { this.finished = true; this.abort(); } }
  private maybeStart(): void {
    if (!this.sealed || !this.delivered || this.finished) return;
    this.finished = true;
    queueMicrotask(this.start);
  }
}
