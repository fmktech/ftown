/** Transport failure for which the adapter knows whether the request could have reached the owner. */
export class RequestRouteError extends Error {
  constructor(readonly delivery: 'unsent' | 'unconfirmed', message: string) {
    super(message);
    this.name = 'RequestRouteError';
  }
}

interface PeerRequest<T> {
  answer: Promise<T>;
}

interface PeerRequestOptions<T> {
  readOnly: boolean;
  /** All routes draw from the caller's original deadline. The transport bounds its own I/O. */
  remainingMs: () => number;
  /** Ordered eligible routes. Returning null means the adapter sent nothing. */
  routes: ReadonlyArray<(remainingMs: number) => Promise<PeerRequest<T> | null>>;
}

/**
 * Resolve once a transport accepts the request so independent requests can proceed
 * while the owner prepares its reply. A retryable failure in either phase advances
 * the same route cursor. A write whose delivery is uncertain stops immediately.
 */
export function startPeerRequest<T>({ readOnly, remainingMs, routes }: PeerRequestOptions<T>): Promise<PeerRequest<T>> {
  let index = 0;
  function retryable(error: unknown): error is RequestRouteError {
    return error instanceof RequestRouteError && (error.delivery === 'unsent' || readOnly);
  }

  async function next(lastError?: RequestRouteError): Promise<PeerRequest<T>> {
    while (index < routes.length) {
      const budget = remainingMs();
      if (!Number.isFinite(budget) || budget <= 0) break;
      const attempt = routes[index++];
      try {
        const request = await attempt(budget);
        if (!request) continue;
        return {
          answer: request.answer.catch(async (error: unknown) => {
            if (!retryable(error)) throw error;
            return (await next(error)).answer;
          }),
        };
      } catch (error) {
        if (!retryable(error)) throw error;
        lastError = error;
      }
    }
    throw lastError ?? new RequestRouteError('unsent', 'No eligible route could send the request within its deadline');
  }

  return next();
}
