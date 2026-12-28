// Relay connection for workspace pair channels. Runs in browsers and Node: no Node-only imports. rendezvous-wire.ts
// imports node:crypto, so the relay naming and response checks it defines are mirrored here and kept equal by tests.
import { Centrifuge, errorCodes, State, SubscriptionState, UnauthorizedError, type Subscription } from 'centrifuge';
import { brokerAnswerWithinMs, brokerFetch } from './broker-gate.js';
import { dropUnusedSockets, dropWaitingSockets, patientSockets, reserveSocket, SOCKET_OPENS_WITHIN_MS, type RelaySocketClass } from './patient-socket.js';
import { decodeBase64Url, RelayConfirmationLate } from './relay-stream.js';

export const RELAY_PATH = '/api/workspace/rendezvous';
export const RELAY_MAX_PEERS = 32;
export const RELAY_TOKEN_TTL_MS = 5 * 60_000;
/** Lifetime this client requests (`lifetime: 'long'`); one broker renewal per connection per lifetime. */
export const RELAY_LONG_TOKEN_TTL_MS = 4 * 60 * 60_000;
const MAX_RELAY_URL_LENGTH = 2048;
const MAX_RELAY_JWT_LENGTH = 4096;
const MAX_RESPONSE_BYTES = 256 * 1024;

export interface RelayIdentity { namespace: string; peer: string; secret: string }
export interface RelayGrant {
  url: string; token: string; expiresAt: number; channels: { peer: string; channel: string; token: string }[];
}
export type RelayState = 'connecting' | 'connected' | 'disconnected' | 'unauthorized' | 'closed';
type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export interface RelayClientOptions {
  brokerOrigin: string;
  fetch: Fetcher;
  identity: RelayIdentity;
  /** Addresses this client pairs with. Each gets one channel. */
  peers: string[];
  /** WebSocket constructor; browsers omit it. */
  websocket?: unknown;
  /** 'offline' followed by 'online' ends the socket and connects anew at once, with the same tokens and subscriptions. */
  networkEvents?: EventTarget;
  /** Somebody looks at what this client connects: of the sockets that are opening it gets the first one. Asked again each time. */
  first?(): boolean;
  onChannelLost?(peer: string): void;
  onState?(state: RelayState, detail?: { code?: number; reason?: string }): void;
}

/** The broker itself has trouble or takes no more requests for now. It says nothing about this device. */
export class RelayUnavailableError extends Error {
  constructor(readonly status: number) { super(`The relay broker is unavailable (${status})`); this.name = 'RelayUnavailableError'; }
}
export class RelayAuthorizationError extends Error {
  constructor(readonly status?: number) { super('The relay broker refused this device'); this.name = 'RelayAuthorizationError'; }
}

const address = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 43 && decodeBase64Url(value)?.length === 32;

export function relayPairChannel(namespace: string, a: string, b: string): string {
  if (!address(namespace) || !address(a) || !address(b) || a === b) throw new Error('A relay channel joins two distinct rendezvous addresses');
  const [low, high] = a < b ? [a, b] : [b, a];
  return `wsr:${namespace}.${low}.${high}`;
}

const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const jwtText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_RELAY_JWT_LENGTH && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
const loopback = (hostname: string) =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localhost');

export function relayUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RELAY_URL_LENGTH) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.hash) return null;
  return url.protocol === 'wss:' || (url.protocol === 'ws:' && loopback(url.hostname)) ? url.href : null;
}

/** Accept only the exact user and channels requested, in request order. */
export function parseRelayResponse(
  value: unknown, request: { namespace: string; peer: string; peers: readonly string[] }, now = Date.now(),
): RelayGrant | null {
  if (!exact(value, ['url', 'token', 'expiresAt', 'channels']) || !jwtText(value.token) ||
      typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= now ||
      value.expiresAt > now + RELAY_LONG_TOKEN_TTL_MS + 5 * 60_000 || !Array.isArray(value.channels) ||
      value.channels.length !== request.peers.length) return null;
  const url = relayUrl(value.url);
  if (!url) return null;
  const channels: RelayGrant['channels'] = [];
  for (const [index, entry] of value.channels.entries()) {
    const peer = request.peers[index];
    if (!exact(entry, ['peer', 'channel', 'token']) || entry.peer !== peer || !jwtText(entry.token)) return null;
    let channel: string;
    try { channel = relayPairChannel(request.namespace, request.peer, peer); } catch { return null; }
    if (entry.channel !== channel) return null;
    channels.push({ peer, channel, token: entry.token });
  }
  return { url, token: value.token, expiresAt: value.expiresAt, channels };
}

