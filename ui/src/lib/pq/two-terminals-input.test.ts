import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalDataHandlers, TerminalTransportApi } from "../direct-transport/contract";
import { WorkspaceTerminalTransport } from "./workspace-terminal-transport";

/* Two terminals on the page at once, with the real transport: what is typed for one agent reaches that agent, once and in order, or nobody. */

function connection() {
  const handlers = new Map<string, TerminalDataHandlers>(), sent: Record<string, string> = {};
  const api = { subscribeTerminal: (id: string, _bridge: string, own: TerminalDataHandlers) => { handlers.set(id, own); return () => { handlers.delete(id); }; }, sendInput: (id: string, data: string) => { sent[id] = (sent[id] ?? "") + data; }, sendResize() {}, dispose: vi.fn(),
    getMode: () => "local" as const, getFallbackReason: () => null, onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {}, getDirectlyReachableBridgeIds: () => ["b"], onDirectCommandBridgesChange: () => () => {}, outputSettled: async () => true } satisfies TerminalTransportApi;
  return { api, sent, screen: (id: string, text: string) => handlers.get(id)!.onScreen(text) };
}
let router: WorkspaceTerminalTransport;
/** One terminal of the page, which draws at once. */
function terminal(id: string, bridge = "b") {
  let text: string | null = null;
  const hide = router.showTerminal(id, bridge, { screen: () => text, drawn: done => done(), heldInput() {}, unsent() {} });
  const cancel = router.subscribeTerminal(id, bridge, { onScreen: data => { text = data; }, onOutput: data => { text = (text ?? "") + data; }, onInputEvent() {} });
  return () => { cancel(); hide(); };
}
const connect = (...ids: string[]) => { const line = connection(); router.add("b", line.api); for (const id of ids) line.screen(id, "$ "); return line; };
beforeEach(() => { vi.useFakeTimers(); router = new WorkspaceTerminalTransport(); });
afterEach(() => { router.dispose(); vi.useRealTimers(); });

it("typed in turn, also while there is no line: each letter once, in order, at its own agent", () => {
  terminal("fig"); terminal("plum"); const first = connect("fig", "plum");
  router.sendInput("fig", "a"); router.sendInput("plum", "1"); expect([router.inputWaits("fig"), router.inputWaits("plum")]).toEqual([false, false]);
  router.remove("b"); for (const key of "bcd") { router.sendInput("fig", key); router.sendInput("plum", String(key.charCodeAt(0) - 96)); }
  expect([router.inputWaits("fig"), router.inputWaits("plum")]).toEqual([true, true]);
  const next = connect("fig"); expect(next.sent).toEqual({ fig: "bcd" }); expect([router.inputWaits("fig"), router.inputWaits("plum")]).toEqual([false, true]);
  next.screen("plum", "$ "); expect(next.sent).toEqual({ fig: "bcd", plum: "234" }); expect(router.inputWaits("plum")).toBe(false); expect(first.sent).toEqual({ fig: "a", plum: "1" });
});
it("what waits for the right agent is given up with its terminal and never reaches the one that takes its place", () => {
  terminal("fig"); const close = terminal("plum"); connect("fig", "plum"); router.remove("b"); router.sendInput("plum", "rm"); router.sendInput("fig", "ls");
  close(); terminal("pear"); expect(router.inputWaits("pear")).toBe(false); const next = connect("fig", "pear");
  expect(next.sent).toEqual({ fig: "ls" }); router.sendInput("pear", "x"); expect(next.sent).toEqual({ fig: "ls", pear: "x" });
});
it("a question about waiting text for an agent without a terminal is answered with no", () => {
  terminal("fig"); connect("fig"); expect(router.inputWaits("plum")).toBe(false); router.sendInput("fig", "a"); expect(router.inputWaits("fig")).toBe(false);
});
it("text the person has to look at first waits, although the line stands", () => {
  terminal("fig"); connect("fig"); router.remove("b"); router.sendInput("fig", "y"); const next = connection(); router.add("b", next.api); next.screen("fig", "Delete all? ");
  expect(next.sent).toEqual({}); expect(router.inputWaits("fig")).toBe(true); router.sendHeld("fig"); expect(next.sent).toEqual({ fig: "y" }); expect(router.inputWaits("fig")).toBe(false);
});
it("says that a terminal is opening until every one of a connected computer has its screen", () => {
  terminal("fig"); expect(router.isOpening()).toBe(false); const line = connect(); expect(router.isOpening()).toBe(true); line.screen("fig", "$ "); expect(router.isOpening()).toBe(false);
  terminal("plum"); expect(router.isOpening()).toBe(true); line.screen("plum", "$ "); expect(router.isOpening()).toBe(false);
  terminal("away", "other"); expect(router.isOpening()).toBe(false);
});
