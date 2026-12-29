import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeldInputView, TerminalDataHandlers, TerminalInputEvent, TerminalTransportApi } from "../direct-transport/contract";
import { FORGET_MS, HOLD_MS } from "./held-input";
import { HANDOVER_MS, RUN_MS, TERMINAL_FIRST_MS, WorkspaceTerminalTransport } from "./workspace-terminal-transport";

/** The computer's end: what it sends reaches the page through `handlers`. */
function connection() {
  let handlers!: TerminalDataHandlers;
  const settled: Array<(value: boolean) => void> = [], sent: string[] = [];
  const api = {
    subscribeTerminal: (_id: string, _bridge: string, h: TerminalDataHandlers) => { handlers = h; return () => {}; },
    sendInput: (_id: string, data: string) => { sent.push(data); }, sendResize() {}, dispose: vi.fn(),
    getMode: () => "local" as const, getFallbackReason: () => null, onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {},
    getDirectlyReachableBridgeIds: () => ["b"], onDirectCommandBridgesChange: () => () => {},
    outputSettled: () => new Promise<boolean>(resolve => { settled.push(resolve); }),
  } satisfies TerminalTransportApi;
  return { api, sent, settled, get handlers() { return handlers; } };
}
/** The page's end: draws only when told to, as xterm draws later than it is written to. */
function page(router: WorkspaceTerminalTransport) {
  let drawnText: string | null = null, waiting: Array<() => void> = [];
  const views: (HeldInputView | null)[] = [], events: TerminalInputEvent[] = [];
  const draw = () => { for (const step of waiting.splice(0)) step(); };
  const hide = router.showTerminal("s", "b", { screen: () => drawnText, drawn: done => { waiting.push(done); }, heldInput: view => { views.push(view); }, unsent: notice => { events.push(notice ?? "unsent"); } });
  const cancel = router.subscribeTerminal("s", "b", {
    onScreen: data => { waiting.push(() => { drawnText = data; }); }, onOutput: data => { waiting.push(() => { drawnText = (drawnText ?? "") + data; }); }, onInputEvent: event => { events.push(event); } });
  return { views, events, draw, close() { cancel(); hide(); }, get view() { return views.at(-1); } };
}
let router: WorkspaceTerminalTransport, first: ReturnType<typeof connection>, term: ReturnType<typeof page>;
beforeEach(() => {
  vi.useFakeTimers();
  router = new WorkspaceTerminalTransport(); first = connection(); term = page(router);
  router.add("b", first.api); first.handlers.onScreen("question 1"); term.draw();
});
afterEach(() => { router.dispose(); vi.useRealTimers(); });
const type = (...keys: string[]) => { for (const key of keys) router.sendInput("s", key); };
const reconnect = (screen: string) => { const next = connection(); router.add("b", next.api); next.handlers.onScreen(screen); return next; };

it("sends keys straight on while the connection works", () => {
  type("a"); expect(first.sent).toEqual(["a"]); expect(term.view).toBeNull();
});

it("holds keys while nothing is connected and sends them, before newer ones, once the same screen is drawn", () => {
  router.remove("b"); type("l", "s");
  expect(term.view).toMatchObject({ state: "holding", characters: 2 });
  const next = reconnect("question 1"); type("\r");
  expect(next.sent).toEqual([]);
  term.draw(); type("x");
  expect(next.sent).toEqual(["l", "s", "\r", "x"]);
  expect(first.sent).toEqual([]); expect(term.events).not.toContain("unsent");
});

it("sends nothing to a changed question until the person says so", () => {
  router.remove("b"); type("\r"); const next = reconnect("question 2"); term.draw();
  expect(next.sent).toEqual([]); expect(router.heldText("s")).toBe("\r");
  router.sendHeld("s"); expect(next.sent).toEqual(["\r"]);
});

it("does not send what waits while nothing is connected", () => {
  router.remove("b"); type("a"); vi.advanceTimersByTime(HOLD_MS); router.sendHeld("s");
  expect(term.view).toEqual({ state: "waiting", characters: 1, canSend: false });
});

it("goes on over the same connection only after its waiting output is drawn", async () => {
  router.setSilent("b", true); type("y"); expect(first.sent).toEqual([]);
  router.setSilent("b", false); await vi.advanceTimersByTimeAsync(0);
  expect(first.sent).toEqual([]);
  first.settled[0](true); await vi.advanceTimersByTimeAsync(0); term.draw();
  expect(first.sent).toEqual(["y"]);
});

it("does not answer a question that changed on the same connection", async () => {
  router.setSilent("b", true); type("y"); router.setSilent("b", false);
  first.handlers.onOutput(", now another one"); first.settled[0](true); await vi.advanceTimersByTimeAsync(0); term.draw();
  expect(first.sent).toEqual([]); expect(term.view?.state).toBe("waiting");
});

it("keeps holding when the connection is silent again before the answer", async () => {
  router.setSilent("b", true); type("y"); router.setSilent("b", false); router.setSilent("b", true);
  first.settled[0](true); await vi.advanceTimersByTimeAsync(0); term.draw(); type("z");
  expect(first.sent).toEqual([]); expect(term.view).toMatchObject({ state: "holding", characters: 2 });
});

it("leaves it to the person when the terminal does not answer, and takes new keys", async () => {
  router.setSilent("b", true); type("y"); router.setSilent("b", false); first.settled[0](false); await vi.advanceTimersByTimeAsync(0); term.draw();
  expect(term.view?.state).toBe("waiting"); later(RUN_MS + 1); type("z"); expect(first.sent).toEqual(["z"]);
});