export interface RelayChannel {
  readonly peer: string;
  readonly channel: string;
  /** Resolves once the server has confirmed this subscription. */
  ready(timeoutMs?: number): Promise<void>;
  publish(data: unknown): Promise<void>;
  onPublication(listener: (data: unknown) => void): void;
}

/** The library's own limit for each answer of the relay. A dead relay is noticed by it, so it stays for everything but logins and new channels. */
const LIBRARY_ANSWER_MS = 5_000;
const FAR_ANSWER_MAX_MS = 12_000;
/** The library's own pauses between two tries, and those of a client that goes first while its socket is still opening. Such a try dials nothing by itself. */
const PAUSES = { minReconnectDelay: 500, maxReconnectDelay: 20_000 }, SHORT_PAUSES = { minReconnectDelay: 100, maxReconnectDelay: 300 };

/** Where each broker's relay was the last time, for each way to dial. */
const relayAddresses = new WeakMap<RelaySocketClass, Map<string, string>>();
function addressesBy(dialer: RelaySocketClass | undefined): Map<string, string> {
  if (!dialer) return new Map();
  let known = relayAddresses.get(dialer);
  if (!known) relayAddresses.set(dialer, known = new Map());
  return known;
}

export class RelayClient {
  private readonly endpoint: string;
  private readonly abort = new AbortController();
  private url?: string;
  private centrifuge?: Centrifuge;
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly renewing = new Map<string, Promise<void>>();
  private stopped = false;
  /** The newest connection token a channel renewal returned, and the one the socket uses now. */
  private connection?: { token: string; expiresAt: number };
  private connectionToken?: string;
  private readonly dialer?: RelaySocketClass;
  private readonly network?: EventTarget;
  /** How long the relay may take to answer a login or a new channel. */
  private answerWithinMs = LIBRARY_ANSWER_MS;
  private readonly offline = () => { if (this.dialer) dropWaitingSockets(this.dialer); };

