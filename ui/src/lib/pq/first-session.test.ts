import { expect, it, vi } from 'vitest';
import type { ByteCarrier } from '../../../../bridge/src/workspace/pq/carrier';
import { firstSession, PATIENCE_MS, type Way } from './first-session';

const later = <T,>() => { let resolve!: (value: T) => void, reject!: (error: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function way() {
  const opening = later<void>(), secure = later<void>(), answer = later<void>(), how: string[] = [];
  const carrier = { close: vi.fn(() => { secure.reject(new Error('closed')); answer.reject(new Error('closed')); }) } as unknown as ByteCarrier;
  const line = { carrier, close: vi.fn(() => carrier.close()) };
  secure.promise.catch(() => {}); answer.promise.catch(() => {}); opening.promise.catch(() => {});
  const self: Way = { ended: end => { how.push(end); }, open: signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    opening.promise.then(() => resolve(line), reject);
  }) };
  return { self, opening, secure, answer, line, carrier, how, proofs: 0 };
}
function race(count = 2) {
  const ways = Array.from({ length: count }, way), controller = new AbortController(), session = { close: vi.fn() };
  const result = firstSession(ways.map(w => w.self) as [Way, ...Way[]], async (carrier, claim) => {
    const own = ways.find(w => w.carrier === carrier)!;
    await own.secure.promise; await claim(); own.proofs++; await own.answer.promise;
    return session;
  }, controller.signal);
  result.catch(() => {});
  return { ways, result, controller, session };
}
const turn = () => new Promise(resolve => setTimeout(resolve, 0));

it('the encrypted session decides, not the first line, and only the winner proves the device', async () => {
  const { ways: [relay, local], result } = race();
  local.opening.resolve(); relay.opening.resolve(); await turn();
  relay.secure.resolve(); local.secure.resolve(); await turn();
  expect([relay.proofs, local.proofs]).toEqual([1, 0]);
  relay.answer.resolve();
  expect((await result).line).toBe(relay.line);
  expect(local.line.close).toHaveBeenCalled();
  expect(relay.line.close).not.toHaveBeenCalled();
  expect([relay.how, local.how]).toEqual([['connected'], ['slower']]);
});

it('without the internet the local way is enough, and a way still opening is ended', async () => {
  const { ways: [relay, local], result } = race();
  local.opening.resolve(); local.secure.resolve(); local.answer.resolve();
  expect((await result).line).toBe(local.line);
  await turn(); expect(relay.how).toEqual(['slower']);
});

it('a failed way does not hold up the other, in either order', async () => {
  for (const [bad, good] of [[0, 1], [1, 0]]) {
    const { ways, result } = race();
    ways[bad].opening.reject(new Error('no answer')); await turn();
    ways[good].opening.resolve(); ways[good].secure.resolve(); ways[good].answer.resolve();
    expect((await result).line).toBe(ways[good].line);
    expect(ways[bad].how).toEqual(['not-opened']);
  }
});

it('somebody else at the remembered address only loses', async () => {
  const { ways: [relay, local], result } = race();
  local.opening.resolve(); local.secure.reject(new Error('wrong key')); await turn();
  expect(local.how).toEqual(['no-session']); expect(local.proofs).toBe(0);
  relay.opening.resolve(); relay.secure.resolve(); relay.answer.resolve();
  expect((await result).line).toBe(relay.line);
});

it('the error of the usual way is told when none stands', async () => {
  const none = race();
  none.ways[1].opening.resolve(); none.ways[1].secure.resolve(); await turn(); none.ways[1].answer.reject(new Error('local')); await turn();
  none.ways[0].opening.reject(new Error('relay'));
  await expect(none.result).rejects.toThrow('relay');
});

// Whatever the local way does, nobody with internet may be worse off than without it.
const localEnds: [string, (local: ReturnType<typeof way>) => void, string][] = [
  ['does not answer', local => local.opening.reject(new Error('no answer')), 'not-opened'],
  ['is turned away because all places are taken', local => { local.opening.resolve(); local.secure.reject(new Error('Carrier closed')); }, 'no-session'],
  ['is refused after its proof', local => { local.opening.resolve(); local.secure.resolve(); setTimeout(() => local.answer.reject(new Error('refused: unknown')), 5); }, 'refused'],
  ['breaks during its proof', local => { local.opening.resolve(); local.secure.resolve(); setTimeout(() => local.answer.reject(new Error('Carrier closed')), 5); }, 'refused'],
];
it.each(localEnds)('the relay gets its turn when the local way %s, whether the relay is ready before or after that', async (_name, end, how) => {
  for (const when of ['before', 'after']) {
    const { ways: [relay, local], result } = race();
    relay.answer.resolve();
    end(local);
    if (when === 'after') await new Promise(resolve => setTimeout(resolve, 20)); else await turn();
    relay.opening.resolve(); relay.secure.resolve();
    expect((await result).line).toBe(relay.line);
    expect(local.how).toEqual([how]); expect(relay.how).toEqual(['connected']);
  }
});

it('a local way that hangs in its proof holds up a ready relay for a second at most, and is ended then', async () => {
  vi.useFakeTimers();
  try {
    const { ways: [relay, local], result } = race();
    local.opening.resolve(); local.secure.resolve(); await vi.advanceTimersByTimeAsync(1); expect(local.proofs).toBe(1);
    relay.answer.resolve(); relay.opening.resolve(); relay.secure.resolve();
    await vi.advanceTimersByTimeAsync(PATIENCE_MS - 2); expect(relay.proofs).toBe(0);
    await vi.advanceTimersByTimeAsync(5); expect(relay.proofs).toBe(1);
    expect((await result).line).toBe(relay.line);
    expect(local.line.close).toHaveBeenCalled(); expect(local.how).toEqual(['slower']);
  } finally { vi.useRealTimers(); }
});

it('a relay that is ready while the local way proves the device proves nothing when that succeeds', async () => {
  const { ways: [relay, local], result } = race();
  local.opening.resolve(); local.secure.resolve(); relay.opening.resolve(); relay.secure.resolve(); await turn();
  local.answer.resolve();
  expect((await result).line).toBe(local.line); await turn();
  expect([relay.proofs, local.proofs]).toEqual([0, 1]); expect(relay.line.close).toHaveBeenCalled();
});

it('ends every way when the caller gives up', async () => {
  const { ways, result, controller } = race();
  ways[0].opening.resolve(); await turn(); controller.abort(new Error('left'));
  await expect(result).rejects.toThrow('left');
  expect(ways[0].line.close).toHaveBeenCalled(); expect(ways.map(w => w.proofs)).toEqual([0, 0]);
});

it('TLS begun with the opening is handed on, and ended if the way was given up meanwhile', async () => {
  const signal = new AbortController(), session = { close: vi.fn() }, end = vi.fn(), carrier = {} as ByteCarrier;
  const line = { carrier, close: vi.fn(), begun: { first: new Uint8Array(1), pins: { spki: new Uint8Array(1) }, engine: {} as never, end } };
  const connect = vi.fn(async (_: ByteCarrier, claim: () => Promise<void>, __?: unknown) => { await claim(); return session; });
  await firstSession([{ open: async () => line }], connect, signal.signal);
  expect(connect.mock.calls[0][2]).toBe(line.begun);
  expect(end).not.toHaveBeenCalled();
  await expect(firstSession([{ open: async () => { signal.abort(new Error('left')); return line; } }], connect, signal.signal)).rejects.toThrow('left');
  expect(connect).toHaveBeenCalledTimes(1);
  expect(end).toHaveBeenCalledTimes(1);
});
