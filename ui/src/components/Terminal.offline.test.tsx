// @vitest-environment jsdom
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { TerminalHandle } from "@/components/Terminal";
import type { TerminalTransportApi } from "@/lib/direct-transport/contract";

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((q: string) => ({
      matches: false, media: q, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
  if (!("ResizeObserver" in globalThis)) {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {} unobserve() {} disconnect() {}
    };
  }
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function makeTransport() {
  return {
    subscribeTerminal: vi.fn(() => () => {}),
    sendInput: vi.fn(),
    sendResize: vi.fn(),
    noteUnsentInput: vi.fn(),
    dismissInputNotice: vi.fn(),
    getMode: vi.fn(() => "centrifugo"),
    onModeChange: vi.fn(() => () => {}),
    getDirectlyReachableBridgeIds: vi.fn(() => []),
    onDirectCommandBridgesChange: vi.fn(() => () => {}),
    onBridgeReachabilityChange: vi.fn(() => () => {}),
    getFallbackReason: vi.fn(() => null),
    dispose: vi.fn(),
  };
}

it("does not attach to an offline computer, blocks input, and attaches once it returns", async () => {
  const { Terminal } = await import("@/components/Terminal");
  const transport = makeTransport();
  const ref = createRef<TerminalHandle>();
  const notice = "laptop is offline (last seen 5m ago). Reconnects automatically.";
  const props = { ref, transport: transport as unknown as TerminalTransportApi, sessionId: "s1", bridgeId: "b1", isRunning: false, shellType: "claude" as const };
  const { rerender } = render(<Terminal {...props} offlineNotice={notice} />);

  expect(screen.getByText(notice)).toBeTruthy();
  expect(transport.subscribeTerminal).not.toHaveBeenCalled();
  act(() => { ref.current?.paste("ls"); }); // the way of the keyboard, through xterm
  expect(screen.getByText("Not connected: your input was not sent")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  act(() => { ref.current?.sendInput("ls\r"); });
  expect(transport.sendInput).not.toHaveBeenCalled();
  expect(screen.getByText("Not connected: your input was not sent")).toBeTruthy();
  expect(transport.noteUnsentInput).toHaveBeenCalledWith("s1", "unsent");

  rerender(<Terminal {...props} isRunning offlineNotice={null} />);
  expect(screen.queryByText(notice)).toBeNull();
  expect(transport.subscribeTerminal).toHaveBeenCalled();
  act(() => { ref.current?.sendInput("ls\r"); });
  expect(transport.sendInput).toHaveBeenCalledWith("s1", "ls\r");
});

it("says when a lost computer waits before the next try, and lets the person ask for it", async () => {
  const { Terminal } = await import("@/components/Terminal");
  const onHurry = vi.fn(), notice = "laptop is offline. Reconnects automatically.";
  const props = { transport: makeTransport() as unknown as TerminalTransportApi, sessionId: "s1", bridgeId: "b1", isRunning: false, offlineNotice: notice, onHurry };
  const { rerender } = render(<Terminal {...props} />);
  expect(screen.queryByRole("button", { name: "Try now" })).toBeNull();
  rerender(<Terminal {...props} waiting="long" />);
  expect(screen.getByText(/broke several times, so ftown waits/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Try now" }));
  expect(onHurry).toHaveBeenCalledOnce();
  rerender(<Terminal {...props} waiting="asked" />);
  expect(screen.getByText("Trying again soon.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try now" })).toBeNull();
});