  constructor(private readonly options: RelayClientOptions) {
    const origin = new URL(options.brokerOrigin);
    if ((origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback(origin.hostname))) || origin.origin !== options.brokerOrigin) throw new Error('The relay broker needs an HTTPS origin');
    const peers = options.peers;
    if (peers.length < 1 || peers.length > RELAY_MAX_PEERS || new Set(peers).size !== peers.length ||
        !peers.every(peer => address(peer) && peer !== options.identity.peer)) throw new Error('Relay peers must be distinct other addresses');
    if (!address(options.identity.namespace) || !address(options.identity.peer)) throw new Error('Relay identities must be rendezvous addresses');
    this.endpoint = new URL(RELAY_PATH, origin).href;
    this.dialer = (options.websocket ?? (globalThis as { WebSocket?: unknown }).WebSocket) as RelaySocketClass | undefined;
    this.network = options.networkEvents ?? (typeof window === 'undefined' ? undefined : window);
    this.network?.addEventListener('offline', this.offline);
  }

  private adopt(token: string): string { this.connectionToken = token; return token; }

  private state(state: RelayState, detail?: { code?: number; reason?: string }): void {
    this.options.onState?.(state, detail);
  }

  private stop(state: RelayState, detail?: { code?: number; reason?: string }): void {
    if (this.stopped) return;
    this.stopped = true;
    this.network?.removeEventListener('offline', this.offline);
    this.abort.abort();
    this.centrifuge?.disconnect();
    this.state(state, detail);
  }

  /** `sending`: the request goes out now, no pause holds it back. */
  private async request(peers: string[], sending?: () => void): Promise<RelayGrant> {
    if (this.stopped) throw new RelayAuthorizationError();
    if (!peers.length || peers.length > RELAY_MAX_PEERS || new Set(peers).size !== peers.length ||
        !peers.every(peer => address(peer) && peer !== this.options.identity.peer)) throw new Error('Invalid relay peers');
    const { namespace, peer, secret } = this.options.identity;
    const response = await brokerFetch(this.endpoint, {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(brokerAnswerWithinMs(this.endpoint))]), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'relay', namespace, peer, secret, peers, lifetime: 'long' }),
    }, (input, init) => { sending?.(); return this.options.fetch(input, init); }, true);
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new RelayAuthorizationError(response.status);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new RelayUnavailableError(response.status);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new RelayAuthorizationError();
    let body: unknown;
    try {
      const decoder = new TextDecoder();
      let text = '', bytes = 0;
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new RelayAuthorizationError(); }
        text += decoder.decode(part.value, { stream: true });
      }
      try { body = JSON.parse(text + decoder.decode()); } catch { throw new RelayAuthorizationError(); }
    } finally { reader.releaseLock(); }
    const grant = parseRelayResponse(body, { namespace, peer, peers });
    if (this.stopped || !grant || (this.url && this.url !== grant.url)) throw new RelayAuthorizationError();
    return grant;
  }

  async connect(): Promise<RelayChannel[]> {
    if (this.centrifuge) throw new Error('The relay client is already connected');
    let grant: RelayGrant, release: (() => void) | undefined;
    // On a far line the socket takes as long as the permission: both begin together once the address of the relay is known.
    const dialer = this.dialer, addresses = addressesBy(dialer), before = addresses.get(this.endpoint);
    const dial = () => { if (dialer && before) try { release = reserveSocket(dialer, before); } catch { /* It is dialled with the permission. */ } };
    try { grant = await this.request(this.options.peers, dial); } catch (error) {
      release?.();
      // Without a permission no socket is needed: the next request goes out alone.
      if (error instanceof RelayAuthorizationError) { addresses.delete(this.endpoint); this.stop('unauthorized'); }
      throw error;
    }
    if (dialer && before && before !== grant.url) { release?.(); dropUnusedSockets(dialer, before); }
    addresses.set(this.endpoint, grant.url);
    this.url = grant.url;
    this.connectionToken = grant.token;
    const centrifuge: Centrifuge = new Centrifuge(grant.url, {
      token: grant.token, timeout: LIBRARY_ANSWER_MS,
      getToken: async () => {
        // One broker request renews the connection and its first channel group together.
        const fresh = this.connection;
        if (fresh && fresh.token !== this.connectionToken && fresh.expiresAt > Date.now() + 1000) return this.adopt(fresh.token);
        const first = this.subscriptions.keys().next();
        if (!first.done) {
          try { await this.renew(first.value, this.tokens.get(first.value)?.token ?? ''); } catch (error) { if (!(error instanceof RelayAuthorizationError)) throw error; }
          const renewed = this.connection;
          if (renewed && renewed.token !== this.connectionToken && renewed.expiresAt > Date.now() + 1000) return this.adopt(renewed.token);
        }
        for (const peer of this.subscriptions.keys()) {
          try { return this.adopt((await this.request([peer])).token); }
          catch (error) { if (!(error instanceof RelayAuthorizationError)) throw error; }
        }
        throw new UnauthorizedError('Relay authorization expired');
      },
      ...PAUSES,
      ...(this.dialer ? { websocket: patientSockets(this.dialer, { first: () => this.options.first?.() === true, onWaiting: waiting => {
        // The library reads them at the end of each try. Out of its pause this client would miss the socket that opens meanwhile.
        Object.assign((centrifuge as unknown as { _config: object })._config, waiting && this.options.first?.() ? SHORT_PAUSES : PAUSES);
      }, onReady: (tripMs, open) => {
        this.answerWithinMs = Math.min(FAR_ANSWER_MAX_MS, Math.max(LIBRARY_ANSWER_MS, 2 * tripMs + 1_000));
        this.withMoreTime(centrifuge, open);
      } }) } : {}),
      ...(this.options.networkEvents ? { networkEventTarget: this.options.networkEvents } : {}),
    });
    this.centrifuge = centrifuge;
    centrifuge.on('connecting', ctx => { if (!this.stopped) this.state('connecting', { code: ctx.code, reason: ctx.reason }); });
    centrifuge.on('connected', () => { if (!this.stopped) this.state('connected'); });
    centrifuge.on('disconnected', ctx => {
      if (this.stopped) return;
      this.stopped = true; this.network?.removeEventListener('offline', this.offline); this.abort.abort();
      this.state(ctx.code === 1 || (ctx.code >= 3500 && ctx.code < 4000) ? 'unauthorized' : 'disconnected', { code: ctx.code, reason: ctx.reason });
    });
    const channels = this.subscribe(grant);
    centrifuge.connect();
    return channels;
  }

  /** The relay has let this client in. On a far line that takes much longer than its later answers. */
  async connected(): Promise<void> {
    if (!this.centrifuge) throw new Error('The relay client is not connected');
    await this.centrifuge.ready(SOCKET_OPENS_WITHIN_MS + 5_000);
  }

  async addPeers(peers: string[]): Promise<RelayChannel[]> {
    if (!this.centrifuge || peers.some(peer => this.subscriptions.has(peer))) throw new Error('Invalid relay subscription');
    const grant = await this.request(peers);
    return this.withMoreTime(this.centrifuge, () => this.subscribe(grant));
  }

  /** The library reads its limit when it sends a command: what `send` sends gets the longer one, everything later the usual one. */
  private withMoreTime<T>(centrifuge: Centrifuge, send: () => T): T {
    const config = (centrifuge as unknown as { _config: { timeout: number } })._config;
    config.timeout = this.answerWithinMs;
    try { return send(); } finally { config.timeout = LIBRARY_ANSWER_MS; }
  }

  removePeer(peer: string): void {
    const sub = this.subscriptions.get(peer);
    if (!sub) return;
    this.subscriptions.delete(peer);
    this.tokens.delete(peer);
    sub.unsubscribe();
    this.centrifuge?.removeSubscription(sub);
  }

  private async renew(peer: string, previous: string): Promise<string> {
    const cached = this.tokens.get(peer);
    if (cached && cached.token !== previous && cached.expiresAt > Date.now() + 1000) return cached.token;
    let pending = this.renewing.get(peer);
    if (!pending) {
      const all = [...this.subscriptions.keys()];
      const index = all.indexOf(peer);
      if (index < 0) throw new RelayAuthorizationError();
      const start = Math.floor(index / RELAY_MAX_PEERS) * RELAY_MAX_PEERS;
      const group = all.slice(start, start + RELAY_MAX_PEERS).filter(id => !this.renewing.has(id));
      pending = this.request(group).then(grant => {
        this.connection = { token: grant.token, expiresAt: grant.expiresAt };
        for (const entry of grant.channels) if (this.subscriptions.has(entry.peer))
          this.tokens.set(entry.peer, { token: entry.token, expiresAt: grant.expiresAt });
      }).finally(() => { for (const id of group) this.renewing.delete(id); });
      for (const id of group) this.renewing.set(id, pending);
    }
    try { await pending; }
    catch (error) {
      // A departed sibling must not invalidate another channel's renewal.
      if (!(error instanceof RelayAuthorizationError) || this.subscriptions.size <= 1 || !this.subscriptions.has(peer)) throw error;
      const grant = await this.request([peer]);
      this.tokens.set(peer, { token: grant.channels[0].token, expiresAt: grant.expiresAt });
    }
    const next = this.tokens.get(peer);
    if (!next || !this.subscriptions.has(peer)) throw new RelayAuthorizationError();
    return next.token;
  }

  private subscribe(grant: RelayGrant): RelayChannel[] {
    const centrifuge = this.centrifuge!;
    return grant.channels.map(entry => {
      const listeners: ((data: unknown) => void)[] = [];
      let lastToken = entry.token;
      this.tokens.set(entry.peer, { token: lastToken, expiresAt: grant.expiresAt });
      const subscription = centrifuge.newSubscription(entry.channel, {
        token: entry.token,
        getToken: async () => {
          try { lastToken = await this.renew(entry.peer, lastToken); return lastToken; }
          catch (error) {
            if (error instanceof RelayAuthorizationError) throw new UnauthorizedError('Relay authorization expired');
            throw error;
          }
        },
      });
      const lost = () => {
        if (this.subscriptions.get(entry.peer) !== subscription) return;
        this.removePeer(entry.peer);
        if (this.options.onChannelLost) this.options.onChannelLost(entry.peer);
        else this.stop('unauthorized');
      };
      subscription.on('publication', ctx => {
        // An exception that reaches the library ends every channel, and in Node the whole process.
        try { for (const listener of listeners) listener(ctx.data); }
        catch (error) { console.error('[Relay] Handling a message failed; its channel is closed:', error); lost(); }
      });
      subscription.on('unsubscribed', ctx => { if (ctx.code !== 0) lost(); });
      subscription.on('error', ctx => {
        if (ctx.error.code === 103) lost();
      });
      this.subscriptions.set(entry.peer, subscription);
      subscription.subscribe();
      return {
        peer: entry.peer, channel: entry.channel,
        ready: (timeoutMs?: number) => subscription.ready(timeoutMs),
        // After close() the socket is closing; frames sent then only raise "WebSocket is already in CLOSING or CLOSED state".
        publish: async (data: unknown) => {
          if (this.stopped) return;
          // The client reports the same timeout for data it never sent because it was not connected or subscribed.
          const sent = centrifuge.state === State.Connected && subscription.state === SubscriptionState.Subscribed;
          try { await subscription.publish(data); } catch (error) {
            if (sent && (error as { code?: unknown } | null)?.code === errorCodes.timeout) throw new RelayConfirmationLate();
            throw error;
          }
        },
        onPublication: (listener: (data: unknown) => void) => { listeners.push(listener); },
      } satisfies RelayChannel;
    });
  }

  close(): void {
    for (const peer of this.subscriptions.keys()) this.removePeer(peer);
    this.stop('closed');
  }
}
