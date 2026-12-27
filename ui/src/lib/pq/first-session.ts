import type { ByteCarrier } from '../../../../bridge/src/workspace/pq/carrier';

export interface Line { carrier: ByteCarrier; close(): void | Promise<void> }
export interface Way {
  open(signal: AbortSignal): Promise<Line>;
  /** How it ended: nothing opened, no encrypted session with the right computer, another way was first, refused, or it stands. */
  ended?(how: 'not-opened' | 'no-session' | 'slower' | 'refused' | 'connected'): void;
}

/**
 * Several ways to one computer at once; the first to stand wins. The encrypted session with the pinned key of the computer decides,
 * and only the winner sends the proof of the device: `connect` calls `claim` before it signs. So the computer never sees
 * two sessions of this page, and an address that somebody else has taken over only loses. The first way is the usual one, whose error is told.
 */
export async function firstSession<S extends { close(): void }>(ways: readonly [Way, ...Way[]], connect: (carrier: ByteCarrier, claim: () => void) => Promise<S>,
  signal: AbortSignal): Promise<{ session: S; line: Line }> {
  signal.throwIfAborted();
  const attempts = ways.map(() => new AbortController());
  const stop = () => { for (const attempt of attempts) attempt.abort(signal.reason); };
  signal.addEventListener('abort', stop, { once: true });
  let winner = -1, won = false;
  const claim = (n: number) => {
    if (winner === n) return;
    attempts[n].signal.throwIfAborted();
    if (winner !== -1) throw new Error('Another way was faster');
    winner = n;
    attempts.forEach((attempt, other) => { if (other !== n) attempt.abort(new Error('Another way was faster')); });
  };
  const errors: unknown[] = [];
  const run = async (way: Way, n: number) => {
    let line: Line | undefined;
    try {
      line = await way.open(attempts[n].signal);
      attempts[n].signal.throwIfAborted();
      const opened = line;
      const lose = () => { void opened.close(); };
      attempts[n].signal.addEventListener('abort', lose, { once: true });
      try {
        const session = await connect(line.carrier, () => claim(n));
        try { claim(n); } catch (error) { session.close(); throw error; }
        won = true;
        way.ended?.('connected');
        return { session, line };
      } finally { attempts[n].signal.removeEventListener('abort', lose); }
    } catch (error) {
      errors[n] = error;
      void line?.close();
      if (!signal.aborted) way.ended?.(winner === n ? 'refused' : winner !== -1 ? 'slower' : line ? 'no-session' : 'not-opened');
      throw error;
    }
  };
  try {
    return await Promise.any(ways.map(run));
  } catch {
    signal.throwIfAborted();
    throw errors[winner === -1 ? 0 : winner];
  } finally {
    // The winner's line goes on under the signal of the caller.
    if (!won) signal.removeEventListener('abort', stop);
  }
}
