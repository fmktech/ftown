// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Terminal } from "@/components/Terminal";
import type { HeldInputTerminal, TerminalDataHandlers, TerminalTransportApi } from "@/lib/direct-transport/contract";
import { runMark, SCREEN_REDRAWN, SCREEN_RESET } from "@ftown/protocol/terminal-screen";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(cleanup);

function open() {
  let handlers!: TerminalDataHandlers, seen!: HeldInputTerminal;
  const transport = { subscribeTerminal: (_s: string, _b: string, given: TerminalDataHandlers) => { handlers = given; return () => {}; },
    showTerminal: (_s: string, _b: string, given: HeldInputTerminal) => { seen = given; return () => {}; },
    sendInput() {}, sendResize() {}, getMode: () => "local", onModeChange: () => () => {}, getFallbackReason: () => null } as unknown as TerminalTransportApi;
  render(<Terminal transport={transport} sessionId="s1" bridgeId="b1" isRunning shellType="shell" />);
  const drawn = () => act(() => new Promise<void>(resolve => seen.drawn(resolve)));
  return { now: () => seen.screen(), drawn, handlers: () => handlers,
    async screen(data: string) { act(() => handlers.onScreen(SCREEN_RESET + data)); await drawn(); return seen.screen(); } };
}

it("the same prompt of another run is another screen, that of the same run is not", async () => {
  const t = open(), first = await t.screen(`${runMark("a1")}$ `);
  expect(first).not.toBeNull();
  expect(await t.screen(`${runMark("a1")}$ `)).toBe(first);
  expect(await t.screen(`${runMark("b2")}$ `)).not.toBe(first);
});

it("a run that begins on a line that stays counts from the moment it is drawn", async () => {
  const t = open(), first = await t.screen(`${runMark("a1")}$ `);
  t.handlers().onOutput(`${runMark("b2")}\r$ `);
  expect(t.now()).toBe(first);
  await t.drawn();
  expect(t.now()).not.toBe(first); expect(await t.screen(`${runMark("b2")}$ `)).toBe(t.now());
});

it("a run that is not named is the same as no other one, not even as the next without a name", async () => {
  const t = open(), first = await t.screen("$ ");
  expect(t.now()).toBe(first); // as long as nothing new came
  expect(await t.screen("$ ")).not.toBe(first);
  const named = await t.screen(`${runMark("a1")}$ `);
  expect(await t.screen("$ ")).not.toBe(named);
});

it("another agent's run is no new run of the one before: its size went with the opening", async () => {
  const sizes: string[] = [];
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800), height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  let handlers!: TerminalDataHandlers, seen!: HeldInputTerminal;
  const transport = { subscribeTerminal: (_s: string, _b: string, given: TerminalDataHandlers) => { handlers = given; return () => {}; },
    showTerminal: (_s: string, _b: string, given: HeldInputTerminal) => { seen = given; return () => {}; },
    sendInput() {}, sendResize: (id: string) => { sizes.push(id); }, getMode: () => "local", onModeChange: () => () => {}, getFallbackReason: () => null } as unknown as TerminalTransportApi;
  const of = (id: string) => <Terminal transport={transport} sessionId={id} bridgeId="b1" isRunning shellType="shell" />;
  const screen = async (run: string) => { act(() => handlers.onScreen(SCREEN_RESET + SCREEN_REDRAWN + runMark(run))); await act(() => new Promise<void>(resolve => seen.drawn(resolve))); };
  try {
    const page = render(of("s1"));
    await screen("a1"); sizes.length = 0;
    page.rerender(of("s2"));
    await screen("b2");
    expect(sizes).toEqual([]);
    await screen("c3");
    expect(sizes).toEqual(["s2"]);
  } finally { width.mockRestore(); height.mockRestore(); vi.restoreAllMocks(); }
});