it("keeps what is typed after a loss apart from what was typed before it, and sends neither by itself", () => {
  router.setSilent("b", true); type("a"); first.handlers.onInputEvent?.("lost"); router.remove("b"); type("b", "c");
  expect(router.heldText("s")).toBe("a"); expect(term.events).toEqual(["lost"]);
  const next = reconnect("question 1"); term.draw();
  expect(next.sent).toEqual([]); expect(term.view).toEqual({ state: "waiting", characters: 1, later: 2, canSend: true });
  router.sendHeld("s"); expect(next.sent).toEqual(["a"]);
  router.discardHeld("s"); expect(term.view).toBeNull(); type("d"); expect(next.sent).toEqual(["a", "d"]);
});

it("does not join a waiting beginning with what is typed after the person went on in the terminal", () => {
  router.remove("b"); type("rm -rf build"); const next = reconnect("question 2"); term.draw();
  later(RUN_MS + 1); type("x"); expect(next.sent).toEqual(["x"]);
  router.remove("b"); type("-old", "\r"); const last = reconnect("question 2"); term.draw();
  router.sendHeld("s"); expect(last.sent).toEqual(["rm -rf build"]);
  router.sendHeld("s"); expect(last.sent).toEqual(["rm -rf build", "-old", "\r"]);
});

it("does not take what nobody typed for a gap", () => {
  router.remove("b"); type("ab"); const next = reconnect("question 2"); term.draw();
  router.sendInput("s", "\x1b[I"); expect(next.sent).toEqual(["\x1b[I"]);
  router.remove("b"); type("cd"); expect(term.view).toEqual({ state: "waiting", characters: 4, canSend: false });
});

it("takes nothing after Discard until the terminal is back, and drops every piece at a lock", () => {
  router.remove("b"); type("a"); router.discardHeld("s"); type("b");
  expect(term.view).toBeNull(); expect(term.events).toEqual(["unsent"]);
  reconnect("question 1"); term.draw(); router.remove("b"); type("c"); first.handlers.onInputEvent?.("lost"); type("d");
  router.forgetHeld("b"); type("e"); expect([term.view, router.heldText("s")]).toEqual([null, ""]);
  const next = reconnect("question 1"); term.draw(); expect(next.sent).toEqual([]);
});

it("does not hold what nobody typed", () => {
  router.remove("b"); router.sendInput("s", "\x1b[I"); router.sendInput("s", "\x1b[A", false);
  expect(term.view).toBeNull(); expect(term.events).not.toContain("unsent");
});

it("keeps held keys when the page builds the terminal anew, and drops them when the person leaves it", () => {
  router.remove("b"); type("a"); term.close(); term = page(router); vi.advanceTimersByTime(1);
  expect(term.view).toMatchObject({ state: "holding", characters: 1 });
  term.close(); vi.advanceTimersByTime(1);
  expect([router.heldText("s"), router.getInputNotice("s")]).toEqual(["", "unsent"]);
});

it("forgets everything typed for a computer that is locked or enrolled anew", () => {
  router.remove("b"); type("a"); router.forgetHeld("other"); expect(router.heldText("s")).toBe("a");
  router.forgetHeld("b"); const next = reconnect("question 1"); term.draw();
  expect(next.sent).toEqual([]); expect(term.view).toBeNull(); expect(term.events).toContain("unsent");
});

/** A change is about to happen: what is typed now is held for the new connection. */
async function holding(change: () => void) {
  const asked: ((settled: boolean) => void)[] = [];
  Object.assign(first.api, { inputSettled: () => new Promise<boolean>(resolve => { asked.push(resolve); }) });
  const settle = async (settled: boolean) => { asked.shift()!(settled); await vi.advanceTimersByTimeAsync(0); };
  void router.handover("b", change); await settle(true);
  return { settle };
}

/** The session's terminal works and `AAA` still waits for the person. */
function waitingInAWorkingTerminal() {
  router.remove("b"); type("AAA"); first = connection(); router.add("b", first.api); first.handlers.onScreen("question 2"); term.draw();
  expect(term.view).toEqual({ state: "waiting", characters: 3, canSend: true });
}
const planned = () => { const next = connection(); return { next, change: () => { router.remove("b"); router.add("b", next.api); } }; };

it("sends the older of two pieces over the new connection when Send is pressed during a planned change", async () => {
  waitingInAWorkingTerminal(); later(RUN_MS + 1); type("x"); router.remove("b"); type("BBB"); first = connection(); router.add("b", first.api); first.handlers.onScreen("question 2"); term.draw();
  const { next, change } = planned(), { settle } = await holding(change);
  router.sendHeld("s"); await settle(true); next.handlers.onScreen("question 2"); term.draw();
  expect([first.sent, next.sent]).toEqual([[], ["AAA"]]); expect(router.heldText("s")).toBe("BBB");
  router.sendHeld("s"); expect(next.sent).toEqual(["AAA", "BBB"]); expect(term.view).toBeNull();
});

it("sends what is typed during a planned change also while older text waits", async () => {
  waitingInAWorkingTerminal(); const { next, change } = planned(), { settle } = await holding(change);
  later(RUN_MS + 1); type("ls", "\r"); await settle(true); type("y"); next.handlers.onScreen("question 2"); term.draw(); type("z");
  expect(next.sent).toEqual(["ls", "\r", "y", "z"]); expect(term.view).toMatchObject({ state: "waiting", characters: 3 });
  expect(term.view?.later).toBeUndefined(); expect(term.events).not.toContain("unsent");
});

