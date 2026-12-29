// @vitest-environment jsdom
/** After a reconnect the old screen stays, dimmed, until the new one is there. The real router, a stand-in for the connection. */
import { createRef, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import type { TerminalDataHandlers, TerminalTransportApi } from "@/lib/direct-transport/contract";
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

const LOADING = "Loading the screen", OFFLINE = { offlineNotice: "laptop is offline", isRunning: false };
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
function connection() {
  let handlers: TerminalDataHandlers | undefined, attached = 0; const sent: string[] = [];
  const api = { subscribeTerminal: (_s: string, _b: string, h: TerminalDataHandlers) => { handlers = h; attached++; return () => {}; }, sendInput: (_s: string, data: string) => { sent.push(data); }, sendResize() {}, dispose() {},
    getMode: () => "local", getFallbackReason: () => null, onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {}, getDirectlyReachableBridgeIds: () => ["b1"], onDirectCommandBridgesChange: () => () => {} } as unknown as TerminalTransportApi;
  return { api, sent, attached: () => attached, screen: async (data: string) => { act(() => handlers!.onScreen(HEAD + data)); await pass(50); } };
}
async function open(first = "$ make") {
  const router = new WorkspaceTerminalTransport(), ref = createRef<TerminalHandle>(); let connected = 1, one = connection();
  const element = (props: Partial<ComponentProps<typeof Terminal>> = {}) => <Terminal ref={ref} transport={router} sessionId="s1" bridgeId="b1" isRunning shellType="shell" connection={connected} {...props} />;
  router.add("b1", one.api); const { rerender, container } = render(element()); if (first) await one.screen(first);
  const show = (props?: Partial<ComponentProps<typeof Terminal>>) => rerender(element(props));
  return { router, show, ref, text: () => [...container.querySelectorAll(".xterm-rows")].map(e => e.textContent).join(""), type: (data: string) => act(() => ref.current!.sendInput(data)),
    cut: () => act(() => router.remove("b1")), back: () => { one = connection(); connected++; act(() => router.add("b1", one.api)); show(); return one; } };
}
const LATE = "The screen has not come yet";
const late = () => screen.queryByText(LATE);
const cover = () => screen.queryByText(LOADING);

it("goes on without a gap from offline to loading, and ends with the new screen", async () => {
  const s = await open(); s.cut(); s.show(OFFLINE); expect(screen.getByText("laptop is offline")).toBeTruthy(); expect(cover()).toBeNull(); await pass(5000);
  const next = s.back(); expect(screen.queryByText("laptop is offline")).toBeNull(); expect(cover()).toBeTruthy(); await pass(3000); expect(cover()).toBeTruthy();
  await next.screen("$ make done"); expect(cover()).toBeNull();
});

it("does not flicker when the screen comes within half a second", async () => {
  const s = await open(); s.cut(); const next = s.back(); expect(cover()).toBeNull(); await pass(400); expect(cover()).toBeNull(); await next.screen("$ "); await pass(1000); expect(cover()).toBeNull();
});

it("says it after half a second where nothing was dimmed before", async () => {
  const s = await open(); s.cut(); const next = s.back(); await pass(499); expect(cover()).toBeNull(); await pass(2); expect(cover()).toBeTruthy(); await next.screen("$ "); expect(cover()).toBeNull();
});

it("says nothing at the first opening, nor for a session that has ended", async () => {
  const s = await open(""); await pass(3000); expect(cover()).toBeNull(); cleanup();
  const t = await open(); t.cut(); t.show(OFFLINE); t.back(); t.show({ isRunning: false }); await pass(3000); expect(cover()).toBeNull();
});

it("begins anew when the connection ends once more before the screen came", async () => {
  const s = await open(); s.cut(); s.show(OFFLINE); s.back(); expect(cover()).toBeTruthy(); s.cut(); s.show(OFFLINE); expect(cover()).toBeNull(); const last = s.back(); expect(cover()).toBeTruthy(); await last.screen("$ "); expect(cover()).toBeNull();
});

it("holds what is typed meanwhile, as before", async () => {
  const s = await open("$ "); s.cut(); s.show(OFFLINE); const next = s.back(); s.type("ls"); expect(next.sent).toEqual([]); expect(screen.getByText("2 characters not sent yet")).toBeTruthy();
  await next.screen("$ "); await pass(100); expect(next.sent).toEqual(["ls"]);
});

it("does not count a screen that never came as an old one", async () => {
  const s = await open(""); s.cut(); s.show(OFFLINE); s.back(); await pass(3_000); expect(cover()).toBeNull();
});

it("keeps the words when the connection ends again, until the computer is said to be offline", async () => {
  const s = await open(); s.cut(); s.back(); await pass(600); expect(cover()).toBeTruthy(); s.cut(); expect(cover()).toBeTruthy(); s.show(OFFLINE); expect(cover()).toBeNull();
});

it("is over with the screen: the next short gap does not flicker, and a terminal built anew does not say it", async () => {
  const s = await open(); s.cut(); s.show(OFFLINE); let next = s.back(); await next.screen("$ "); s.cut(); next = s.back(); expect(cover()).toBeNull(); await pass(400); expect(cover()).toBeNull();
  await next.screen("$ "); s.show({ key: "other" } as never); await pass(3_000); expect(cover()).toBeNull();
});

it("says it in a terminal that the page builds anew meanwhile, but not while the computer is away", async () => {
  const s = await open(); s.cut(); s.back(); s.show({ key: "other" } as never); await pass(600); expect(cover()).toBeTruthy(); cleanup();
  const t = await open(); t.cut(); t.show({ key: "other" } as never); await pass(600); expect(cover()).toBeNull();
});

it("does not wait for ever: after ten seconds it says so, and asks again when told to", async () => {
  const s = await open(); s.cut(); s.show(OFFLINE); const next = s.back(); await pass(9_900); expect(cover()).toBeTruthy(); expect(late()).toBeNull(); expect(screen.queryByRole("button", { name: "Load again" })).toBeNull();
  await pass(200); expect(cover()).toBeNull(); expect(late()).toBeTruthy(); const asked = next.attached();
  fireEvent.click(screen.getByRole("button", { name: "Load again" })); expect(next.attached()).toBe(asked + 1); expect(cover()).toBeTruthy(); expect(late()).toBeNull();
  await pass(9_900); expect(late()).toBeNull(); await pass(200); expect(late()).toBeTruthy();
  await next.screen("$ "); expect(late()).toBeNull(); expect(screen.queryByRole("button", { name: "Load again" })).toBeNull();
});

it("stays dimmed after asking again, also where the computer was never said to be offline", async () => {
  const s = await open(); s.cut(); s.back(); await pass(10_100); fireEvent.click(screen.getByRole("button", { name: "Load again" })); expect(cover()).toBeTruthy();
});

it("shows one text at a time, and lets clicks through to what is below", async () => {
  const s = await open(); s.cut(); s.show({ ...OFFLINE, waiting: "long", onHurry: () => {} }); expect(screen.getByRole("button", { name: "Try now" })).toBeTruthy();
  s.back(); s.show({ waiting: "long", onHurry: () => {} }); expect(cover()).toBeTruthy(); expect(screen.queryByText(/broke several times/)).toBeNull(); expect(screen.queryByRole("button", { name: "Try now" })).toBeNull(); expect(cover()!.closest<HTMLElement>("[role=status]")!.style.pointerEvents).toBe("none");
});
