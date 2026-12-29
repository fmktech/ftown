// @vitest-environment jsdom
/** The terminal stays on the page while its computer is away and when it is connected anew. The real router, a stand-in for the connection. */
import { createRef, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import type { TerminalDataHandlers, TerminalSize, TerminalTransportApi } from "@/lib/direct-transport/contract";
import { WorkspaceTerminalTransport } from "@/lib/pq/workspace-terminal-transport";
import { runMark, SCREEN_RESET } from "@ftown/protocol/terminal-screen";

/** The computer names the run of the program with each screen. It is the same one in these tests. */
const HEAD = SCREEN_RESET + runMark("one");

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const OFFLINE = { offlineNotice: "laptop is offline", isRunning: false };
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** `had`: what the computer has got over all connections. It then says with each screen how much that is. */
function connection(had?: string[]) {
  const attached = new Map<string, TerminalDataHandlers>(), sent: string[] = [], asks: (TerminalSize | undefined)[] = [], sizes: TerminalSize[] = [], answers: Array<(data: string) => void> = [], line = {};
  const api = { subscribeTerminal: (s: string, _b: string, h: TerminalDataHandlers, size?: TerminalSize) => { attached.set(s, h); asks.push(size); const { writer, a } = (had && h.writer?.attach(line)) || {};
      answers.push(data => { if (writer) h.writer!.written(line, { kind: "written", sessionId: s, writer, a: a!, n: had!.length }, () => {}); attached.get(s)?.onScreen(HEAD + data); }); return () => { if (attached.get(s) === h) attached.delete(s); }; },
    sendInput: (s: string, data: string) => { if (had && attached.get(s)?.writer?.send(line, data, true, had.length + 1) === null) return; had?.push(data); sent.push(data); }, sendResize: (_s: string, cols: number, rows: number) => { sizes.push({ cols, rows }); }, dispose() {}, getMode: () => "local", getFallbackReason: () => null, onModeChange: () => () => {},
    onBridgeReachabilityChange: () => () => {}, getDirectlyReachableBridgeIds: () => ["b1"], onDirectCommandBridgesChange: () => () => {} } as unknown as TerminalTransportApi;
  return { api, sent, attached, asks, sizes, /** The answer to the next question. */ answer: async (data: string) => { act(() => answers.shift()!(data)); await pass(50); }, screen: async (data: string, id = "s1") => { act(() => attached.get(id)!.onScreen(HEAD + data)); await pass(50); },
    output: async (data: string, id = "s1") => { act(() => attached.get(id)!.onOutput(data)); await pass(50); } };
}
async function open(first: string, counts = false) {
  const router = new WorkspaceTerminalTransport(), ref = createRef<TerminalHandle>(); const had = counts ? [] as string[] : undefined; let number = 1, one = connection(had);
  const element = (props: Partial<ComponentProps<typeof Terminal>> = {}) => <Terminal ref={ref} transport={router} sessionId="s1" bridgeId="b1" isRunning shellType="shell" connection={number} {...props} />;
  router.add("b1", one.api); const { rerender, container } = render(element()); if (counts) await one.answer(first); else await one.screen(first);
  const show = (props?: Partial<ComponentProps<typeof Terminal>>) => rerender(element(props));
  return { first: one, now: () => one, add: (next: ReturnType<typeof connection>) => act(() => router.add("b1", next.api)), show, container, text: () => ref.current!.getText(), type: (data: string) => act(() => ref.current!.sendInput(data)),
    cut: () => act(() => router.remove("b1")), back: (props?: Partial<ComponentProps<typeof Terminal>>) => { one = connection(had); number++; act(() => router.add("b1", one.api)); show(props); return one; } };
}
/** An older computer sends its screen without a reset at the beginning. */
const older = async (one: ReturnType<typeof connection>, data: string) => { act(() => one.attached.get("s1")!.onScreen(data)); await pass(50); };
const count = (text: string, part: string) => text.split(part).length - 1;

it("keeps the old screen while the computer is away, until the new one is drawn", async () => {
  const s = await open("$ make"); s.cut(); s.show(OFFLINE); await pass(60_000); expect(s.text()).toContain("make");
  const next = s.back(); await pass(3_000); expect(s.text()).toContain("make");
  await next.screen("$ test"); expect(s.text()).toContain("test"); expect(s.text()).not.toContain("make");
});

it("carries a sign while what is typed goes out at once", async () => {
  const s = await open("$ "), sign = () => s.container.querySelectorAll("[data-takes-input]").length; expect(sign()).toBe(1);
  s.cut(); expect(sign()).toBe(0); s.show(OFFLINE); const next = s.back(); expect(sign()).toBe(0); await next.screen("$ "); expect(sign()).toBe(1);
});

it("shows each line once after a reconnect, also those above the screen", async () => {
  const lines = Array.from({ length: 80 }, (_, i) => `line-${i};`).join("\r\n"), s = await open(lines);
  for (let i = 0; i < 3; i++) { s.cut(); if (i % 2) s.show(OFFLINE); await s.back().screen(lines + "\r\nmore;"); }
  expect([count(s.text(), "line-0;"), count(s.text(), "line-79;"), count(s.text(), "more;")]).toEqual([1, 1, 1]);
});

it("is at the newest line after a reconnect, and does not offer to go there", async () => {
  const opened = vi.spyOn(XTerm.prototype, "open");
  const lines = Array.from({ length: 80 }, (_, i) => `line-${i};`).join("\r\n"), s = await open(lines), down = () => screen.queryByRole("button", { name: "Scroll to bottom" });
  const term = opened.mock.contexts.at(-1) as XTerm; opened.mockRestore();
  // Without a layout only the buffer itself can be scrolled.
  act(() => (term as unknown as { _core: { _bufferService: { scrollLines(lines: number): void } } })._core._bufferService.scrollLines(-10)); await s.first.output("\r\nnew"); expect(down()).toBeTruthy();
  s.cut(); s.show(OFFLINE); await s.back().screen("$ short"); await pass(100); expect(down()).toBeNull();
});

it("does not take what is typed before the new screen as typed for it", async () => {
  const s = await open("$ "); s.cut(); s.show(OFFLINE); const next = s.back(); await pass(100); s.type("yes"); expect(next.sent).toEqual([]);
  await next.screen("Delete all? "); await pass(100); expect(next.sent).toEqual([]); expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
});

it.each(["new", "older"])("draws nothing of the old connection under the screen of a %s computer", async kind => {
  const s = await open("$ "); act(() => s.first.attached.get("s1")!.onOutput("old line\r\n".repeat(3_000))); s.cut(); const next = s.back();
  if (kind === "older") await older(next, "$ new"); else await next.screen("$ new"); await pass(500);
  expect(s.text()).not.toContain("old line"); expect(s.text()).toContain("$ new");
});

it("goes from the old screen to the new one without an empty one between", async () => {
  const s = await open("$ make"); s.cut(); const next = s.back(); act(() => next.attached.get("s1")!.onScreen(HEAD + "$ test")); expect(s.text()).toContain("make");
  await pass(50); expect(s.text()).toContain("test"); expect(s.text()).not.toContain("make"); act(() => next.attached.get("s1")!.onScreen("")); await pass(50); expect(s.text().trim()).toBe("");
});

it("sends a key at once that is typed in the moment the same screen arrives", async () => {
  const s = await open("$ "); s.cut(); s.show(OFFLINE); const next = s.back(); act(() => next.attached.get("s1")!.onScreen(HEAD + "$ ")); s.type("l"); await pass(100); expect(next.sent).toEqual(["l"]);
});

it("leaves a full-screen program behind when the new screen is a plain one", async () => {
  const s = await open("$ vi\x1b[?1049h\x1b[2Jeditor"); expect(s.text()).toContain("editor"); s.cut(); s.show(OFFLINE);
  await s.back().screen("$ done"); expect(s.text()).toContain("done"); expect(s.text()).not.toContain("editor");
});

it("asks each new connection for the screen, also after a gap that was never shown", async () => {
  const s = await open("$ "); s.cut(); const next = s.back(); expect([...next.attached.keys()]).toEqual(["s1"]);
  expect(next.asks.length).toBe(1);
  await next.screen("$ new"); expect(s.text()).toContain("new"); await next.output(" and more"); expect(s.text()).toContain("new and more");
});

it("does not show another session the screen of the one before while the computer is offline", async () => {
  const s = await open("$ first"); s.cut(); s.show(OFFLINE); s.show({ ...OFFLINE, sessionId: "s2" }); await pass(50); expect(s.text()).not.toContain("first");
  s.type("ls"); const next = s.back({ sessionId: "s2" }); await next.screen("$ second", "s2"); await pass(100);
  expect(s.text()).toContain("second"); expect(next.attached.has("s1")).toBe(false);
});

it("does not draw waiting output of the session before into the next one", async () => {
  const s = await open("$ "); act(() => s.first.attached.get("s1")!.onOutput("late")); s.cut(); s.show({ ...OFFLINE, sessionId: "s2" }); await pass(100);
  expect(s.text()).not.toContain("late");
});

it("sends held text once to the same screen, and asks when the screen is another one", async () => {
  const s = await open("$ "); s.cut(); s.show(OFFLINE); s.type("ls"); expect(screen.getByText("2 characters not sent yet")).toBeTruthy();
  const next = s.back(); await pass(2_000); expect(next.sent).toEqual([]); await next.screen("$ "); await pass(100); expect(next.sent).toEqual(["ls"]);
  s.cut(); s.show(OFFLINE); s.type("secret"); const last = s.back(); await last.screen("Password: "); await pass(100);
  expect(last.sent).toEqual([]); expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
});

it("asks at the same screen too when the computer does not say that it is the same run, or says that it is another one", async () => {
  for (const head of [SCREEN_RESET, SCREEN_RESET + runMark("two")]) {
    const s = await open("$ "); s.cut(); s.show(OFFLINE); s.type("ls"); const next = s.back(); await older(next, `${head}$ `); await pass(100);
    expect(next.sent).toEqual([]); fireEvent.click(screen.getByRole("button", { name: "Send" })); expect(next.sent).toEqual(["ls"]); cleanup();
  }
});

it("stays when the session has ended meanwhile, and does not grow over fifty reconnects", async () => {
  const s = await open("$ "), terminal = s.container.querySelector(".xterm"), parts = s.container.querySelectorAll("*").length;
  for (let i = 0; i < 50; i++) { s.cut(); s.show(OFFLINE); const next = s.back(); await next.screen("$ "); expect(next.attached.size).toBe(1); }
  expect(s.container.querySelector(".xterm")).toBe(terminal); expect(s.container.querySelectorAll("*").length).toBe(parts);
  s.type("x"); await pass(50); s.cut(); s.show(OFFLINE); s.back({ isRunning: false }); await pass(100); expect(s.text()).toContain("$");
});

it("keeps text for a session chosen while the computer is offline, also under the same prompt, until the person sends it", async () => {
  const s = await open("$ "); s.cut(); s.show(OFFLINE); s.show({ ...OFFLINE, sessionId: "s2" }); await pass(50); s.type("ls"); expect(screen.getByText("2 characters not sent")).toBeTruthy();
  const next = s.back({ sessionId: "s2" }); await next.screen("$ ", "s2"); await pass(200); expect(next.sent).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Send" })); expect(next.sent).toEqual(["ls"]);
});

it("asks a new connection once for the screen, and lets typing through as soon as that screen is drawn", async () => {
  const s = await open("$ ", true); s.type("a"); await pass(50); expect(s.first.sent).toEqual(["a"]);
  // The connection stands some time before the page calls the computer online.
  s.cut(); s.show(OFFLINE); const next = s.back(OFFLINE); await pass(500); s.show(); await pass(50); expect(next.asks.length).toBe(1);
  await next.answer("$ make 1"); s.type("ls"); expect(next.sent).toEqual(["ls"]); expect(screen.queryByTestId("held-input")).toBeNull();
  await next.output("\r\n$ make 2"); expect(next.sent).toEqual(["ls"]);
});

it("still holds text typed on the old picture, and compares it with the new screen", async () => {
  const s = await open("$ ", true); s.cut(); s.show(OFFLINE); const next = s.back(OFFLINE); s.type("yes"); s.show(); await pass(100); s.type("!"); expect(next.sent).toEqual([]);
  await next.answer("Delete all? "); expect(next.sent).toEqual([]); expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
});

it("asks again when the person wants the screen again, and for another session", async () => {
  const s = await open("$ ", true); s.cut(); const next = s.back(); await pass(10_100); expect(next.asks.length).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Load again" })); expect(next.asks.length).toBe(2);
  s.show({ sessionId: "s2" }); await pass(50); expect(next.asks.length).toBe(3); expect([...next.attached.keys()]).toEqual(["s2"]);
});

it("asks for the screen of a session that is opened again, also when a connection came while it was shown", async () => {
  const s = await open("$ "); s.cut(); s.show(OFFLINE); s.back(OFFLINE); s.show({ ...OFFLINE, sessionId: "s2" }); await pass(50); const one = s.now(); s.show({ sessionId: "s2" }); await pass(50); expect([...one.attached.keys()]).toEqual(["s2"]);
  const before = one.asks.length; s.show(); await pass(50); expect(one.asks.length).toBe(before + 1); expect([...one.attached.keys()]).toEqual(["s1"]);
});

it("asks again on Load again, also after a connection the page has no new number for", async () => {
  const s = await open("$ "); s.cut(); const next = connection(); s.add(next); await pass(10_100); expect(next.asks.length).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Load again" })); expect(next.asks.length).toBe(2);
});

it("asks again when the computer was called offline for a moment on the same connection", async () => {
  const s = await open("$ "); s.cut(); const next = s.back(); await next.screen("$ "); const before = next.asks.length;
  s.show(OFFLINE); await pass(50); s.show(); await pass(50); expect(next.asks.length).toBe(before + 1);
});

it.each(["$ make", "Delete all? "])("never shows the agent before under the name of the one chosen while the computer was offline (its own screen: %s)", async own => {
  const s = await open("$ one"); s.cut(); s.show(OFFLINE); s.show({ ...OFFLINE, sessionId: "s2" }); await pass(50);
  // The connection stands before the page calls the computer online.
  const next = s.back({ ...OFFLINE, sessionId: "s2" }); await pass(50); expect([...next.attached.keys()]).not.toContain("s1");
  s.type("ls\r"); await pass(50); s.show({ sessionId: "s2" }); await pass(50); expect([...next.attached.keys()]).toEqual(["s2"]);
  await next.screen(own, "s2"); await pass(200); expect(s.text()).toContain(own.trim()); expect(next.sent).toEqual([]); expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
});

it("ends the subscription of an agent when another one is chosen, and when none is", async () => {
  const s = await open("$ one"); s.show({ sessionId: "s2" }); expect([...s.first.attached.keys()]).toEqual(["s2"]); s.show({ sessionId: null }); expect([...s.first.attached.keys()]).toEqual([]);
});

it("still says that the computer does not answer when a new connection falls silent before the page calls it online", async () => {
  const s = await open("$ "), badge = () => screen.queryAllByText("Not responding").length;
  act(() => s.first.attached.get("s1")!.onInputEvent!("stalled")); const shown = badge(); expect(shown).toBeGreaterThan(0);
  s.cut(); s.show(OFFLINE); const next = s.back(OFFLINE); act(() => next.attached.get("s1")!.onInputEvent!("stalled")); s.show(); await pass(50); expect(badge()).toBe(shown);
  s.cut(); s.show(OFFLINE); s.back(); await pass(50); expect(badge()).toBe(0);
});

describe("with a size", () => {
  let size = { cols: 80, rows: 24 }, restore: Array<() => void> = [];
  beforeEach(() => {
    size = { cols: 80, rows: 24 };
    const spies = [vi.spyOn(FitAddon.prototype, "proposeDimensions").mockImplementation(() => size), vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800), vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400)];
    restore = spies.map(spy => () => spy.mockRestore());
  });
  afterEach(() => { for (const undo of restore) undo(); });

  it("tells a new connection the size of the terminal with that one question", async () => {
    const s = await open("$ ", true); s.cut(); s.show(OFFLINE); size = { cols: 40, rows: 30 }; const next = s.back(OFFLINE); s.show(); await pass(50);
    expect(next.asks).toEqual([{ cols: 40, rows: 30 }]); expect(next.sizes).toEqual([]);
  });

  it("says a size that changed before the computer was online again", async () => {
    const s = await open("$ ", true); s.cut(); s.show(OFFLINE); const next = s.back(OFFLINE); size = { cols: 40, rows: 30 }; s.show(); await pass(50);
    expect(next.asks).toEqual([{ cols: 80, rows: 24 }]); expect(next.sizes.at(-1)).toEqual({ cols: 40, rows: 30 });
  });

  it("asks with the real size after a cut in the middle of a redraw", async () => {
    const s = await open("$ "); await older(s.first, "$ "); expect(s.first.sizes.at(-1)).toEqual({ cols: 79, rows: 24 });
    s.cut(); const next = s.back(); await pass(500); expect(next.asks).toEqual([{ cols: 80, rows: 24 }]);
  });

  it("lets an older computer draw its screen anew, also when that came before the computer was online again", async () => {
    const s = await open("$ "); await pass(500); s.cut(); s.show(OFFLINE); const next = s.back(OFFLINE); await older(next, "$ "); await pass(500); expect(next.sizes).toEqual([]);
    s.show(); await pass(500); expect(next.sizes).toEqual([{ cols: 79, rows: 24 }, { cols: 80, rows: 24 }]);
  });
});
