import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SecureEndpointRuntime } from "./secure-endpoint-runtime";
import { LocalBrowserClient, type BrowserBootstrap } from "./local-browser-client";
import { TERMINAL_FIRST_MS } from "./pq/workspace-terminal-transport";

/** The dashboard's question for news over a workspace connection. `heard`: something proven came from this very computer. */
function computer(position: number | null = 0, quiet?: () => Promise<void>, first?: (question: string) => Promise<void>) {
  const boot = { version: 1, protocolVersion: 1, ownerId: "o", bridgeId: "b1", endpoint: {}, relayUserId: "o", userId: "o", hostname: "air", localPort: 1 } as unknown as BrowserBootstrap;
  const asked: { path: string; answer: (cursor: number, events?: unknown[]) => void; fail: (error: Error) => void }[] = []; const old: typeof asked = [];
  let ready = true, epoch = "boot-1";
  const commands: { command: string; answer: (data: unknown) => void; fail: (error: Error) => void }[] = [];
  const link: { open: boolean; heardAt: number; over?: string } = { open: true, heardAt: Date.now() }, said: boolean[] = [];
  const runtime = {
    state: () => ({ status: ready ? "ready" : "offline" }), disconnected: () => { ready = false; }, handshake: vi.fn(async () => { ready = true; }),
    epoch: () => epoch,
    request: (_b: string, _c: string, route: { path: string; kind?: string; command?: string }, _d: unknown, _t: unknown, timeoutMs = 40_000) => route.kind === "command" ? new Promise((resolve, reject) => {
      commands.push({ command: route.command!, fail: reject, answer: data => resolve({ type: "command_response", response: { requestId: "r", success: true, data } }) });
    }) : new Promise((resolve, reject) => {
      const limit = setTimeout(() => reject(new Error("timed out")), timeoutMs);
      (route.path.includes("recent") ? old : asked).push({ path: route.path, answer: (cursor, events = []) => { clearTimeout(limit); link.heardAt = Date.now(); resolve({ cursor, events }); }, fail: error => { clearTimeout(limit); reject(error); } });
    }),
  };
  const client = new LocalBrowserClient({ port: 1, bridgeId: "b1" }, boot, online => { if (said.at(-1) !== online) said.push(online); }, vi.fn(), undefined, runtime as unknown as SecureEndpointRuntime, async () => ({}), link, quiet, first);
  const sub = client.newSubscription("sessions#o"), news = vi.fn(); sub.on("publication", news); sub.subscribe(); client.start();
  const hear = async (ms: number, every = 5000) => { for (let at = 0; at < ms; at += every) { await vi.advanceTimersByTimeAsync(every); link.heardAt = Date.now(); } };
  const ask = (type: "list_sessions" | "get_session_board" | "get_attention_summary") => { const answer = client.command({ type, requestId: "r", payload: {} } as never); answer.catch(() => {}); return answer; };
  // Somebody asks for the sessions as soon as the computer is there, and the answer says where its news begin.
  if (position !== null) { void ask("list_sessions"); void Promise.resolve().then(async () => { while (!commands[0]) await Promise.resolve(); commands[0].answer({ eventPosition: { cursor: position, epoch } }); }); }
  return { client, asked, link, said, news, runtime, hear, old, sub, commands, ask, restart: () => { epoch = "boot-2"; } };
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
it("two connections went silent together: the question goes on to the one that still stood, and from there to the new one, without a word", async () => {
  const c = computer(); c.link.over = "direct"; await vi.advanceTimersByTimeAsync(3000);
  c.asked[0].fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0); expect(c.asked).toHaveLength(2); // the old relay ended, the silent direct one still stands
  c.link.over = "new relay"; c.asked[1].fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0);
  expect(c.asked).toHaveLength(3); expect(c.said).toEqual([true]); expect(c.runtime.handshake).not.toHaveBeenCalled();
  c.asked[2].fail(new Error("refused")); await vi.advanceTimersByTimeAsync(0); expect(c.said).toEqual([true, false]); // the same one twice
  c.client.close();
});
it("a computer that refuses the proof is not asked in circles, whatever connection stands", async () => {
  const c = computer(); c.link.over = "old"; await vi.advanceTimersByTimeAsync(3000);
  c.runtime.handshake.mockImplementation(async () => { c.link.over += "+"; if (c.runtime.handshake.mock.calls.length > 50) await new Promise(() => {}); throw new Error("refused"); }); // each time over another one
  c.runtime.disconnected(); c.link.over = "new"; c.asked[0].fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0);
  expect(c.runtime.handshake.mock.calls.length).toBeLessThanOrEqual(3); expect(c.said).toEqual([true, false]); c.client.close();
  const d = computer(); d.link.over = "old"; await vi.advanceTimersByTimeAsync(3000);
  d.runtime.handshake.mockImplementation(async () => { if (d.runtime.handshake.mock.calls.length > 50) await new Promise(() => {}); throw new Error("refused"); });
  d.runtime.disconnected(); d.link.over = "new"; d.asked[0].fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0);
  expect(d.runtime.handshake).toHaveBeenCalledOnce(); expect(d.said).toEqual([true, false]); d.client.close();
});
it("after news the next end of a connection is again asked over at once", async () => {
  const c = computer(); await vi.advanceTimersByTimeAsync(3000);
  for (let i = 1; i < 5; i++) { c.asked.at(-1)!.fail(new Error("Session closed")); await vi.advanceTimersByTimeAsync(0); c.asked.at(-1)!.answer(i); await vi.advanceTimersByTimeAsync(0); }
  expect(c.asked).toHaveLength(9); expect(c.said).toEqual([true]); c.client.close();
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

const places = (c: ReturnType<typeof computer>) => c.asked.map(q => q.path.split("=")[1]);
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const at = (cursor: number, epoch = "boot-1") => ({ sessions: [], eventPosition: { cursor, epoch } });

it("begins the news where the first list of sessions says, and says online without waiting for it", async () => {
  const c = computer(null); await pass(); expect(c.said).toEqual([true]);
  void c.ask("list_sessions"); await pass(3000); expect(c.asked).toEqual([]);
  c.commands[0].answer(at(812)); await pass(); expect(places(c)).toEqual(["812"]); c.client.close();
});
it("never moves the news forward for a later list", async () => {
  const c = computer(812); await pass(); void c.ask("list_sessions"); await pass(); c.commands[1].answer(at(900));
  // The question is lost with its connection: the next one has to begin at the same place.
  c.asked[0].fail(new Error("Session closed")); await pass(); expect(places(c)).toEqual(["812", "812"]); c.client.close();
});
it("begins with the oldest when nobody asks for the sessions, the list fails, does not come, or says no place", async () => {
  const none = computer(null); await pass(4900); expect(none.asked).toEqual([]); await pass(200); expect(places(none)).toEqual(["0"]); none.client.close();
  const failed = computer(null); await pass(); void failed.ask("list_sessions"); await pass(); failed.commands[0].fail(new Error("refused")); await pass(); expect(places(failed)).toEqual(["0"]); failed.client.close();
  const late = computer(null); await pass(); void late.ask("list_sessions"); await pass(19_900); expect(late.asked).toEqual([]); await pass(200); expect(places(late)).toEqual(["0"]);
  late.commands[0].answer(at(812)); late.asked[0].answer(5); await pass(); expect(places(late)).toEqual(["0", "5"]); late.client.close();
  for (const data of [{ sessions: [] }, { eventPosition: { cursor: -1, epoch: "boot-1" } }, { eventPosition: { cursor: "7", epoch: "boot-1" } }, at(812, "boot-0"), { eventPosition: { cursor: 812 } }]) {
    const old = computer(null); await pass(); void old.ask("list_sessions"); await pass(); old.commands[0].answer(data); await pass(); expect(places(old)).toEqual(["0"]); old.client.close();
  }
});
it("waits longer for the list while anything comes from the computer, but not longer than the question lasts", async () => {
  const slow = computer(null); await pass(); void slow.ask("list_sessions"); await slow.hear(35_000, 1000); expect(slow.asked).toEqual([]);
  slow.commands[0].answer(at(812)); await pass(); expect(places(slow)).toEqual(["812"]); slow.client.close();
  const never = computer(null); await pass(); void never.ask("list_sessions"); await never.hear(39_000, 1000); expect(never.asked).toEqual([]); await never.hear(2000, 1000); expect(places(never)).toEqual(["0"]); never.client.close();
  const ends = computer(null); await pass(); void ends.ask("list_sessions"); await ends.hear(10_000, 1000); await pass(19_000); expect(ends.asked).toEqual([]); await pass(1100); expect(places(ends)).toEqual(["0"]); ends.client.close();
});
it("reads the plan and the open questions only once the place of the news is known", async () => {
  const c = computer(null); await pass();
  for (const read of ["get_session_board", "get_attention_summary"] as const) void c.ask(read);
  void c.ask("list_sessions"); await pass(); expect(c.commands.map(q => q.command)).toEqual(["list_sessions"]);
  c.commands[0].answer(at(812)); await pass(); expect(c.commands.map(q => q.command)).toEqual(["list_sessions", "get_session_board", "get_attention_summary"]);
  void c.ask("get_session_board"); await pass(); expect(c.commands).toHaveLength(4); c.client.close();
});
it("drops the place when ftown has restarted there, asks for the lists again and begins where the new one says", async () => {
  const c = computer(812); await pass(); const again = vi.fn(); c.sub.on("subscribed", again);
  c.restart(); c.asked[0].fail(new Error("Session closed")); await pass();
  expect(again).toHaveBeenCalledOnce(); expect(places(c)).toEqual(["812"]);
  void c.ask("list_sessions"); await pass(); c.commands[1].answer(at(3, "boot-2")); await pass(); expect(places(c)).toEqual(["812", "3"]); c.client.close();
});
it("keeps the place over a gap", async () => {
  const c = computer(812); await pass(); c.link.open = false; c.asked[0].fail(new Error("Session closed")); await pass(2100);
  c.link.open = true; expect(places(c)).toEqual(["812", "812"]); c.client.close();
});
it("ends a wait for the place with the connection", async () => {
  const c = computer(null); await pass(); const board = c.ask("get_session_board"); c.client.close(); await pass();
  await expect(board).rejects.toThrow(); expect(c.asked).toEqual([]);
});

it("asks once for older news when the line is quiet, apart from the running ones, and marks them", async () => {
  let quiet!: () => void; const c = computer(812, () => new Promise(done => { quiet = done; })); const events = c.client.newSubscription("events:s#o"), heard = vi.fn(); events.on("publication", heard); events.subscribe();
  await pass(10_000); expect(places(c)).toEqual(["812"]); expect(c.old).toEqual([]);
  quiet(); await pass(); expect(c.old.map(q => q.path)).toEqual(["/api/browser/events?after=792&recent=1"]);
  // A computer that does not know the question gives everything after that place, other kinds and new ones too.
  c.old[0].answer(815, [{ channel: "sessions#o", cursor: 800, data: { n: 0 } }, { channel: "events:s#o", cursor: 801, data: { n: 1 } }, { channel: "events:s#o", cursor: 814, data: { n: 2 } }]); await pass(60_000);
  expect(heard.mock.calls).toEqual([[expect.objectContaining({ data: { n: 1 }, past: true })]]); expect(c.news).not.toHaveBeenCalled();
  expect(places(c)).toEqual(["812"]); expect(c.old).toHaveLength(1); c.client.close();
});
it("asks for no older news when it began with the oldest, and never before the first of them", async () => {
  const all = computer(0); await pass(30_000); expect(all.old).toEqual([]); all.client.close();
  const few = computer(5); await pass(); expect(few.old[0].path).toContain("after=0&"); few.client.close();
});
it("tries again when the connection changes, three times at most, and not after a restart there", async () => {
  const c = computer(812); await pass(); for (let i = 0; i < 3; i++) { expect(c.old).toHaveLength(i + 1); c.old[i].fail(new Error("Session closed")); await pass(5000); } await pass(60_000); expect(c.old).toHaveLength(3); c.client.close();
  const d = computer(812); await pass(); d.old[0].fail(new Error("Session closed")); d.restart(); d.asked[0].fail(new Error("Session closed")); await pass(5000); expect(d.old).toHaveLength(1); d.client.close();
});

it("a list that waits for the terminal still says where the news begin, and what the page asks by itself waits with it", async () => {
  let go!: () => void; const terminal = new Promise<void>(done => { go = done; }), questions: string[] = [];
  const c = computer(null, undefined, question => { questions.push(question); return terminal; });
  void c.ask("list_sessions"); void c.ask("get_attention_summary");
  for (const type of ["get_direct_address", "get_bridge_update", "bridge_exec", "list_projects"]) void c.ask(type as "list_sessions");
  void c.ask("get_session_history" as "list_sessions"); // somebody asked for that
  await vi.advanceTimersByTimeAsync(TERMINAL_FIRST_MS);
  expect(c.commands.map(sent => sent.command)).toEqual(["get_session_history"]); expect(c.asked).toEqual([]);
  expect(questions).toEqual(["list", "seen", "unseen", "unseen", "unseen", "seen"]);
  go(); await vi.advanceTimersByTimeAsync(0);
  // The summary still follows the start of the news.
  expect(c.commands.slice(1).map(sent => sent.command).sort()).toEqual(["bridge_exec", "get_bridge_update", "get_direct_address", "list_projects", "list_sessions"]);
  c.commands.find(sent => sent.command === "list_sessions")!.answer({ eventPosition: { cursor: 42, epoch: "boot-1" } }); await vi.advanceTimersByTimeAsync(0);
  expect(c.asked[0].path).toContain("after=42"); expect(c.commands.at(-1)!.command).toBe("get_attention_summary"); c.client.close();
});

it("a terminal picked while the list is on its way goes before the summary too", async () => {
  let picked = false, go!: () => void; const terminal = new Promise<void>(done => { go = done; });
  const c = computer(null, undefined, async () => { if (picked) await terminal; });
  void c.ask("list_sessions"); void c.ask("get_attention_summary"); await vi.advanceTimersByTimeAsync(0);
  picked = true; c.commands[0].answer({ eventPosition: { cursor: 42, epoch: "boot-1" } }); await vi.advanceTimersByTimeAsync(0);
  expect(c.commands.map(sent => sent.command)).toEqual(["list_sessions"]); expect(c.asked[0].path).toContain("after=42"); // the news do not wait
  go(); await vi.advanceTimersByTimeAsync(0); expect(c.commands.at(-1)!.command).toBe("get_attention_summary"); c.client.close();
});
