// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadPageWasm, SILENT_MS, STALLED_MS, WasmLoadError } from "./wasm";
import { loadFtownTls } from "../../../wasm/ftown-tls/ftown-tls.web.mjs";

vi.mock("../../../wasm/ftown-tls/ftown-tls.web.mjs", () => ({ loadFtownTls: vi.fn(async (bytes: Uint8Array) => ({ size: bytes.length })) }));
beforeEach(() => { vi.useFakeTimers(); vi.mocked(loadFtownTls).mockClear(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** A file in `parts` pieces, one each `everyMs`; after `stops` of them the line is silent. As in a browser, an abort ends the reading. */
function line(parts: number, everyMs: number, stops = Infinity, firstMs = everyMs) {
  const requests: AbortSignal[] = [];
  vi.stubGlobal("fetch", vi.fn((_url: string, { signal }: { signal: AbortSignal }) => {
    requests.push(signal);
    const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    aborted.catch(() => {});
    if (!stops) return aborted;
    let sent = 0;
    const read = () => sent === parts ? Promise.resolve({ done: true }) : sent === stops ? aborted
      : Promise.race([aborted, new Promise(resolve => setTimeout(() => { sent++; resolve({ done: false, value: new Uint8Array(1_000).fill(sent) }); }, sent ? everyMs : firstMs))]);
    return Promise.resolve({ ok: true, status: 200, body: { getReader: () => ({ read }) } });
  }));
  return requests;
}
const later = async (ms: number, url: string) => {
  const seen: { how?: unknown } = {};
  loadPageWasm(url).then(value => { seen.how = value; }, error => { seen.how = error; });
  await vi.advanceTimersByTimeAsync(ms);
  return seen.how;
};

it("a slow file is waited for as long as something arrives", async () => {
  line(20, SILENT_MS - 1_000);
  expect(await later(20 * SILENT_MS, "/slow.wasm")).toEqual({ size: 20_000 });
  const bytes = vi.mocked(loadFtownTls).mock.calls[0][0] as Uint8Array;
  expect([bytes[0], bytes[999], bytes[1_000], bytes[19_999]]).toEqual([1, 1, 2, 20]);
});

it("a line that stands still for a while in the middle is waited for", async () => {
  line(4, STALLED_MS - 1_000, Infinity, 100);
  expect(await later(4 * STALLED_MS, "/stands.wasm")).toEqual({ size: 4_000 });
});

it.each([["never answers", 0, SILENT_MS], ["stops in the middle", 3, STALLED_MS]])("a request that %s ends, and the next one begins anew", async (_how, stops, limit) => {
  const requests = line(5, 100, stops);
  const url = `/silent-${stops}.wasm`;
  expect(await later(limit - 100, url)).toBeUndefined();
  expect(await later(1_000, url)).toBeInstanceOf(WasmLoadError); // still the same request
  expect(requests).toHaveLength(1); expect(requests[0].aborted).toBe(true);
  line(5, 100);
  expect(await later(1_000, url)).toEqual({ size: 5_000 });
});
