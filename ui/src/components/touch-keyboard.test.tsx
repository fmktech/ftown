// @vitest-environment jsdom
/** A real keyboard at a phone or an iPad: its keys go through the field of MobileControlBar and arrive as they do on a computer. */
import { createRef } from "react";
import { createRoot } from "react-dom/client";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { MobileControlBar } from "@/components/MobileControlBar";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import type { SessionClipboard } from "@/hooks/useSessionClipboard";
import type { TerminalDataHandlers, TerminalTransportApi } from "@/lib/direct-transport/contract";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});

let sent: string[], output: TerminalDataHandlers | null;
beforeEach(() => { sent = []; output = null; localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const transport = {
  subscribeTerminal: (_s: string, _b: string, handlers: TerminalDataHandlers) => { output = handlers; return () => { output = null; }; },
  sendInput: (_id: string, data: string) => { sent.push(data); }, sendResize() {}, getMode: () => "direct",
  onModeChange: () => () => {}, getDirectlyReachableBridgeIds: () => [], onDirectCommandBridgesChange: () => () => {},
  onBridgeReachabilityChange: () => () => {}, getFallbackReason: () => null, dispose() {},
} as unknown as TerminalTransportApi;

function Page({ clipboard }: { clipboard?: SessionClipboard }) {
  const terminal = (Page.ref ??= createRef<TerminalHandle>());
  return <>
    <Terminal ref={terminal} transport={transport} sessionId="s1" bridgeId="b1" isRunning shellType="claude" sessionName="One" clipboard={clipboard} />
    <MobileControlBar onSendInput={data => terminal.current?.sendInput(data)} onKey={event => terminal.current?.pressKey(event) ?? false} onPaste={() => {}} onSelectText={() => {}} />
  </>;
}
Page.ref = null as ReturnType<typeof createRef<TerminalHandle>> | null;

const field = () => document.querySelector<HTMLInputElement>('input[aria-label="Terminal input"]')!;
const own = () => document.querySelector<HTMLTextAreaElement>(".xterm textarea")!;
/** Returns whether the browser still does what it does with this key. */
function press(at: HTMLElement, key: string, keyCode: number, more: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more });
  Object.defineProperty(event, "keyCode", { value: keyCode });
  let goesOn = true; act(() => { goesOn = at.dispatchEvent(event); });
  return goesOn;
}
const ctrl = { ctrlKey: true };

const KEYS: [string, string, number, KeyboardEventInit?][] = [
  ["Ctrl+C", "c", 67, ctrl], ["Ctrl+U", "u", 85, ctrl], ["Ctrl+D", "d", 68, ctrl], ["Ctrl+C with Caps Lock", "C", 67, ctrl], ["Ctrl+[", "[", 219, ctrl], ["Ctrl+\\", "\\", 220, ctrl],
  ["Esc", "Escape", 27], ["Tab", "Tab", 9], ["Shift+Tab", "Tab", 9, { shiftKey: true }], ["Up", "ArrowUp", 38], ["Down", "ArrowDown", 40], ["Left", "ArrowLeft", 37], ["Right", "ArrowRight", 39],
  ["Ctrl+Left", "ArrowLeft", 37, ctrl], ["Home", "Home", 36], ["End", "End", 35], ["Delete", "Delete", 46], ["PgUp", "PageUp", 33], ["PgDn", "PageDown", 34], ["F1", "F1", 112],
];
for (const [mode, asks] of [["a shell", "\x1b[?1l"], ["a program that asks for other arrow keys", "\x1b[?1h"]]) {
  it(`every key arrives once, with the same bytes as on a computer: ${mode}`, async () => {
    render(<Page />);
    await act(async () => { output!.onOutput(asks); await new Promise(resolve => setTimeout(resolve, 20)); });
    const arrived = (at: HTMLElement) => KEYS.map(([name, key, code, more]) => { sent.length = 0; const goesOn = press(at, key, code, more); return [name, [...sent], goesOn]; });
    const computer = arrived(own());
    expect(computer.every(([, bytes, goesOn]) => (bytes as string[]).length === 1 && !goesOn)).toBe(true);
    expect(Object.fromEntries(computer.map(([name, bytes]) => [name, bytes]))).toMatchObject({ "Ctrl+C": ["\x03"], "Ctrl+C with Caps Lock": ["\x03"], Esc: ["\x1b"], Tab: ["\t"], Up: [asks.endsWith("h") ? "\x1bOA" : "\x1b[A"] });
    expect(arrived(field())).toEqual(computer);
  });
}

