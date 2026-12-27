import { expect, it, vi } from 'vitest';
import type { ByteCarrier } from '../../../../bridge/src/workspace/pq/carrier';
import { firstSession, type Way } from './first-session';

const later = <T,>() => { let resolve!: (value: T) => void, reject!: (error: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function way() {
  const opening = later<void>(), secure = later<void>(), answer = later<void>(), how: string[] = [];
  const carrier = { close: vi.fn(() => secure.reject(new Error('closed'))) } as unknown as ByteCarrier;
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
    await own.secure.promise; claim(); own.proofs++; await own.answer.promise;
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

it('the error of the usual way is told when none stands, and that of the winner when it is refused', async () => {
  const none = race();
  none.ways[1].opening.reject(new Error('local')); await turn(); none.ways[0].opening.reject(new Error('relay'));
  await expect(none.result).rejects.toThrow('relay');
  const refused = race();
  refused.ways[1].opening.resolve(); refused.ways[1].secure.resolve(); await turn(); refused.ways[1].answer.reject(new Error('refused: unknown'));
  await expect(refused.result).rejects.toThrow('refused: unknown');
  expect(refused.ways[1].how).toEqual(['refused']);
});

it('ends every way when the caller gives up', async () => {
  const { ways, result, controller } = race();
  ways[0].opening.resolve(); await turn(); controller.abort(new Error('left'));
  await expect(result).rejects.toThrow('left');
  expect(ways[0].line.close).toHaveBeenCalled(); expect(ways.map(w => w.proofs)).toEqual([0, 0]);
});