const DROPPED: [string, () => void | Promise<void>][] = [
  ["in a planned change", async () => { const { settle } = await holding(() => { router.remove("b"); }); type("rm -r build/"); await settle(true); }],
  ["by a lock", () => { router.remove("b"); type("rm -r build/"); router.forgetHeld("b"); }],
  ["by the connection itself", () => { first.handlers.onInputEvent?.("unsent"); router.remove("b"); }],
  ["by the person", () => { router.remove("b"); type("rm -r build/"); router.discardHeld("s"); }],
  ["by its age", () => { router.remove("b"); type("rm -r build/"); vi.advanceTimersByTime(HOLD_MS + FORGET_MS); }],
];
it.each(DROPPED)("never sends the end of a line whose beginning was dropped %s", async (_name, drop) => {
  await drop(); type("*", "\r");
  const next = reconnect("question 1"); term.draw();
  expect(next.sent).toEqual([]); expect(term.events).toContainEqual(_name === "by its age" ? { dropped: 12 } : "unsent");
  later(RUN_MS + 1); type("x"); expect(next.sent).toEqual(["x"]);
});

it("tells how much was dropped by its age, also a terminal that is not attached", () => {
  router.remove("b"); term.close(); const events: TerminalInputEvent[] = [];
  router.showTerminal("s", "b", { screen: () => "question 1", drawn() {}, heldInput() {}, unsent: notice => { events.push(notice!); } });
  type("rm -r build/"); vi.advanceTimersByTime(HOLD_MS + FORGET_MS);
  expect(events).toEqual([{ dropped: 12 }]); expect(router.getInputNotice("s")).toEqual({ dropped: 12 });
});

it("holds nothing after a lock, also when nothing was held then", () => {
  router.remove("b"); router.forgetHeld("b"); type("a");
  const next = reconnect("question 1"); term.draw(); expect(next.sent).toEqual([]);
});

it("lets the person send only once the new screen is drawn", () => {
  router.remove("b"); type("y"); vi.advanceTimersByTime(HOLD_MS);
  const next = connection(); router.add("b", next.api); router.sendHeld("s");
  next.handlers.onScreen("question 1"); router.sendHeld("s");
  expect(next.sent).toEqual([]); expect(router.heldText("s")).toBe("y"); expect(term.view?.canSend).toBe(false);
  term.draw(); expect(term.view?.canSend).toBe(true);
  router.setSilent("b", true); expect(term.view?.canSend).toBe(false); router.sendHeld("s"); expect(next.sent).toEqual([]);
});

it("holds a first key typed into the new, still empty terminal, for the screen seen before", () => {
  router.remove("b"); term.close(); term = page(router);
  const next = connection(); router.add("b", next.api); type("y"); expect(next.sent).toEqual([]);
  next.handlers.onScreen("question 1"); term.draw(); expect(next.sent).toEqual(["y"]);
});

it("hands keys to the connection when no screen was ever shown", () => {
  const other = new WorkspaceTerminalTransport(), opened = connection(); router.dispose(); router = other;
  term = page(router); router.add("b", opened.api); type("y"); expect(opened.sent).toEqual(["y"]);
});

it("does not take a screen for the new one that is drawn only after the next silence began", () => {
  router.remove("b"); type("y"); const next = reconnect("question 1"); router.setSilent("b", true); term.draw();
  expect(next.sent).toEqual([]); type("z"); expect(next.sent).toEqual([]); expect(router.heldText("s")).toBe("yz");
});

/** Relay to direct while the person types: `a` before the change, `b` after it, both before the new connection takes input. */
async function plannedChange() {
  let mode = "connecting"; const modes: ((id: string, mode: "local") => void)[] = [], next = connection();
  Object.assign(next.api, { getMode: () => mode, onModeChange: (cb: (id: string, mode: "local") => void) => { modes.push(cb); return () => {}; } });
  const { settle } = await holding(() => { router.add("b", next.api); });
  type("a"); await settle(true); type("b");
  return { next, open: () => { mode = "local"; for (const cb of modes) cb("s", "local"); } };
}
it.each(["question 1", "question 1 (spinner moved)"])("keeps the order in a planned change and stops nothing, new screen: %s", async text => {
  const { next, open } = await plannedChange(); open(); type("c");
  expect(next.sent).toEqual(["a", "b", "c"]);
  next.handlers.onScreen(text); term.draw(); type("d");
  expect(next.sent).toEqual(["a", "b", "c", "d"]); expect(term.view).toBeNull(); expect(term.events).not.toContain("unsent");
});

it("keeps the order in a planned change when the page builds the terminal anew", async () => {
  const { next, open } = await plannedChange(); term.close(); term = page(router); type("c"); open(); type("d");
  expect(next.sent).toEqual(["a", "b", "c", "d"]); expect(term.view).toBeNull();
});

it("goes on after a planned change although its screen takes long", async () => {
  const { next, open } = await plannedChange(); open(); await vi.advanceTimersByTimeAsync(HANDOVER_MS * 2); type("c");
  expect(next.sent).toEqual(["a", "b", "c"]);
  router.setSilent("b", true); type("d"); expect(next.sent).toEqual(["a", "b", "c"]); expect(term.view?.state).toBe("holding");
});

