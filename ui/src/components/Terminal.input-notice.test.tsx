// @vitest-environment jsdom
/** What the person sees when typed input cannot be confirmed. Never the input itself: it can be a password. */
import { createRef, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Terminal, missedInputText, type TerminalHandle } from "@/components/Terminal";
import type { HeldInputTerminal, TerminalDataHandlers, TerminalInputEvent, TerminalTransportApi, TerminalTransportMode } from "@/lib/direct-transport/contract";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(cleanup);

const LOST = "Your last input may not have arrived", UNSENT = "Not connected: your input was not sent";

function show(phone = false, mode: TerminalTransportMode = "local", first: Partial<ComponentProps<typeof Terminal>> = {}) {
  let handlers!: TerminalDataHandlers;
  const transport = { subscribeTerminal: (_s: string, _b: string, h: TerminalDataHandlers) => { handlers = h; return () => {}; }, sendInput: vi.fn(), sendResize: vi.fn(), getMode: () => mode, onModeChange: () => () => {},
    getDirectlyReachableBridgeIds: () => [], onDirectCommandBridgesChange: () => () => {}, onBridgeReachabilityChange: () => () => {}, getFallbackReason: () => null, dispose: vi.fn(), dismissInputNotice: vi.fn() };
  const ref = createRef<TerminalHandle>(), onInterrupt = vi.fn();
  const element = (sessionId: string, props: Partial<ComponentProps<typeof Terminal>> = {}) => <Terminal ref={ref} transport={transport as unknown as TerminalTransportApi} workspacePath="Encrypted relay" sessionId={sessionId} bridgeId="b1" isRunning shellType="shell" onInterrupt={onInterrupt}
    phoneBar={phone ? { status: null, menu: details => <ul>{details.map(line => <li key={line}>{line}</li>)}</ul> } : undefined} {...props} />;
  const { rerender, container } = render(element("s1", first));
  return { transport, container, change: (sessionId: string, props?: Partial<ComponentProps<typeof Terminal>>) => rerender(element(sessionId, props)), ref, onInterrupt, emit: (event: TerminalInputEvent) => act(() => handlers.onInputEvent!(event)) };
}

it.each([false, true])("shows a stalled connection in the header until something arrives (phone: %s)", phone => {
  const { emit } = show(phone);
  expect(screen.queryByText(/Not responding/)).toBeNull();
  emit("stalled");
  expect(screen.getAllByText(/Not responding/)).toHaveLength(phone ? 2 : 1); expect(screen.queryByText("Encrypted relay")).toBeNull();
  emit("responding");
  expect(screen.queryByText("Not responding")).toBeNull();
});

it("does not keep 'Not responding' for a connection that recovered while another session was shown", () => {
  const { emit, change } = show();
  emit("stalled"); expect(screen.getByText(/Not responding/)).toBeTruthy();
  change("s2"); change("s1");
  expect(screen.queryByText(/Not responding/)).toBeNull();
  emit("stalled"); expect(screen.getByText(/Not responding/)).toBeTruthy();
});

it("says that input may be lost until later input is confirmed or the line is closed", () => {
  const { emit, transport } = show();
  emit("lost"); expect(screen.getAllByText(LOST)).toHaveLength(1);
  emit("confirmed"); expect(screen.queryByText(LOST)).toBeNull();
  emit("unsent"); expect(screen.getByText(UNSENT)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByText(UNSENT)).toBeNull(); expect(transport.dismissInputNotice).toHaveBeenCalledWith("s1");
});

it("says how much was dropped because it waited too long", () => {
  const { emit, change } = show();
  emit({ dropped: 1377 }); expect(screen.getByText("Not sent in time: 1,377 characters were dropped.")).toBeTruthy(); expect(screen.queryByText(UNSENT)).toBeNull();
  emit({ dropped: 1 }); expect(screen.getByText("Not sent in time: 1 character was dropped.")).toBeTruthy();
  change("s2"); expect(screen.queryByText(/Not sent in time/)).toBeNull();
});

