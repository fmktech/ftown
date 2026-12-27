import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SecureEndpointRuntime } from "./secure-endpoint-runtime";
import { LocalBrowserClient, type BrowserBootstrap } from "./local-browser-client";

/** The dashboard's question for news over a workspace connection. `heard`: something proven came from this very computer. */
function computer() {
  const boot = { version: 1, protocolVersion: 1, ownerId: "o", bridgeId: "b1", endpoint: {}, relayUserId: "o", userId: "o", hostname: "air", localPort: 1 } as unknown as BrowserBootstrap;
  const asked: { path: string; answer: (cursor: number, events?: unknown[]) => void; fail: (error: Error) => void }[] = []; let ready = true;
  const link = { open: true, heardAt: Date.now() }, said: boolean[] = [];
  const runtime = {
    state: () => ({ status: ready ? "ready" : "offline" }), disconnected: () => { ready = false; }, handshake: vi.fn(async () => { ready = true; }),
    request: (_b: string, _c: string, route: { path: string }, _d: unknown, _t: unknown, timeoutMs = 40_000) => new Promise((resolve, reject) => {
      const limit = setTimeout(() => reject(new Error("timed out")), timeoutMs);
      asked.push({ path: route.path, answer: (cursor, events = []) => { clearTimeout(limit); link.heardAt = Date.now(); resolve({ cursor, events }); }, fail: error => { clearTimeout(limit); reject(error); } });
    }),
  };
  const client = new LocalBrowserClient({ port: 1, bridgeId: "b1" }, boot, online => { if (said.at(-1) !== online) said.push(online); }, vi.fn(), undefined, runtime as unknown as SecureEndpointRuntime, async () => ({}), link);
  const sub = client.newSubscription("sessions#o"), news = vi.fn(); sub.on("publication", news); sub.subscribe(); client.start();
  const hear = async (ms: number, every = 5000) => { for (let at = 0; at < ms; at += every) { await vi.advanceTimersByTimeAsync(every); link.heardAt = Date.now(); } };
  return { client, asked, link, said, news, runtime, hear };
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("is asked again and again while it is answered", async () => {
  const c = computer(); await vi.advanceTimersByTimeAsync(0);
  for (let i = 1; i < 6; i++) { await vi.advanceTimersByTimeAsync(20_000); c.asked.at(-1)!.answer(i); await vi.advanceTimersByTimeAsync(0); }
  expect(c.asked.map(q => q.path.split("=")[1])).toEqual(["0", "1", "2", "3", "4", "5"]); expect(c.said).toEqual([true]); c.client.close();
});
it.each([45_000, 85_000])("news that need %i ms to come down arrive, are asked for once, and nobody says the computer is away", async ms => {
  const c = computer(); await c.hear(ms); expect(c.asked).toHaveLength(1);
  c.asked[0].answer(7, [{ channel: "sessions#o", data: { n: 1 } }]); await vi.advanceTimersByTimeAsync(0);
  expect(c.news).toHaveBeenCalledOnce(); expect(c.said).toEqual([true]); expect(c.asked).toHaveLength(2); c.client.close();
});
it("says it after 30 s in which nothing at all came from the computer", async () => {
  const c = computer(); await vi.advanceTimersByTimeAsync(29_900); expect(c.said).toEqual([true]); await vi.advanceTimersByTimeAsync(200); expect(c.said).toEqual([true, false]); c.client.close();
});
it("counts the 30 s from the last thing heard", async () => {
  const c = computer(); await c.hear(40_000); await vi.advanceTimersByTimeAsync(29_000); expect(c.said).toEqual([true]); await vi.advanceTimersByTimeAsync(1500); expect(c.said).toEqual([true, false]); c.client.close();
});
it("says it after 90 s when only the news hang, waits on, and takes it back when they come", async () => {
  const c = computer(); await c.hear(89_000, 1000); expect(c.said).toEqual([true]); await c.hear(2000, 1000); expect(c.said).toEqual([true, false]); await c.hear(9000, 1000); expect(c.asked).toHaveLength(1);
  c.asked[0].answer(3); await vi.advanceTimersByTimeAsync(0); expect(c.said).toEqual([true, false, true]); expect(c.runtime.handshake).not.toHaveBeenCalled(); c.client.close();
});
it("asks anew after 110 s, and says online only when the computer has proven itself", async () => {
  const c = computer(); await c.hear(109_000, 1000); expect(c.asked).toHaveLength(1); let prove!: () => void; c.runtime.handshake.mockImplementationOnce(() => new Promise(done => { prove = () => done(undefined); }));
  await c.hear(5000, 1000); expect(c.said).toEqual([true, false]); expect(c.asked).toHaveLength(1); prove(); await vi.advanceTimersByTimeAsync(0); expect(c.asked).toHaveLength(2); c.client.close();
});
it("asks at once over the next connection when the one it was asked on ends, with the same place and without a word", async () => {
  const c = computer(); await vi.advanceTimersByTimeAsync(3000); c.asked[0].fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0);
  expect(c.asked.map(q => q.path.split("=")[1])).toEqual(["0", "0"]); expect(c.said).toEqual([true]); expect(c.runtime.handshake).not.toHaveBeenCalled(); c.client.close();
});
it("says it when the connection ends and there is no other, and when the next one ends at once too", async () => {
  const c = computer(); await vi.advanceTimersByTimeAsync(3000); c.link.open = false; c.asked[0].fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0); expect(c.said).toEqual([true, false]); c.client.close();
  const d = computer(); await vi.advanceTimersByTimeAsync(3000); d.asked[0].fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0); d.asked[1].fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0); expect(d.said).toEqual([true, false]); expect(d.asked).toHaveLength(2); d.client.close();
});
it("asks anew only once until news arrive, also when each failure takes some seconds", async () => {
  const c = computer(); await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 2; i++) { await vi.advanceTimersByTimeAsync(2500); c.asked.at(-1)!.fail(new Error("refused")); await vi.advanceTimersByTimeAsync(0); }
  expect(c.said).toEqual([true, false]); expect(c.asked).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(2000); expect(c.runtime.handshake).toHaveBeenCalledOnce(); expect(c.asked).toHaveLength(3);
  // News: the next end of a connection is again no reason to say anything.
  c.asked[2].answer(1); await vi.advanceTimersByTimeAsync(0); const before = c.said.length;
  c.asked[3].fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0); expect(c.asked).toHaveLength(5); expect(c.said).toHaveLength(before); c.client.close();
});
it("does not take the time a page slept for silence of the computer", async () => {
  const c = computer(); await vi.advanceTimersByTimeAsync(10_000);
  vi.setSystemTime(Date.now() + 600_000); await vi.advanceTimersByTimeAsync(25_000); expect(c.said).toEqual([true]);
  await vi.advanceTimersByTimeAsync(30_000); expect(c.said).toEqual([true, false]); c.client.close();
});