it.each([[true, "question 1"], [false, "question 1"], [true, "question 2"]])("offers what was held for a change when the old connection ends, all before it confirmed: %s, screen: %s", async (confirmed, screen) => {
  const { settle } = await holding(() => {}); type("l", "s");
  if (!confirmed) first.handlers.onInputEvent?.("lost");
  first.handlers.onOutput(" and more"); term.draw(); // the screen of the first key counts, not a later one
  router.remove("b"); await settle(false); if (confirmed) type("x");
  const next = reconnect(screen); term.draw();
  if (confirmed && screen === "question 1") { expect(next.sent).toEqual(["l", "s", "x"]); return; }
  expect(next.sent).toEqual([]); expect(router.heldText("s").startsWith("ls")).toBe(true); expect(term.view?.state).toBe("waiting");
  router.sendHeld("s"); expect(next.sent.slice(0, 2)).toEqual(["l", "s"]);
});

it("drops what is held for a change when the computer is locked", async () => {
  const { settle } = await holding(() => {}); type("secret"); router.remove("b"); router.forgetHeld("b"); await settle(false);
  expect(router.heldText("s")).toBe(""); expect(term.events).toContain("unsent");
  const next = reconnect("question 1"); term.draw(); expect(next.sent).toEqual([]);
});

it("sends what was held before a planned change first, not newer keys", async () => {
  router.remove("b"); type("1"); const relay = connection(); router.add("b", relay.api);
  const next = connection(); await router.handover("b", () => { router.add("b", next.api); }); type("2");
  expect([...relay.sent, ...next.sent]).toEqual([]);
  next.handlers.onScreen("question 1"); term.draw(); expect(next.sent).toEqual(["1", "2"]);
});

it("treats a silence after a planned change like any other", async () => {
  const { next, open } = await plannedChange(); open(); router.setSilent("b", true); router.setSilent("b", false);
  next.handlers.onOutput("another question"); next.settled[0](true); await vi.advanceTimersByTimeAsync(0);
  type("y"); expect(next.sent).toEqual(["a", "b"]);
});

it("keeps the order when a planned change falls silent before the terminal is attached, and comes back in time", async () => {
  const { next, open } = await plannedChange(); router.setSilent("b", true); type("c"); open();
  expect(next.sent).toEqual([]);
  next.handlers.onScreen("question 1"); router.setSilent("b", false); next.settled[0](true); await vi.advanceTimersByTimeAsync(0); term.draw();
  expect(next.sent).toEqual(["a", "b", "c"]); expect(term.view).toBeNull();
});

it("leaves the rest to the person when such a silence lasts longer than the change may take", async () => {
  const { next, open } = await plannedChange(); router.setSilent("b", true); type("c"); open(); await vi.advanceTimersByTimeAsync(HANDOVER_MS);
  next.handlers.onScreen("question 1"); router.setSilent("b", false); next.settled[0](true); await vi.advanceTimersByTimeAsync(0); term.draw();
  expect(next.sent).toEqual([]); expect(term.events).toContain("unsent"); expect(term.view).toMatchObject({ state: "waiting", characters: 1 });
});

/** The line falls silent during a planned change: keys typed before that wait for the new connection, keys typed after it are held. */
async function silenceInAChange(screen: string, before: () => void, after: () => void) {
  const next = connection(); let settle!: (value: boolean) => void, calls = 0;
  Object.assign(first.api, { inputSettled: () => calls++ ? new Promise<boolean>(done => { settle = done; }) : Promise.resolve(true) });
  const change = router.handover("b", () => { router.add("b", next.api); }); await vi.advanceTimersByTimeAsync(0);
  before(); router.setSilent("b", true); after();
  settle(true); await vi.advanceTimersByTimeAsync(0); await change;
  next.handlers.onScreen(screen); term.draw(); await vi.advanceTimersByTimeAsync(0); term.draw();
  return next;
}

it("keys typed before and after a silence in a planned change keep their order on the same screen", async () => {
  const next = await silenceInAChange("question 1", () => type("l"), () => type("s", "\r"));
  expect([first.sent, next.sent]).toEqual([[], ["l", "s", "\r"]]); expect(term.view).toBeNull(); expect(term.events).not.toContain("unsent");
});

it("on another screen they wait together, in that order", async () => {
  const next = await silenceInAChange("question 2", () => type("l"), () => type("s"));
  expect([first.sent, next.sent]).toEqual([[], []]); expect(router.heldText("s")).toBe("ls"); router.sendHeld("s"); expect(next.sent.join("")).toBe("ls");
});

it("a stop key pressed after a return, in a planned change, stays before the text typed after it", async () => {
  const next = await silenceInAChange("question 1", () => { router.setSilent("b", true, true); type("\x03"); }, () => type("l"));
  expect([first.sent, next.sent]).toEqual([[], []]); expect(router.heldText("s")).toBe("\x03l"); expect(term.view).toMatchObject({ state: "waiting", key: "Ctrl-C" });
});

it.each(["late", "no longer usable"])("keeps the order when a planned change is given up during a silence: %s", async kind => {
  let settle!: (value: boolean) => void, calls = 0, usable = true;
  Object.assign(first.api, { inputSettled: () => calls++ ? new Promise<boolean>(done => { settle = done; }) : Promise.resolve(true) });
  void router.handover("b", () => { throw new Error("must not change"); }, () => usable); await vi.advanceTimersByTimeAsync(0);
  type("l"); router.setSilent("b", true); type("s", "\r");
  if (kind === "late") await vi.advanceTimersByTimeAsync(HANDOVER_MS); else { usable = false; settle(true); await vi.advanceTimersByTimeAsync(0); }
  router.setSilent("b", false); first.settled.at(-1)!(true); await vi.advanceTimersByTimeAsync(0); term.draw(); usable = false;
  expect(first.sent).toEqual(["l", "s", "\r"]); expect(term.view).toBeNull();
});

