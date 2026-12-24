import { brokerFetch, recentBrokerRequests } from './pq/broker-gate.js';
import {
  exactRecord, parseSignal, RENDEZVOUS_PATH, SIGNAL_BATCH_SIZE, type BrokerRequest, type SignalFrame, type SignalKind, type SignalReceipt,
} from './rendezvous-wire.js';

export class RendezvousBrokerError extends Error {
  constructor(readonly status: number) { super('Workspace rendezvous request failed'); }
}

export class RendezvousBroker {
  private readonly url: URL;
  private token?: { value: string; expiresAt: number; key: string };
  private credential?: { key: string; value: Promise<string> };

  constructor(origin: string, private readonly fetcher = fetch) {
    const url = new URL(origin);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) || url.origin !== origin || url.username || url.password) throw new Error('Workspace rendezvous requires an HTTPS origin');
    this.url = new URL(RENDEZVOUS_PATH, url);
  }

  private async post(request: BrokerRequest, signal: AbortSignal, token?: string): Promise<unknown> {
    const response = await brokerFetch(this.url, {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(request), signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
    }, this.fetcher);
    if (!response.ok) {
      await response.body?.cancel();
      throw new RendezvousBrokerError(response.status);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new RendezvousBrokerError(502);
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 310_000) {
          await reader.cancel();
          throw new RendezvousBrokerError(502);
        }
        parts.push(chunk.value);
      }
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } finally { reader.releaseLock(); }
  }

  private authenticate(identity: Omit<Extract<BrokerRequest, { type: 'credential' }>, 'type'>, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const key = `${identity.namespace}:${identity.peer}`;
    if (this.token?.key === key && this.token.expiresAt > Date.now() + 10_000) return Promise.resolve(this.token.value);
    if (this.credential?.key === key) return this.credential.value;
    const pending = this.post({ type: 'credential', ...identity }, signal).then(response => {
      if (!exactRecord(response, ['token', 'expiresAt']) || typeof response.token !== 'string' || response.token.length > 170 ||
          typeof response.expiresAt !== 'number' || !Number.isSafeInteger(response.expiresAt) || response.expiresAt <= Date.now()) {
        throw new RendezvousBrokerError(502);
      }
      this.token = { value: response.token, expiresAt: response.expiresAt, key };
      return this.token.value;
    }).finally(() => { if (this.credential?.value === pending) this.credential = undefined; });
    this.credential = { key, value: pending };
    return pending;
  }

  private async authorized(
    identity: Omit<Extract<BrokerRequest, { type: 'credential' }>, 'type'>,
    request: Extract<BrokerRequest, { type: 'signal' | 'poll' }>, signal: AbortSignal,
  ): Promise<unknown> {
    const token = await this.authenticate(identity, signal);
    try { return await this.post(request, signal, token); }
    catch (error) {
      if (!(error instanceof RendezvousBrokerError) || error.status !== 401) throw error;
      if (this.token?.value === token) this.token = undefined;
      return this.post(request, signal, await this.authenticate(identity, signal));
    }
  }

  /** Requests of any kind this process sent to the broker within the last minute. */
  recentRequests(): number { return recentBrokerRequests(this.url); }

  async grant(request: Extract<BrokerRequest, { type: 'grant' }>, signal: AbortSignal): Promise<void> {
    const response = await this.post(request, signal);
    if (!exactRecord(response, ['accepted']) || response.accepted !== true) throw new RendezvousBrokerError(502);
  }

  async send(identity: BrokerIdentity, frame: SignalFrame, signal: AbortSignal): Promise<void> {
    await this.authorized(identity, { type: 'signal', frame }, signal);
  }

  async poll(identity: BrokerIdentity, kind: SignalKind, received: SignalReceipt[], signal: AbortSignal): Promise<SignalFrame[]> {
    const response = await this.authorized(identity, { type: 'poll', kind, received }, signal);
    if (!exactRecord(response, ['frames']) || !Array.isArray(response.frames) || response.frames.length > SIGNAL_BATCH_SIZE) {
      throw new RendezvousBrokerError(502);
    }
    return response.frames.flatMap(value => {
      const frame = parseSignal(value);
      return frame?.type === kind && frame.to === identity.peer ? [frame] : [];
    });
  }
}

export type BrokerIdentity = Omit<Extract<BrokerRequest, { type: 'credential' }>, 'type'>;
/** An unreferenced, abortable wait on the global timer, so tests can drive it with a mocked clock. */
export function waitForRendezvous(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    timer.unref?.();
    signal.addEventListener('abort', abort, { once: true });
  });
}