it.each<[string, string, number, KeyboardEventInit?]>([
  ["Cmd+C", "c", 67, { metaKey: true }], ["Cmd+Left", "ArrowLeft", 37, { metaKey: true }], ["AltGr as Ctrl+Alt", "@", 81, { ctrlKey: true, altKey: true }], ["AltGr itself", "AltGraph", 225, { ctrlKey: true, altKey: true }],
  ["a letter", "a", 65], ["a capital", "A", 65, { shiftKey: true }], ["Option with a letter", "ø", 79, { altKey: true }], ["an accent", "Dead", 222],
  ["a character being put together", "Escape", 27, { isComposing: true }], ["the same, by its number", "Tab", 229], ["the keyboard on the glass", "Unidentified", 0], ["Ctrl alone", "Control", 17, ctrl],
])("%s stays with the browser", (_name, key, code, more) => {
  render(<Page />);
  field().value = "´"; // The beginning of a character: it must not be sent before the rest is there.
  expect(press(field(), key, code, more)).toBe(true);
  expect(sent).toEqual([]);
  // An accent key handed to xterm would swallow the next key.
  press(field(), "Escape", 27);
  expect(sent.at(-1)).toBe("\x1b");
});

it.each([["v", "v"], ["v with Caps Lock", "V"], ["the same key without Latin letters", "м"]])("Ctrl+V pastes the text of this device, as before: %s", (_name, key) => {
  render(<Page />);
  expect(press(field(), key, 86, { ...ctrl, code: "KeyV" })).toBe(true);
  expect(sent).toEqual([]);
});

it("on an iPad Ctrl+V does what it does on a Mac, also on a keyboard without Latin letters", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("iPad");
  const read = vi.fn(async () => []);
  Object.defineProperty(navigator, "clipboard", { value: { read }, configurable: true });
  try {
    const view = render(<Page />);
    expect(press(field(), "v", 86, { ...ctrl, code: "KeyV" })).toBe(false);
    expect(sent).toEqual(["\x16"]);
    expect(read).not.toHaveBeenCalled();
    // A computer without a clipboard of its own gets the one of the iPad.
    view.rerender(<Page clipboard={{ hostClipboard: () => false } as unknown as SessionClipboard} />);
    await act(async () => { press(field(), "м", 86, { ...ctrl, code: "KeyV" }); });
    expect(sent).toEqual(["\x16"]);
    expect(read).toHaveBeenCalledTimes(1);
  } finally { Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }); }
});

it("a key goes once, also after the page was drawn again", () => {
  const view = render(<Page />);
  view.rerender(<Page />); view.rerender(<Page />);
  press(field(), "c", 67, ctrl);
  expect(sent).toEqual(["\x03"]);
});

it("what stands in the field goes first, and the key by itself", () => {
  render(<Page />);
  field().value = "sleep 9";
  press(field(), "c", 67, ctrl);
  expect(sent).toEqual(["sleep 9", "\x03"]);
  expect(field().value).toBe("");
});

it("Enter and Backspace go once, as before", () => {
  render(<Page />);
  press(field(), "Enter", 13); press(field(), "Enter", 13, { altKey: true }); press(field(), "Backspace", 8);
  expect(sent).toEqual(["\r", "\r", "\x7f"]);
  // With something in the field it is the browser that takes the last character away.
  field().value = "ab";
  expect(press(field(), "Backspace", 8)).toBe(true);
  expect(sent).toHaveLength(3);
});

it("a key that the terminal does not take is heard once by the page", () => {
  render(<Page />);
  const heard = vi.fn(); document.addEventListener("keydown", heard);
  try { expect(press(field(), "F20", 131)).toBe(true); expect(heard).toHaveBeenCalledTimes(1); } finally { document.removeEventListener("keydown", heard); }
  expect(sent).toEqual([]);
});

it("a shortcut of the page is caught once, and nothing of it goes to the terminal", () => {
  render(<Page />);
  const caught = vi.fn((event: KeyboardEvent) => { if (event.ctrlKey && event.key === "k") { event.preventDefault(); event.stopPropagation(); } });
  window.addEventListener("keydown", caught, true);
  try { press(field(), "k", 75, ctrl); expect(caught).toHaveBeenCalledTimes(1); expect(sent).toEqual([]); } finally { window.removeEventListener("keydown", caught, true); }
});

it("Esc goes to the program and does not also close a menu: React on the document, as on the real page", async () => {
  const closes = vi.fn();
  const root = createRoot(document);
  try {
    await act(async () => { root.render(<html><body><Page /></body></html>); });
    document.addEventListener("keydown", closes);
    press(field(), "Escape", 27);
    expect(sent).toEqual(["\x1b"]);
    expect(closes).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("keydown", closes);
    await act(async () => { root.unmount(); });
  }
});