it("keys typed on two different screens do not go by themselves when the first one comes back", async () => {
  const next = await silenceInAChange("question 1", () => { type("l"); first.handlers.onOutput(", another one"); term.draw(); }, () => type("y"));
  expect([first.sent, next.sent]).toEqual([[], []]); expect(router.heldText("s")).toBe("ly"); expect(term.view?.state).toBe("waiting");
});

it.each([true, false])("what was typed after a return does not go by itself when the page shows the terminal anew before the answer, the old one gone first: %s", async old => {
  router.setSilent("b", true, true); type("l"); expect(term.view).toBeNull();
  if (old) term.close(); const again = page(router); if (!old) term.close(); router.setSilent("b", false); await vi.advanceTimersByTimeAsync(0);
  expect(first.sent).toEqual([]); first.handlers.onScreen("question 2"); again.draw(); first.settled.at(-1)!(true); await vi.advanceTimersByTimeAsync(0); again.draw();
  expect(first.sent).toEqual([]); expect(again.view?.state).toBe("waiting");
});

it("goes on at the answer even if the screen moved, and keeps going while the page reads it", async () => {
  router.setSilent("b", true, true); type("l"); first.handlers.onOutput("."); term.draw(); router.setSilent("b", false); type("s");
  expect(first.sent).toEqual(["l", "s"]); first.settled.at(-1)!(true); await vi.advanceTimersByTimeAsync(0); term.draw(); type("\r"); expect(first.sent).toEqual(["l", "s", "\r"]); expect(term.view).toBeNull();
});

/** `keys` were typed while nothing was connected, and wait: the screen is another one now. */
const waitingWith = (...keys: string[]) => { router.remove("b"); type(...keys); const next = reconnect("question 2"); term.draw(); expect(term.view?.state).toBe("waiting"); return next; };
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

it("keys typed on without a pause join the text that waits, Enter does not end that, and the notice counts them at once", () => {
  const next = waitingWith(..."cd /tmp/x"); let count = 9;
  for (const key of ["\r", ..."rm -rf *", "\r"]) { later(RUN_MS); type(key); expect(term.view?.characters).toBe(++count); }
  expect(next.sent).toEqual([]); expect(router.heldText("s")).toBe("cd /tmp/x\rrm -rf *\r"); expect(term.view).toMatchObject({ lines: 2, canSend: true });
  router.sendHeld("s"); expect(next.sent.join("")).toBe("cd /tmp/x\rrm -rf *\r"); expect(term.view).toBeNull();
});

it("a pause ends it, and nothing joins after something went past", () => {
  const next = waitingWith("l"); later(RUN_MS + 1); type("y"); expect(next.sent).toEqual(["y"]);
  type("z"); expect(next.sent).toEqual(["y", "z"]); expect(router.heldText("s")).toBe("l");
});

it("the pause is counted from the last typed key, not from what the terminal reports by itself or from the answer", () => {
  const next = waitingWith("l"); later(RUN_MS - 100); type("\x1b[I"); later(101); type("s"); expect(next.sent).toEqual(["\x1b[I", "s"]); expect(router.heldText("s")).toBe("l");
});

it.each(["\x03", "\x1b"])("a stop key on a terminal that works goes at once and ends it: %j", key => {
  const next = waitingWith("l"); type(key); expect(next.sent).toEqual([key]); type("s"); expect(next.sent).toEqual([key, "s"]); expect(router.heldText("s")).toBe("l");
});

it("keys typed on after held text with a stop key in it join it", () => {
  const next = waitingWith("l", "\x03"); type("s"); expect(next.sent).toEqual([]); expect(router.heldText("s")).toBe("l\x03s");
});

it.each([["Send", "sendHeld", ["l", "s"]], ["Discard", "discardHeld", ["s"]]] as const)("%s ends it", (_name, action, sent) => {
  const next = waitingWith("l"); router[action]("s"); type("s"); expect(next.sent).toEqual(sent); expect(term.view).toBeNull();
});

it("with two texts waiting, Send for the first one ends it as well", () => {
  waitingWith("l"); later(RUN_MS + 1); type("x"); router.remove("b"); type("m"); const next = reconnect("question 3"); term.draw(); expect(term.view).toMatchObject({ characters: 1, later: 1 });
  type("n"); expect(term.view).toMatchObject({ later: 2 }); router.sendHeld("s"); type("o"); expect(next.sent).toEqual(["l", "o"]); expect(router.heldText("s")).toBe("mn");
});

it("a paste joins as one input", () => { const next = waitingWith("l"); type("a long\rpaste"); expect(next.sent).toEqual([]); expect(router.heldText("s")).toBe("la long\rpaste"); });

it("keys typed on during a planned change join the text that waits", async () => {
  waitingWith("l"); const next = connection(), change = router.handover("b", () => { router.add("b", next.api); }); await vi.advanceTimersByTimeAsync(0);
  type("s"); await vi.advanceTimersByTimeAsync(2 * HANDOVER_MS); await change; type("\r"); next.handlers.onScreen("question 2"); term.draw(); type("x");
  expect(router.heldText("s")).toMatch(/^ls/); expect(next.sent.join("") + router.heldText("s")).not.toMatch(/^s/);
});

