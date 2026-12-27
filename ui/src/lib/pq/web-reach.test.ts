// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { askWeb, onWebReach, WEB_AGAIN_MS, webSilent } from './web-reach';

const answers = vi.fn<typeof fetch>(), told = vi.fn();
let stop = () => {}, hidden: ReturnType<typeof vi.spyOn>;
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('fetch', answers); stop = onWebReach(told); hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false) as never; });
afterEach(async () => { answers.mockResolvedValue(new Response()); await askWeb(); stop(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); answers.mockReset(); told.mockReset(); });

it('asks only when told to, and then every 15 s until the address answers again', async () => {
  await vi.advanceTimersByTimeAsync(120_000); expect(answers).not.toHaveBeenCalled();
  answers.mockRejectedValue(new TypeError('Failed to fetch'));
  await askWeb(); expect(webSilent()).toBe(true);
  await vi.advanceTimersByTimeAsync(3 * WEB_AGAIN_MS); expect(answers).toHaveBeenCalledTimes(4);
  // Any answer counts, also an error of the server: the way there is open.
  answers.mockResolvedValue(new Response(null, { status: 503 }));
  await vi.advanceTimersByTimeAsync(WEB_AGAIN_MS); expect(webSilent()).toBe(false);
  await vi.advanceTimersByTimeAsync(120_000); expect(answers).toHaveBeenCalledTimes(5);
  expect(told).toHaveBeenCalledTimes(2);
});

it('asks nothing while nobody looks at the page', async () => {
  answers.mockRejectedValue(new TypeError('Failed to fetch')); await askWeb();
  hidden.mockReturnValue(true as never); await vi.advanceTimersByTimeAsync(120_000); expect(answers).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false as never); await vi.advanceTimersByTimeAsync(WEB_AGAIN_MS); expect(answers).toHaveBeenCalledTimes(2);
});
