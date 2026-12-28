// @vitest-environment jsdom
/** The terminal stays on the page while its computer is away and when it is connected anew. The real router, a stand-in for the connection. */
import { createRef, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Terminal as XTerm } from "@xterm/xterm";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import type { TerminalDataHandlers, TerminalSize, TerminalTransportApi } from "@/lib/direct-transport/contract";
import { WorkspaceTerminalTransport } from "@/lib/pq/workspace-terminal-transport";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const OFFLINE = { offlineNotice: "laptop is offline", isRunning: false };
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
function connection() {
  const attached = new Map<string, TerminalDataHandlers>(), sent: string[] = [], asks: (TerminalSize | undefined)[] = [];
  const api = { subscribeTerminal: (s: string, _b: string, h: TerminalDataHandlers, size?: TerminalSize) => { attached.set(s, h); asks.push(size); return () => { if (attached.get(s) === h) attached.delete(s); }; },
    sendInput: (_s: string, data: string) => { sent.push(data); }, sendResize() {}, dispose() {}, getMode: () => "local", getFallbackReason: () => null, onModeChange: () => () => {},
    onBridgeReachabilityChange: () => () => {}, getDirectlyReachableBridgeIds: () => ["b1"], onDirectCommandBridgesChange: () => () => {} } as unknown as TerminalTransportApi;
  return { api, sent, attached, asks, screen: async (data: string, id = "s1") => { act(() => attached.get(id)!.onScreen("\x1bc" + data)); await pass(50); },
    output: async (data: string, id = "s1") => { act(() => attached.get(id)!.onOutput(data)); await pass(50); } };
}
async function open(first: string) {
  const router = new WorkspaceTerminalTransport(), ref = createRef<TerminalHandle>(); let number = 1, one = connection();
  const element = (props: Partial<ComponentProps<typeof Terminal>> = {}) => <Terminal ref={ref} transport={router} sessionId="s1" bridgeId="b1" isRunning shellType="shell" connection={number} {...props} />;
  router.add("b1", one.api); const { rerender, container } = render(element()); await one.screen(first);
  const show = (props?: Partial<ComponentProps<typeof Terminal>>) => rerender(element(props));
  return { first: one, show, container, text: () => ref.current!.getText(), type: (data: string) => act(() => ref.current!.sendInput(data)),
    cut: () => act(() => router.remove("b1")), back: (props?: Partial<ComponentProps<typeof Terminal>>) => { one = connection(); number++; act(() => router.add("b1", one.api)); show(props); return one; } };
}
/** An older computer sends its screen without a reset at the beginning. */
const older = async (one: ReturnType<typeof connection>, data: string) => { act(() => one.attached.get("s1")!.onScreen(data)); await pass(50); };
const count = (text: string, part: string) => text.split(part).length - 1;

it("keeps the old screen while the computer is away, until the new one is drawn", async () => {
  const s = await open("$ make"); s.cut(); s.show(OFFLINE); await pass(60_000); expect(s.text()).toContain("make");
  const next = s.back(); await pass(3_000); expect(s.text()).toContain("make");
  await next.screen("$ test"); expect(s.text()).toContain("test"); expect(s.text()).not.toContain("make");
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
  const s = await open("$ make"); s.cut(); const next = s.back(); act(() => next.attached.get("s1")!.onScreen("\x1bc$ test")); expect(s.text()).toContain("make");
  await pass(50); expect(s.text()).toContain("test"); expect(s.text()).not.toContain("make"); act(() => next.attached.get("s1")!.onScreen("")); await pass(50); expect(s.text().trim()).toBe("");
});

it("sends a key at once that is typed in the moment the same screen arrives", async () => {
  const s = await open("$ "); s.cut(); s.show(OFFLINE); const next = s.back(); act(() => next.attached.get("s1")!.onScreen("\x1bc$ ")); s.type("l"); await pass(100); expect(next.sent).toEqual(["l"]);
});

it("leaves a full-screen program behind when the new screen is a plain one", async () => {
  const s = await open("$ vi\x1b[?1049h\x1b[2Jeditor"); expect(s.text()).toContain("editor"); s.cut(); s.show(OFFLINE);
  await s.back().screen("$ done"); expect(s.text()).toContain("done"); expect(s.text()).not.toContain("editor");
});

it("asks each new connection for the screen, also after a gap that was never shown", async () => {
  const s = await open("$ "); s.cut(); const next = s.back(); expect([...next.attached.keys()]).toEqual(["s1"]);
  expect(next.asks.length).toBeGreaterThan(1); // the last question is the page's own, which names its size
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
