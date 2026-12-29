// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, expect, it } from "vitest";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import type { HeldInputTerminal, TerminalDataHandlers, TerminalTransportApi } from "@/lib/direct-transport/contract";
import { SCREEN_ENDED, SCREEN_REDRAWN, SCREEN_RESET } from "@ftown/protocol/terminal-screen";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(cleanup);

/** A terminal that has shown `text`, then signs on again and gets `screen`. */
async function after(text: string, isRunning: boolean, screen: string) {
  let handlers!: TerminalDataHandlers, seen!: HeldInputTerminal;
  const transport = { subscribeTerminal: (_s: string, _b: string, given: TerminalDataHandlers) => { handlers = given; return () => {}; },
    showTerminal: (_s: string, _b: string, given: HeldInputTerminal) => { seen = given; return () => {}; },
    sendInput() {}, sendResize() {}, getMode: () => "local", onModeChange: () => () => {}, getFallbackReason: () => null } as unknown as TerminalTransportApi;
  const handle: { current: TerminalHandle | null } = { current: null };
  const page = (runs: boolean, connection: number) => <Terminal ref={handle} transport={transport} connection={connection} sessionId="s1" bridgeId="b1" isRunning={runs} shellType="shell" />;
  const { rerender } = render(page(true, 1)), shown = () => handle.current!.getText().trim();
  const drawn = () => new Promise<void>(resolve => seen.drawn(resolve));
  await act(async () => { handlers.onScreen(SCREEN_RESET + text); await drawn(); });
  expect(shown()).toBe(text);
  rerender(page(isRunning, 2));
  await act(async () => { handlers.onScreen(screen); await drawn(); });
  const stands = shown(), compared = seen.screen();
  await act(async () => { handlers.onOutput("new"); await drawn(); });
  return { stands, compared, then: shown() };
}

it.each([["", false], [SCREEN_RESET, false], [SCREEN_RESET + SCREEN_ENDED, true], [SCREEN_RESET + SCREEN_REDRAWN + SCREEN_ENDED, false]])("nothing is left of an ended program at the computer: what the page shows stays until there is something new (%j)", async (empty, runs) => {
  // Nothing is typed for a screen the computer does not have, so it is no screen to compare with.
  expect(await after("fatal: disk full", runs, empty)).toEqual({ stands: "fatal: disk full", compared: null, then: "new" });
});
it("the last screen of an ended program replaces what the page shows", async () => {
  const { stands, compared } = await after("half", false, `${SCREEN_RESET}${SCREEN_ENDED}half and end`);
  expect(stands).toBe("half and end"); expect(compared).not.toBeNull();
});
it("a program that runs and shows nothing is shown like that", async () => { expect(await after("old", true, SCREEN_RESET)).toMatchObject({ stands: "", then: "new" }); });
