/** A dumb, ordered byte carrier (relay stream or WebRTC data channel). TLS runs on top; nothing here is trusted. */
export interface ByteCarrier {
  readonly kind: 'relay' | 'direct';
  /** Resolves when the carrier accepted the bytes; this is the back-pressure signal. Rejects once closed. */
  write(bytes: Uint8Array): Promise<void>;
  onData(listener: (bytes: Uint8Array) => void): void;
  onClose(listener: (error?: Error) => void): void;
  close(): void;
}

export type CarrierFault = 'drop' | 'duplicate' | 'corrupt' | 'stall';

export interface CarrierPairControl {
  /** Apply a fault to the next write made by side `from` ('a' or 'b'). */
  inject(from: 'a' | 'b', fault: CarrierFault): void;
  /** Bytes written by each side so far, after faults. */
  readonly written: { a: number; b: number };
}

/** In-memory carrier pair for tests. Delivery is ordered and asynchronous; each write may be delayed. */
export function carrierPair(options: { kind?: 'relay' | 'direct'; delayMs?: number } = {}): [ByteCarrier, ByteCarrier, CarrierPairControl] {
  const kind = options.kind ?? 'relay';
  const delayMs = options.delayMs ?? 0;
  const written = { a: 0, b: 0 };
  const faults: Record<'a' | 'b', CarrierFault[]> = { a: [], b: [] };
  let closed = false;
  let closeError: Error | undefined;
  const sides = {
    a: { data: [] as ((bytes: Uint8Array) => void)[], close: [] as ((error?: Error) => void)[], tail: Promise.resolve() },
    b: { data: [] as ((bytes: Uint8Array) => void)[], close: [] as ((error?: Error) => void)[], tail: Promise.resolve() },
  };
  const stalled: (() => void)[] = [];

  const wait = () => new Promise<void>(resolve => (delayMs > 0 ? setTimeout(resolve, delayMs) : queueMicrotask(resolve)));
  function shutdown(error?: Error) {
    if (closed) return;
    closed = true;
    closeError = error;
    for (const reject of stalled.splice(0)) reject();
    // Notify asynchronously so a listener never re-enters the caller of close().
    queueMicrotask(() => {
      for (const side of [sides.a, sides.b]) for (const listener of side.close.splice(0)) listener(closeError);
    });
  }
  function make(self: 'a' | 'b'): ByteCarrier {
    const peer = self === 'a' ? sides.b : sides.a;
    const mine = sides[self];
    return {
      kind,
      write(bytes) {
        if (closed) return Promise.reject(new Error('Carrier closed'));
        if (!(bytes instanceof Uint8Array)) return Promise.reject(new Error('Carrier accepts bytes only'));
        const fault = faults[self].shift();
        if (fault === 'stall') {
          return new Promise<void>((_resolve, reject) => { stalled.push(() => reject(new Error('Carrier closed'))); });
        }
        const copy = new Uint8Array(bytes);
        if (fault === 'corrupt' && copy.length) copy[copy.length >> 1] ^= 0x01;
        const deliveries = fault === 'drop' ? 0 : fault === 'duplicate' ? 2 : 1;
        const next = mine.tail.then(async () => {
          await wait();
          for (let index = 0; index < deliveries && !closed; index++) {
            written[self] += copy.length;
            for (const listener of peer.data) listener(index ? new Uint8Array(copy) : copy);
          }
        });
        mine.tail = next.catch(() => undefined);
        return next;
      },
      onData(listener) { mine.data.push(listener); },
      onClose(listener) {
        if (closed) queueMicrotask(() => listener(closeError));
        else mine.close.push(listener);
      },
      close() { shutdown(); },
    };
  }
  return [make('a'), make('b'), { inject(from, fault) { faults[from].push(fault); }, written }];
}
