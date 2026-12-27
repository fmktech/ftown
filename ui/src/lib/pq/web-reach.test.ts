// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { brokerFetch, BrokerCooldownError, resetBrokerGates } from '../../../../bridge/src/workspace/pq/broker-gate';
import { askWeb, onWebBack, onWebReach, suspectOutage, TROUBLE_MS, WEB_AGAIN_MS, WEB_SPREAD_MS, webSilent, webTrouble } from './web-reach';

const answers = vi.fn<typeof fetch>(), told = vi.fn(), back = vi.fn();
let stop = () => {}, hidden: ReturnType<typeof vi.spyOn>;
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('fetch', answers); { const stops = [onWebReach(told), onWebBack(back)]; stop = () => stops.forEach(end => end()); } resetBrokerGates(); hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false) as never; });
afterEach(async () => { answers.mockResolvedValue(new Response()); await vi.advanceTimersByTimeAsync(WEB_AGAIN_MS); await askWeb(); await vi.advanceTimersByTimeAsync(120_000); stop(); back.mockReset(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); answers.mockReset(); told.mockReset(); });

it('asks only when told to, and then every 15 s until the address answers again', async () => {
  await vi.advanceTimersByTimeAsync(120_000); expect(answers).not.toHaveBeenCalled();
  answers.mockRejectedValue(new TypeError('Failed to fetch'));
  await askWeb(); expect(webSilent()).toBe(true);
  await vi.advanceTimersByTimeAsync(3 * WEB_AGAIN_MS); expect(answers).toHaveBeenCalledTimes(4);
  // Any answer counts, also an error of the server: the way there is open.
  answers.mockResolvedValue(new Response(null, { status: 503 }));
  await vi.advanceTimersByTimeAsync(WEB_AGAIN_MS); expect(webSilent()).toBe(false);
  // But it goes on until the answer is a good one.
  await vi.advanceTimersByTimeAsync(WEB_AGAIN_MS); expect(answers).toHaveBeenCalledTimes(6);
  answers.mockResolvedValue(new Response());
  await vi.advanceTimersByTimeAsync(120_000); expect(answers).toHaveBeenCalledTimes(7);
  expect(told).toHaveBeenCalledTimes(2);
});

it('asks nothing while nobody looks at the page', async () => {
  answers.mockRejectedValue(new TypeError('Failed to fetch')); await askWeb();
  hidden.mockReturnValue(true as never); await vi.advanceTimersByTimeAsync(120_000); expect(answers).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false as never); await vi.advanceTimersByTimeAsync(WEB_AGAIN_MS); expect(answers).toHaveBeenCalledTimes(2);
});

const url = `${location.origin}/api`, late = async () => { throw Object.assign(new Error('late'), { name: 'TimeoutError' }); }, well = async () => new Response();
/** A long outage: the pause towards the relay server has grown to minutes. */
async function longPause(fetcher: () => Promise<Response> = late) {
  for (let n = 0; n < 7; n++) {
    await brokerFetch(url, {}, fetcher).catch(() => {});
    const until = await brokerFetch(url, {}, well).then(() => 0, (error: BrokerCooldownError) => error.retryAt);
    if (n < 6) await vi.advanceTimersByTimeAsync(until - Date.now());
  }
}
const paused = () => brokerFetch(url, {}, well).then(() => false, error => error instanceof BrokerCooldownError);

it('tells that the internet is back once, a little spread, and the pause of the relay server is over then', async () => {
  answers.mockRejectedValue(new TypeError('Failed to fetch')); await askWeb();
  await longPause(); expect(await paused()).toBe(true); expect(back).not.toHaveBeenCalled();
  vi.spyOn(Math, 'random').mockReturnValue(0.5); answers.mockResolvedValue(new Response(null, { status: 200 }));
  await askWeb(); expect(webSilent()).toBe(false);
  await vi.advanceTimersByTimeAsync(WEB_SPREAD_MS / 2 - 1); expect(back).not.toHaveBeenCalled(); expect(await paused()).toBe(true);
  await vi.advanceTimersByTimeAsync(1); expect(back).toHaveBeenCalledOnce(); expect(await paused()).toBe(false);
});

it('an error of the server lets the page go on, but the pause ends only with a good answer', async () => {
  answers.mockRejectedValue(new TypeError('Failed to fetch')); await askWeb(); await longPause();
  answers.mockResolvedValue(new Response(null, { status: 503 })); await askWeb();
  await vi.advanceTimersByTimeAsync(WEB_SPREAD_MS); expect(back).toHaveBeenCalledOnce(); expect(await paused()).toBe(true);
  answers.mockResolvedValue(new Response()); await vi.advanceTimersByTimeAsync(WEB_AGAIN_MS + WEB_SPREAD_MS);
  expect(back).toHaveBeenCalledTimes(2); expect(await paused()).toBe(false);
});

it('says nothing when the internet is gone again within the spread', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.9);
  answers.mockRejectedValue(new TypeError('Failed to fetch')); await askWeb();
  answers.mockResolvedValue(new Response()); await askWeb();
  answers.mockRejectedValue(new TypeError('Failed to fetch')); await askWeb();
  await vi.advanceTimersByTimeAsync(WEB_SPREAD_MS); expect(back).not.toHaveBeenCalled();
});

it('a line that comes and goes ends one pause a minute, and the last return is not forgotten', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const outage = async () => { answers.mockRejectedValue(new TypeError('Failed to fetch')); await askWeb(); };
  const good = async () => { answers.mockResolvedValue(new Response()); await askWeb(); await vi.advanceTimersByTimeAsync(0); };
  await outage(); await longPause(); await good(); expect(back).toHaveBeenCalledTimes(1);
  await outage(); await brokerFetch(url, {}, late).catch(() => {}); // the first request fails too: the long pause again
  await vi.advanceTimersByTimeAsync(20_000); await good(); expect(back).toHaveBeenCalledTimes(1); expect(await paused()).toBe(true);
  await vi.advanceTimersByTimeAsync(41_000); expect(back).toHaveBeenCalledTimes(2); expect(await paused()).toBe(false);
});

it('hints lead to a look, at most every 15 s', async () => {
  await vi.advanceTimersByTimeAsync(WEB_AGAIN_MS); answers.mockResolvedValue(new Response());
  for (let n = 0; n < 5; n++) suspectOutage();
  await vi.advanceTimersByTimeAsync(0); expect(answers).toHaveBeenCalledTimes(1);
  suspectOutage(); suspectOutage(); await vi.advanceTimersByTimeAsync(WEB_AGAIN_MS - 1); expect(answers).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1); expect(answers).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(120_000); expect(answers).toHaveBeenCalledTimes(2);
});

it('a sign of an outage counts for ten minutes after it, and for as long as the outage lasts', async () => {
  vi.setSystemTime(Date.now() + 86_400_000); // the tests before had outages of their own
  answers.mockResolvedValue(new Response()); expect(webTrouble()).toBe(false);
  suspectOutage(); expect(webTrouble()).toBe(true);
  await vi.advanceTimersByTimeAsync(TROUBLE_MS - 1); expect(webTrouble()).toBe(true); await vi.advanceTimersByTimeAsync(1); expect(webTrouble()).toBe(false);
  answers.mockRejectedValue(new TypeError('Failed to fetch')); await askWeb(); await vi.advanceTimersByTimeAsync(3 * TROUBLE_MS); expect(webTrouble()).toBe(true);
});