it("what no longer fits is not sent alone either", () => {
  const next = waitingWith("l"); type("x".repeat(1_000_000)); type("\r"); expect(next.sent).toEqual([]); expect(term.events).toContain("unsent"); later(RUN_MS + 1); type("y"); expect(next.sent).toEqual(["y"]);
});

it("a note about older input that comes between two keys does not send the second one alone", () => {
  const next = waitingWith("l"); next.handlers.onInputEvent?.("lost"); type("s"); expect(next.sent).toEqual([]); expect(term.view).toMatchObject({ characters: 1, later: 1 });
});

it("Discard for the first of two texts does not let the next key join the second", () => {
  const next = waitingWith("l"); next.handlers.onInputEvent?.("lost"); type("s"); expect(term.view).toMatchObject({ later: 1 });
  router.discardHeld("s"); type("x"); expect(next.sent).toEqual(["x"]); expect(router.heldText("s")).toBe("s");
});

it.each([["question 1", ["l", "s", "\r"], ""], ["question 2", [], "ls\r"]] as const)("keeps what was typed before a silence when the old connection ends in it, during a planned change: %s", async (shows, sent, waits) => {
  let settle!: (value: boolean) => void, calls = 0;
  Object.assign(first.api, { inputSettled: () => calls++ ? new Promise<boolean>(done => { settle = done; }) : Promise.resolve(true) });
  const next = connection(), change = router.handover("b", () => { router.add("b", next.api); }); await vi.advanceTimersByTimeAsync(0);
  type("l"); router.setSilent("b", true); type("s", "\r"); settle(false); await vi.advanceTimersByTimeAsync(0); await change;
  next.handlers.onScreen(shows); term.draw(); await vi.advanceTimersByTimeAsync(0); term.draw();
  expect(next.sent).toEqual(sent); expect(router.heldText("s")).toBe(waits); expect(first.sent).toEqual([]); expect(term.events).not.toContain("unsent");
});

it("older keys that a planned change sends on do not cut the next key from the text that waits", async () => {
  const next = await silenceInAChange("question 1", () => type("l"), () => type("s", "\x03"));
  expect(next.sent).toEqual(["l"]); expect(router.heldText("s")).toBe("s\x03"); type("x"); expect(next.sent).toEqual(["l"]); expect(router.heldText("s")).toBe("s\x03x");
});

/** A connection that writes down what goes to the computer, in its order, as the hybrid transport sends it. */
function recorded() {
  const next = connection(), wire: string[] = [];
  const api = { ...next.api,
    subscribeTerminal: (id: string, bridge: string, h: TerminalDataHandlers, size?: { cols: number; rows: number }) => {
      const waits = !!h.inputPending?.(), said = size && `${size.cols}x${size.rows}`;
      if (said && !waits) wire.push(said);
      wire.push("attach");
      if (said && waits) wire.push(said);
      return next.api.subscribeTerminal(id, bridge, h);
    },
    sendResize: (_id: string, cols: number, rows: number) => { wire.push(`${cols}x${rows}`); },
  } satisfies TerminalTransportApi;
  return { api, wire, next };
}
const open = () => router.subscribeTerminal("s", "b", { onScreen() {}, onOutput() {} }, { cols: 100, rows: 40 });

it("a terminal that is opened says its size first", () => {
  const other = recorded(); router.add("b", other.api); other.wire.length = 0;
  open(); expect(other.wire).toEqual(["100x40", "attach"]);
});

it("a new connection is asked once, with no size unless the terminal on the page says one", () => {
  const one = recorded(), two = recorded();
  router.add("b", one.api); one.wire.length = 0; open(); router.sendResize("s", 90, 30);
  router.remove("b"); router.add("b", two.api);
  expect(two.wire).toEqual(["attach"]);
});

it("while typed text waits, the screen comes as the computer has it now, and the size after it", () => {
  router.remove("b"); type("y"); const other = recorded(); router.add("b", other.api); other.wire.length = 0;
  expect(router.heldText("s")).toBe("y");
  open(); expect(other.wire).toEqual(["attach", "100x40"]);
});

it("input that waits in a planned change counts as well", async () => {
  const other = recorded(); let arrived!: (value: boolean) => void;
  router.add("b", { ...other.api, inputSettled: () => new Promise<boolean>(resolve => { arrived = resolve; }), outputSettled: async () => true });
  other.next.handlers.onScreen("question 1"); term.draw();
  void router.handover("b", () => {}); await vi.advanceTimersByTimeAsync(0);
  type("y"); expect(other.next.sent).toEqual([]);
  other.wire.length = 0; open(); expect(other.wire).toEqual(["attach", "100x40"]);
  arrived(true); await vi.advanceTimersByTimeAsync(0);
});

/** Known and accepted: the size is out already. The key goes only if the screen is again the one the person saw. */
it("a key typed between the attach and the screen waits for that screen, and goes only if it is the same", () => {
  for (const [screen, sent] of [["question 1", ["y"]], ["question 2", []]] as const) {
    router.remove("b"); const other = recorded(); router.add("b", other.api);
    type("y"); expect(other.next.sent).toEqual([]);
    other.next.handlers.onScreen(screen); term.draw();
    expect(other.next.sent).toEqual(sent);
    router.discardHeld("s");
  }
});

