// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, expect, it } from "vitest";
import { Terminal } from "@/components/Terminal";
import type { HeldInputTerminal, TerminalDataHandlers, TerminalTransportApi } from "@/lib/direct-transport/contract";
import { runMark, SCREEN_RESET } from "@ftown/protocol/terminal-screen";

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
