import { BrokerCooldownError } from './pq/broker-gate.js';
import { RelayClient, RelayAuthorizationError, RELAY_MAX_PEERS, type RelayChannel, type RelayClientOptions } from './pq/relay-client.js';
import { exactRecord, parseSignal, sharedDelay, type SignalFrame } from './rendezvous-wire.js';

/** What a frame is for. Older bridges ignore the topics they do not know. */
export type SignalTopic = 'rendezvous-signal' | 'workspace-membership';

/**
 * Bridge-to-bridge rendezvous signals over the workspace relay, so an idle bridge can be dialled without polling the
 * hosted broker. Frames carry the same sealed, signed offers and answers as the broker mailbox; the receiver still
 * verifies every frame. One relay connection carries one pair channel per other bridge.
 */
export interface SignalRelay {
  /** True while this bridge is subscribed to its pair channel with `peer`. */
  ready(peer: string): boolean;
  /** Resolves true once subscribed to `peer`, or false after `timeoutMs` or when no connection is under way. */
  whenReady(peer: string, timeoutMs: number): Promise<boolean>;
  publish(peer: string, frame: SignalFrame, topic?: SignalTopic): Promise<void>;
  /** Keep the relay subscribed to exactly these peers under this identity. Cheap when nothing changed. */
  update(identity: { namespace: string; peer: string; secret: string } | null, peers: string[]): void;
  close(): void;
}

export interface SignalRelayOptions {
  brokerOrigin: string;
  onFrame(frame: SignalFrame, peer: string, topic: SignalTopic): void;
  fetch?: RelayClientOptions['fetch'];
  websocket?: unknown;
  /** Delay before reconnecting after a failure; doubles per failure up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
  client?: (options: RelayClientOptions) => Pick<RelayClient, 'connect' | 'close'>;
}

const TOPICS: readonly unknown[] = ['rendezvous-signal', 'workspace-membership'] satisfies SignalTopic[];

export function createSignalRelay(options: SignalRelayOptions): SignalRelay {
  const retryMs = options.retryMs ?? 30_000;
  const maxRetryMs = options.maxRetryMs ?? 30 * 60_000;
  const channels = new Map<string, RelayChannel>();
  const ready = new Set<string>();
  let client: Pick<RelayClient, 'connect' | 'close'> | undefined;
  let key = '';
  let retryAt = 0, delay = retryMs, closed = false;
  const waiters = new Set<() => void>();
  const notify = () => { for (const waiter of [...waiters]) waiter(); };

  const fail = () => {
    retryAt = Date.now() + sharedDelay(delay);
    delay = Math.min(delay * 2, maxRetryMs);
  };
  const drop = () => {
    const old = client;
    client = undefined;
    channels.clear(); ready.clear();
    old?.close();
    notify();
  };

  return {
    ready: peer => ready.has(peer),
    whenReady(peer, timeoutMs) {
      if (ready.has(peer)) return Promise.resolve(true);
      if (!client) return Promise.resolve(false);
      return new Promise(resolve => {
        const done = (value: boolean) => { waiters.delete(check); clearTimeout(timer); resolve(value); };
        const check = () => { if (ready.has(peer)) done(true); else if (!client) done(false); };
        const timer = setTimeout(() => done(false), timeoutMs);
        timer.unref?.();
        waiters.add(check);
      });
    },
    async publish(peer, frame, topic = 'rendezvous-signal') {
      const channel = channels.get(peer);
      if (!channel || !ready.has(peer)) throw new Error('Signal relay unavailable');
      await channel.publish({ type: topic, frame });
    },
    update(identity, peers) {
      if (closed) return;
      const wanted = identity ? [...new Set(peers)].filter(peer => peer !== identity.peer).sort().slice(0, RELAY_MAX_PEERS) : [];
      const next = identity && wanted.length ? JSON.stringify([identity.namespace, identity.peer, identity.secret, wanted]) : '';
      if (next !== key) { drop(); key = next; retryAt = 0; delay = retryMs; }
      if (!identity || !next || client || Date.now() < retryAt) return;
      const fetcher = options.fetch ?? ((input, init) => fetch(input, init));
      const source = (options.client ?? (o => new RelayClient(o)))({
        brokerOrigin: options.brokerOrigin, fetch: fetcher, identity, peers: wanted,
        ...(options.websocket ? { websocket: options.websocket } : {}),
        onChannelLost(peer) {
          if (client !== source) return;
          // A lost pair channel leaves that peer on the broker path until the next reconnect.
          channels.delete(peer); ready.delete(peer);
          if (!channels.size) { drop(); fail(); } else notify();
        },
        onState(state) {
          if (client !== source) return;
          if (state === 'connected') delay = retryMs;
          if (state === 'disconnected' || state === 'unauthorized') { drop(); fail(); }
        },
      });
      client = source;
      void source.connect().then(list => {
        if (client !== source) return;
        for (const channel of list) {
          channels.set(channel.peer, channel);
          channel.onPublication(data => {
            if (!exactRecord(data, ['type', 'frame']) || !TOPICS.includes(data.type)) return;
            const frame = parseSignal(data.frame);
            if (frame && frame.from === channel.peer && frame.to === identity.peer) options.onFrame(frame, channel.peer, data.type as SignalTopic);
          });
          void channel.ready().then(() => {
            if (client === source && channels.get(channel.peer) === channel) { ready.add(channel.peer); notify(); }
          },
            () => undefined);
        }
      }).catch((error: unknown) => {
        if (client !== source) return;
        drop();
        // Nothing was sent, so this is not another failure of this connection.
        if (error instanceof BrokerCooldownError) { retryAt = error.retryAt + Math.random() * 5_000; return; }
        // A pending grant refuses the whole batch; wait longer than for a transient outage.
        if (error instanceof RelayAuthorizationError) delay = Math.max(delay, retryMs * 2);
        fail();
      });
    },
    close() { closed = true; drop(); },
  };
}