it("whether text waits is answered when it is asked, not when the terminal was opened", () => {
  const other = recorded(); router.add("b", other.api); open();
  const waits = () => other.next.handlers.inputPending!();
  expect(waits()).toBe(false); type("y"); expect(waits()).toBe(true);
  other.next.handlers.onScreen("question 1"); term.draw(); expect(waits()).toBe(false);
});

it("calls the line quiet when the terminal is drawn and nobody has typed for two seconds", async () => {
  const state = () => { const seen = { quiet: false }; void router.quiet(new AbortController().signal).then(() => { seen.quiet = true; }); return seen; };
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const drawn = state(); await wait(0); expect(drawn.quiet).toBe(true);
  type("a"); const typing = state(); await wait(1500); type("b"); await wait(1500); expect(typing.quiet).toBe(false); await wait(750); expect(typing.quiet).toBe(true);
  router.remove("b"); const gone = state(); await wait(10_000); expect(gone.quiet).toBe(false);
  reconnect("question 1"); await wait(1000); expect(gone.quiet).toBe(false); term.draw(); await wait(250); expect(gone.quiet).toBe(true);
  router.remove("b"); const never = state(); await wait(29_000); expect(never.quiet).toBe(false); await wait(1250); expect(never.quiet).toBe(true);
  term.close(); await wait(0); const none = state(); await wait(2500); expect(none.quiet).toBe(false); await wait(750); expect(none.quiet).toBe(true);
});

it("says whether the line became quiet, stayed busy for 30 seconds, or was ended", async () => {
  const ask = (stop = new AbortController()) => { const seen: { end?: string } = {}; void router.quiet(stop.signal).then(end => { seen.end = end; }); return { seen, stop }; };
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const drawn = ask(); await wait(0); expect(drawn.seen.end).toBe("quiet");
  router.remove("b"); const busy = ask(), stopped = ask(); await wait(10_000); expect(busy.seen.end).toBeUndefined();
  stopped.stop.abort(); await wait(250); expect(stopped.seen.end).toBe("ended"); await wait(20_000); expect(busy.seen.end).toBe("busy");
  const thrown = ask(); await wait(1000); expect(thrown.seen.end).toBeUndefined(); router.dispose(); await wait(250); expect(thrown.seen.end).toBe("ended");
  const after = ask(); await wait(0); expect(after.seen.end).toBe("ended");
});

it("a terminal counts as opening from the connection until its screen is drawn", async () => {
  expect(router.opening()).toBe(false);
  router.remove("b"); expect(router.opening()).toBe(false); // no connection: it may never come
  reconnect("question 1"); expect(router.opening()).toBe(true);
  term.draw(); expect(router.opening()).toBe(false);
  router.remove("b"); reconnect("question 1"); term.close(); await vi.advanceTimersByTimeAsync(1000); expect(router.opening()).toBe(false);
});