it("hands input without a connection to the transport, which reports it, and does not count it as an interrupt", () => {
  const { transport, ref, onInterrupt } = show(false, "unavailable");
  act(() => ref.current!.sendInput("\x1b"));
  expect(transport.sendInput).toHaveBeenCalledWith("s1", "\x1b"); expect(onInterrupt).not.toHaveBeenCalled();
});

it("says 'Not connected' everywhere on a phone when a stalled connection is gone", () => {
  const { emit } = show(true, "unavailable");
  emit("stalled");
  expect(screen.getByText("Not connected")).toBeTruthy(); expect(screen.queryByText(/Not responding/)).toBeNull();
});

it("shows the line only at the session it is about", () => {
  const offlineNotice = "laptop is offline";
  const { ref, change } = show(false, "local", { offlineNotice });
  act(() => ref.current!.sendInput("x")); expect(screen.getByText(UNSENT)).toBeTruthy();
  change("s2", { offlineNotice }); expect(screen.queryByText(UNSENT)).toBeNull();
  change("s1", { offlineNotice }); expect(screen.getByText(UNSENT)).toBeTruthy();
});

it("does not count scrolling as typing, whatever keys it becomes", () => {
  const { ref, container, transport } = show(false, "local", { shellType: "opencode", offlineNotice: "laptop is offline" });
  const terminal = container.querySelector(".xterm")!;
  fireEvent.wheel(terminal, { deltaY: 40 }); expect(screen.queryByText(UNSENT)).toBeNull();
  fireEvent.keyDown(terminal, { key: "Shift" });
  act(() => ref.current!.sendInput("x")); expect(screen.getByText(UNSENT)).toBeTruthy();
  expect(transport.sendInput).not.toHaveBeenCalled();
  cleanup();
  const online = show(false, "local", { shellType: "opencode" });
  fireEvent.wheel(online.container.querySelector(".xterm")!, { deltaY: 40 });
  expect(online.transport.sendInput).toHaveBeenCalledWith("s1", "\x1b\x05\x1b\x05", false);
});

it("announces the line in a box that was there before, shared with the clipboard lines", () => {
  const { emit, container } = show();
  const box = container.querySelector('[role="status"].absolute')!;
  expect(box.textContent).toBe("");
  emit("lost");
  expect(box.isConnected).toBe(true); expect(box.contains(screen.getByText(LOST))).toBe(true);
});

it("says how much an earlier page did not bring to the computer, until the line is closed", () => {
  let terminal!: HeldInputTerminal; const { transport, change } = show();
  Object.assign(transport, { showTerminal: (_s: string, _b: string, shown: HeldInputTerminal) => { terminal = shown; return () => {}; }, dismissMissedInput: vi.fn() });
  change("s2"); const at = new Date(); at.setHours(14, 2, 0, 0);
  act(() => terminal.missedInput!({ state: "missing", characters: 1377, at: at.getTime() })); expect(screen.getByText("1,377 characters from 14:02 did not arrive.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" })); expect((transport as unknown as { dismissMissedInput: unknown }).dismissMissedInput).toHaveBeenCalledWith("s2");
  act(() => terminal.missedInput!(null)); expect(screen.queryByText(/did not arrive/)).toBeNull();
});

it("claims only what is known about input from an earlier page", () => {
  const at = new Date(2026, 11, 27, 23, 58).getTime(), next = new Date(2026, 11, 28, 0, 5), same = new Date(2026, 11, 27, 23, 59);
  expect(missedInputText({ state: "missing", characters: 1, at }, same)).toBe("1 character from 23:58 did not arrive.");
  expect(missedInputText({ state: "unsure", characters: 9, at }, next)).toBe("Up to 9 characters from yesterday 23:58 may not have arrived.");
  expect(missedInputText({ state: "asking", characters: 9, at }, same)).toBe("9 characters from 23:58 not confirmed yet");
});
