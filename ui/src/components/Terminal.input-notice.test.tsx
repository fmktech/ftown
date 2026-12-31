// @vitest-environment jsdom
/** What the person sees when typed input cannot be confirmed. Never the input itself: it can be a password. */
import { createRef, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Terminal, lostInputText, missedInputText, type TerminalHandle } from "@/components/Terminal";
import type { HeldInputTerminal, LostInput, TerminalDataHandlers, TerminalInputEvent, TerminalTransportApi, TerminalTransportMode } from "@/lib/direct-transport/contract";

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
  const before = document.body.textContent; emit("unheard"); expect(document.body.textContent).toBe(before);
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

it("names both numbers in one line that stays until the person closes it", () => {
  let lost: LostInput | null = null, changed: (id: string) => void = () => {}; const { transport, change, emit } = show();
  Object.assign(transport, { lostInput: (id: string) => id === "s2" ? lost : null, onLostInputChange: (cb: (id: string) => void) => { changed = cb; return () => {}; },
    dismissInputNotice: vi.fn(() => { lost = null; changed("s2"); }) });
  const set = (next: LostInput | null) => act(() => { lost = next; changed("s2"); });
  change("s2"); emit("lost"); expect(screen.getByText(LOST)).toBeTruthy();
  set({ unsent: 284, maybe: 300, answered: false, at: 0 }); const both = "284 characters were not sent, 300 more may not have arrived.";
  expect(screen.getByText(both)).toBeTruthy(); expect(screen.queryByText(LOST)).toBeNull();
  for (const event of ["confirmed", "unsent", { dropped: 5 }, "lost"] as const) { emit(event); expect(screen.getByText(both)).toBeTruthy(); }
  change("s1"); expect(screen.queryByText(both)).toBeNull(); change("s2"); expect(screen.getByText(both)).toBeTruthy();
  set({ unsent: 294, maybe: 300, answered: false, at: 0 }); expect(screen.getByText("294 characters were not sent, 300 more may not have arrived.")).toBeTruthy();
  set({ unsent: 544, maybe: 0, answered: true, at: 0 }); expect(screen.getByText("544 characters did not arrive.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" })); expect(transport.dismissInputNotice).toHaveBeenCalledWith("s2"); expect(screen.queryByText(/characters|arrived/)).toBeNull();
});

it("claims only what is known about lost input", () => {
  const text = (unsent: number, maybe: number, answered = false) => lostInputText({ unsent, maybe, answered, at: 0 });
  expect(text(1, 0)).toBe("1 character was not sent."); expect(text(1377, 0)).toBe("1,377 characters were not sent.");
  expect(text(0, 1)).toBe("1 character may not have arrived."); expect(text(0, 300)).toBe("300 characters may not have arrived.");
  expect(text(1, 1)).toBe("1 character was not sent, 1 more may not have arrived."); expect(text(3, 2, true)).toBe("3 characters did not arrive, 2 more may not have arrived."); expect(text(1, 0, true)).toBe("1 character did not arrive.");
  expect(lostInputText({ unsent: 2, maybe: 0, answered: false, more: true, at: 0 })).toBe("2 characters were not sent. More was typed and not sent.");
});

it("shows a loss that came while the terminal was put on the page", () => {
  let lost: LostInput | null = null; const { transport, change } = show();
  Object.assign(transport, { lostInput: () => lost, onLostInputChange: () => { lost = { unsent: 2, maybe: 0, answered: false, at: 0 }; return () => {}; } });
  change("s2"); expect(screen.getByText("2 characters were not sent.")).toBeTruthy();
});

it("keeps the notice of lost input when later input has no answer yet", () => {
  const { emit } = show();
  emit("lost"); expect(screen.getByText(new RegExp(LOST))).toBeTruthy();
  emit("unheard"); expect(screen.getByText(new RegExp(LOST))).toBeTruthy();
});

it.each([false, true])("has room for a line between the bar and the screen, and says when it was last used (phone: %s)", phone => {
  let used = () => 0; const strip = (lastUse: () => number) => { used = lastUse; return <p>A quiet line</p>; };
  const { container, ref } = show(phone, "local", { strip }), line = screen.getByText("A quiet line"), screenOf = container.querySelector(".scanlines")!;
  expect(line.compareDocumentPosition(screenOf) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); expect(screenOf.parentElement!.contains(line)).toBe(false);
  expect(screen.getByTestId("terminal-header").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(used()).toBe(-Infinity); const before = Date.now(); act(() => ref.current!.sendInput("a")); expect(used()).toBeGreaterThanOrEqual(before);
});
