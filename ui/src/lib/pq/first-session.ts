import type { ByteCarrier } from '../../../../bridge/src/workspace/pq/carrier';
import type { BegunTls } from '../../../../bridge/src/workspace/pq/session-client';

/** `begun`: TLS whose first message went out together with the question for the carrier. */
/** `heardAt`: when anything last came in on the connection to the relay, also what this page sent itself: the relay gives it back to its sender. */
export interface Line { carrier: ByteCarrier; begun?: BegunTls; heardAt?(): number; close(): void | Promise<void> }
export interface Way {
  open(signal: AbortSignal): Promise<Line>;
  /** How it ended: nothing opened, no encrypted session with the right computer, another way was used, refused or broken, or it stands. */
  ended?(how: 'not-opened' | 'no-session' | 'slower' | 'refused' | 'connected'): void;
}

/** The usual way is ready and another one is just proving the device: it gets this long, then the usual way goes ahead. */
export const PATIENCE_MS = 1_000;

/**
 * The usual way to a computer, and others beside it. The encrypted session with the pinned key of the computer decides, and one at a time
 * proves the device: `connect` waits for `claim` before it signs. So an address that somebody else has taken over only loses.
 *
 * Whatever another way does, the usual one gets its turn: it is ended only when another session stands. Its error is the one that is told.
 */
export async function firstSession<S extends { close(): void }>(ways: readonly [Way, ...Way[]], connect: (carrier: ByteCarrier, claim: () => Promise<void>, begun?: BegunTls) => Promise<S>,
  signal: AbortSignal): Promise<{ session: S; line: Line }> {
  signal.throwIfAborted();
  const attempts = ways.map(() => new AbortController()), claimed = ways.map(() => false);
  const stop = () => { for (const attempt of attempts) attempt.abort(signal.reason); };
  signal.addEventListener('abort', stop, { once: true });
  const endOthers = (n: number) => attempts.forEach((attempt, other) => { if (other !== n) attempt.abort(new Error('Another way was faster')); });
  /** The way that is proving the device, and when that is over. */
  let holder: { n: number; over: Promise<void>; free(): void } | undefined;
  const claim = async (n: number) => {
    const mine = attempts[n].signal;
    mine.throwIfAborted();
    if (holder?.n === n) return;
    if (holder && n !== 0) throw new Error('Another way was faster');
    if (holder) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([holder.over, new Promise<void>(resolve => { timer = setTimeout(resolve, PATIENCE_MS); })]);
      clearTimeout(timer);
      mine.throwIfAborted();
    }
    let free = () => {};
    const over = new Promise<void>(resolve => { free = resolve; });
    holder = { n, over, free }; claimed[n] = true;
    if (n === 0) endOthers(0);
  };
  const errors: unknown[] = [];
  let won = false;
  const run = async (way: Way, n: number) => {
    const mine = attempts[n].signal;
    let line: Line | undefined;
    try {
      line = await way.open(mine);
      if (mine.aborted) line.begun?.end();
      mine.throwIfAborted();
      const opened = line;
      const lose = () => { void opened.close(); };
      mine.addEventListener('abort', lose, { once: true });
      try {
        const session = await connect(line.carrier, () => claim(n), line.begun);
        try { await claim(n); } catch (error) { session.close(); throw error; }
        won = true;
        endOthers(n);
        way.ended?.('connected');
        return { session, line };
      } finally { mine.removeEventListener('abort', lose); }
    } catch (error) {
      errors[n] = error;
      void line?.close();
      if (!signal.aborted) way.ended?.(mine.aborted ? 'slower' : claimed[n] ? 'refused' : line ? 'no-session' : 'not-opened');
      throw error;
    } finally {
      if (holder?.n === n) { const { free } = holder; if (!won) holder = undefined; free(); }
    }
  };
  try {
    return await Promise.any(ways.map(run));
  } catch {
    signal.throwIfAborted();
    throw errors[0];
  } finally {
    // The winner's line goes on under the signal of the caller.
    if (!won) signal.removeEventListener('abort', stop);
  }
}
