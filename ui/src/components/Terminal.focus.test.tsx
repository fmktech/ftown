// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Terminal } from "@/components/Terminal";
import type { TerminalTransportApi } from "@/lib/direct-transport/contract";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(cleanup);

it("keeps the keyboard when the terminal is mounted anew for a new connection, and takes it from nobody", () => {
  const transport = { subscribeTerminal: () => () => {}, sendInput: vi.fn(), sendResize: vi.fn(), getMode: () => "local", onModeChange: () => () => {}, getFallbackReason: () => null } as unknown as TerminalTransportApi;
  const element = (connection: number, sessionId = "s1") => <><input /><Terminal key={connection} transport={transport} sessionId={sessionId} bridgeId="b1" isRunning shellType="shell" /></>;
  const { container, rerender } = render(element(1));
  const focused = () => container.querySelector(".xterm")!.contains(document.activeElement);
  const focusTerminal = () => act(() => container.querySelector("textarea")!.focus());
  rerender(element(2)); expect(focused()).toBe(false);
  focusTerminal(); expect(focused()).toBe(true);
  rerender(element(3)); expect(focused()).toBe(true);
  rerender(element(4, "s2")); expect(focused()).toBe(false);
  focusTerminal(); act(() => container.querySelector("input")!.focus());
  rerender(element(5, "s2")); expect(document.activeElement).toBe(container.querySelector("input"));
});
it("two terminals made anew at the same moment: the keyboard is again where it was, whichever comes first", () => {
  const transport = { subscribeTerminal: () => () => {}, sendInput: vi.fn(), sendResize: vi.fn(), getMode: () => "local", onModeChange: () => () => {}, getFallbackReason: () => null } as unknown as TerminalTransportApi;
  const both = (connection: number) => <>{["left", "right"].map(id => <div key={id} data-testid={id}><Terminal key={connection} transport={transport} sessionId={id} bridgeId="b1" isRunning shellType="shell" /></div>)}</>;
  const { getByTestId, rerender } = render(both(1)); let connection = 1;
  for (const id of ["left", "right"]) {
    act(() => getByTestId(id).querySelector("textarea")!.focus()); rerender(both(++connection));
    expect(getByTestId(id).querySelector(".xterm")!.contains(document.activeElement)).toBe(true);
  }
});