/** What the page asks at the beginning of a connection, and what of it may already go. */
function early() {
  const go = { list: false, seen: false, unseen: false }, since = Date.now();
  for (const question of ["list", "seen", "unseen"] as const) void router.terminalFirst(question, since).then(() => { go[question] = true; });
  return go;
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

it("asks for the terminal first, then for the list, and for the rest once the terminal is drawn", async () => {
  let mode: "connecting" | "local" = "connecting";
  const next = { ...connection().api, getMode: () => mode as "local" };
  router.add("b", next); const go = early();
  await wait(1500); expect(go).toEqual({ list: false, seen: false, unseen: false });
  mode = "local"; await wait(50); expect(go).toEqual({ list: true, seen: false, unseen: false });
  reconnect("question 1"); term.draw(); await wait(50); expect(go).toEqual({ list: true, seen: true, unseen: true });
});

it("a terminal that does not come holds the rest up for three seconds and no longer, and not a connection from before", async () => {
  router.add("b", { ...connection().api, getMode: () => "connecting" as unknown as "local" });
  const go = early(); await wait(2900); expect(go.list).toBe(false); await wait(100); expect(go).toEqual({ list: true, seen: true, unseen: true });
  const later = vi.fn(); void router.terminalFirst("seen", Date.now() - TERMINAL_FIRST_MS).then(later); await wait(0); expect(later).toHaveBeenCalled();
});

it("without a terminal everything the page shows is asked at once, and what nobody sees after a second", async () => {
  term.close(); await wait(0);
  const go = early(); await wait(0); expect(go).toEqual({ list: true, seen: true, unseen: false });
  await wait(1000); expect(go.unseen).toBe(true);
});

it("a terminal that somebody picks in that second goes before what nobody sees", async () => {
  term.close(); await wait(0); router.add("b", connection().api);
  const go = early(); await wait(200); term = page(router); await wait(1500); expect(go.unseen).toBe(false);
  reconnect("question 1"); term.draw(); await wait(50); expect(go.unseen).toBe(true);
});

it("a terminal of a computer that is not connected holds nothing up", async () => {
  router.remove("b"); const go = early(); await wait(0); expect(go).toMatchObject({ list: true, seen: true });
});

describe("a terminal that never showed a screen", () => {
  /** Shown while its computer is away; `attach` is what the page does once the computer is online there. */
  const opened = () => {
    router.remove("b"); let text: string | null = null; const steps: Array<() => void> = [], views: (HeldInputView | null)[] = [], events: TerminalInputEvent[] = [];
    const hide = router.showTerminal("n", "b", { screen: () => text, drawn: done => { steps.push(done); }, heldInput: view => { views.push(view); }, unsent: notice => { events.push(notice ?? "unsent"); } });
    return { events, hide, get view() { return views.at(-1); }, type: (...keys: string[]) => { for (const key of keys) router.sendInput("n", key); }, draw: () => { for (const step of steps.splice(0)) step(); },
      attach: () => router.subscribeTerminal("n", "b", { onScreen: data => { steps.push(() => { text = data; }); }, onOutput() {}, onInputEvent: event => { events.push(event); } }) };
  };

  it("keeps text typed while the computer is away, and sends it only when the person says so", () => {
    const n = opened(); n.type("l", "s", "\r"); expect(n.view).toMatchObject({ state: "waiting", characters: 3 }); expect(n.events).not.toContain("unsent"); expect(router.heldText("n")).toBe("ls\r");
    const next = connection(); router.add("b", next.api); n.attach(); expect(n.view).toMatchObject({ canSend: false });
    next.handlers.onScreen("$ "); n.draw(); expect(next.sent).toEqual([]); expect(n.view).toMatchObject({ canSend: true });
    router.sendHeld("n"); router.sendHeld("n"); expect(next.sent).toEqual(["l", "s", "\r"]); expect(n.view).toBeNull();
  });

  it("keeps it also when the computer is connected but the page has not attached the terminal yet", () => {
    const n = opened(), next = connection(); router.add("b", next.api); n.type("ls"); expect(n.view).toMatchObject({ state: "waiting", characters: 2 });
    n.attach(); next.handlers.onScreen("$ "); n.draw(); expect(next.sent).toEqual([]); router.sendHeld("n"); expect(next.sent).toEqual(["ls"]);
  });

  it("lets nothing go past it while the first screen is on its way", () => {
    const n = opened(), next = connection(); n.type("make"); router.add("b", next.api); n.attach(); vi.advanceTimersByTime(RUN_MS + 1_000); n.type("x"); expect(next.sent).toEqual([]);
    next.handlers.onScreen("$ "); n.draw(); expect(next.sent).toEqual([]); router.sendHeld("n"); expect(next.sent).toEqual(["make", "x"]);
  });

  it("changes nothing at an ordinary opening: input goes straight on before the first screen", () => {
    const n = opened(), next = connection(); router.add("b", next.api); n.attach(); n.type("l"); expect(next.sent).toEqual(["l"]); expect(n.view ?? null).toBeNull();
  });

  it.each([["Ctrl-C", "\x03"], ["Esc", "\x1b"], ["Enter", "\r"], ["Tab", "\t"], ["Backspace", "\x7f"], ["an arrow", "\x1b[A"], ["an arrow in a program", "\x1bOA"], ["F5", "\x1b[15~"], ["Shift+Tab", "\x1b[Z"], ["Ctrl+arrow", "\x1b[1;5C"], ["Alt+b", "\x1bb"], ["an empty paste", "\x1b[200~\x1b[201~"]])("does not keep %s alone", (_name, key) => {
    const n = opened(); n.type(key); expect(n.view ?? null).toBeNull(); expect(n.events).toEqual(["unsent"]);
  });

  it.each([["a stop key behind its text, with its name", ["make deploy", "\x03"], { characters: 12, key: "Ctrl-C" }], ["the lines of a paste", ["one\rtwo\rthree"], { lines: 3 }], ["a marked paste", ["\x1b[200~a paste\x1b[201~"], {}]])("keeps %s", (_name, keys, view) => {
    const n = opened(); n.type(...keys); expect(n.view).toMatchObject({ state: "waiting", ...view }); expect(router.heldText("n")).toBe(keys.join(""));
  });

  it("forgets it after five minutes, and drops it with a notice when the session is left", () => {
    const n = opened(); n.type("ls"); vi.advanceTimersByTime(FORGET_MS + 1); expect(n.view).toBeNull(); expect(n.events).toEqual([{ dropped: 2 }]);
    n.type("pw"); expect(n.view).toMatchObject({ characters: 2 }); n.hide(); vi.advanceTimersByTime(1); expect(router.heldText("n")).toBe(""); expect(router.getInputNotice("n")).toBeTruthy();
  });

  it("refuses as before while a computer is only silent", () => {
    const n = opened(), next = connection(); router.add("b", next.api); n.attach(); router.setSilent("b", true); n.type("ls"); expect(n.view ?? null).toBeNull();
  });
});

it("sends nothing by itself to a program that has ended, whatever its screen shows, and nothing to the next one", () => {
  const end = "\x1bc\x1b]7717;ended\x07$ ";
  first.handlers.onScreen(end); term.draw();
  router.remove("b"); type("l", "s", "\r"); const next = reconnect(end); term.draw();
  expect(next.sent).toEqual([]); expect(term.view).toMatchObject({ state: "waiting", characters: 3, canSend: true });
  next.handlers.onOutput("$ "); term.draw(); router.remove("b"); const last = reconnect(end); term.draw();
  expect(last.sent).toEqual([]); router.sendHeld("s"); expect(last.sent).toEqual(["l", "s", "\r"]);
});

it("sends by itself again to a program that runs", () => {
  first.handlers.onScreen("\x1bc\x1b]7717;ended\x07$ "); term.draw(); router.remove("b"); reconnect("$ "); term.draw();
  router.remove("b"); type("a"); const next = reconnect("$ "); term.draw(); expect(next.sent).toEqual(["a"]);
});
