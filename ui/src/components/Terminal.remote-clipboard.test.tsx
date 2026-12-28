// @vitest-environment jsdom
/** Clipboard contract: the clipboard is the one of the computer the person sits at, for copy and for paste. */
import { createRef } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal as XTerm } from "@xterm/xterm";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import { useSessionClipboard } from "@/hooks/useSessionClipboard";
import type { TerminalDataHandlers, TerminalTransportApi } from "@/lib/direct-transport/contract";
import type { Command, CommandResponse, Session, ShellType } from "@/types";

const captured = vi.hoisted(() => ({ instances: [] as unknown[] }));
vi.mock("@xterm/xterm", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@xterm/xterm")>();
  class CapturedTerminal extends mod.Terminal {
    constructor(...args: ConstructorParameters<typeof mod.Terminal>) { super(...args); captured.instances.push(this); }
  }
  return { ...mod, Terminal: CapturedTerminal };
});

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const picture = (name = "image.png") => new File([PNG], name, { type: "image/png" });
const osc = (text: string, selection = "") => `\x1b]52;${selection};${Buffer.from(text, "utf8").toString("base64")}\x07`;
const EMPTY_PASTE = "\x1b[200~\x1b[201~";

let writeText: ReturnType<typeof vi.fn>;
let read: ReturnType<typeof vi.fn>;
let focused: boolean;
beforeEach(() => {
  localStorage.clear(); focused = true;
  writeText = vi.fn().mockResolvedValue(undefined); read = vi.fn();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText, read } });
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
});
afterEach(() => { cleanup(); captured.instances.length = 0; vi.restoreAllMocks(); });

type Handler = (command: Command) => Promise<CommandResponse>;
const stored: Handler = async command => ({ requestId: command.requestId, success: true,
  data: command.type === "upload_session_image" ? { state: "complete", path: `/data/${(command.payload as { uploadId: string }).uploadId.slice(0, 1)}/image.png` } : {} });

/** A bridge that answers uploads only when told to, so a test can look at what happens meanwhile. */
function heldBridge() {
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const handler: Handler = async command => { if (command.type === "upload_session_image") await released; return stored(command); };
  return { handler, release };
}

interface Options { shellType?: ShellType; clipboard?: unknown; handler?: Handler; listed?: boolean; retryDelayMs?: number }
function setup(options: Options = {}) {
  const sent: Array<[string, string]> = []; const commands: Command[] = [];
  const handlers: { current: TerminalDataHandlers | null } = { current: null };
  let mode = "direct";
  const transport = {
    subscribeTerminal: (_s: string, _b: string, h: TerminalDataHandlers) => { handlers.current = h; return () => { handlers.current = null; }; },
    sendInput: (id: string, data: string) => { sent.push([id, data]); }, sendResize: vi.fn(), getMode: () => mode,
    onModeChange: () => () => {}, getDirectlyReachableBridgeIds: () => [], onDirectCommandBridgesChange: () => () => {},
    onBridgeReachabilityChange: () => () => {}, getFallbackReason: () => null, dispose: vi.fn(),
  } as unknown as TerminalTransportApi;
  const listeners = new Set<(response: CommandResponse) => void>();
  const rpc = {
    sendCommand: (command: Command) => { commands.push(command); return (options.handler ?? stored)(command); },
    onResponse: (listener: (response: CommandResponse) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const list = (clipboard: unknown) => act(() => { for (const listener of listeners) listener({ requestId: "l", success: true, data: { bridgeId: "b1", sessions: [] as Session[], ...(clipboard ? { clipboard } : {}) } }); });
  const ref = createRef<TerminalHandle>();
  function Harness({ sessionId, offline, stopped }: { sessionId: string; offline?: boolean; stopped?: boolean }) {
    const clipboard = useSessionClipboard(rpc, options.retryDelayMs ?? 0);
    return <Terminal ref={ref} transport={transport} sessionId={sessionId} bridgeId="b1" isRunning={!stopped} offlineNotice={offline ? "linux-box is offline" : null} shellType={options.shellType ?? "claude"}
      sessionName={`Session ${sessionId}`} bridgeIdentity={{ number: 1, name: "linux-box" }} clipboard={clipboard} />;
  }
  const view = render(<Harness sessionId="s1" />);
  if (options.listed !== false) list("clipboard" in options ? options.clipboard : { images: true, host: false });
  const term = captured.instances.at(-1) as XTerm;
  const write = (data: string) => act(() => new Promise<void>(resolve => term.write(data, resolve)));
  const output = (data: string) => act(async () => { handlers.current!.onOutput(data); await new Promise<void>(resolve => term.write("", resolve)); });
  const paste = (text: string, files: File[] = []) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files, items: [], getData: (type: string) => type === "text/plain" ? text : "" } });
    act(() => { term.textarea!.dispatchEvent(event); });
    return event;
  };
  const ctrlV = (key = "v", code = "KeyV", keyCode = key.toUpperCase().charCodeAt(0)) => {
    const event = new KeyboardEvent("keydown", { key, code, keyCode, ctrlKey: true, bubbles: true, cancelable: true });
    act(() => { term.textarea!.dispatchEvent(event); });
    return event;
  };
  return { ...view, ref, sent, commands, handlers, term, write, output, paste, ctrlV, list, setMode: (value: string) => { mode = value; },
    use: () => fireEvent.pointerDown(term.element!), select: (id: string) => view.rerender(<Harness sessionId={id} />),
    change: (state: { offline?: boolean; stopped?: boolean }) => view.rerender(<Harness sessionId="s1" {...state} />), bytes: () => sent.map(([, data]) => data) };
}
const notice = (text: string | RegExp) => screen.findByText(text);

describe("paste", () => {
  it("uploads an image to the session's computer and pastes the path, never the empty paste", async () => {
    const bridge = heldBridge(); const t = setup(bridge); await t.write("\x1b[?2004h");
    const event = t.paste("", [picture()]);
    expect(event.defaultPrevented).toBe(true);
    await notice("Sending image to linux-box…");
    bridge.release();
    await notice("Image pasted");
    expect(t.commands.map(c => c.type)).toEqual(["upload_session_image"]);
    expect(t.commands[0].payload).toMatchObject({ bridgeId: "b1", sessionId: "s1", totalBytes: PNG.length });
    expect(t.bytes()).toEqual([expect.stringMatching(/^\x1b\[200~\/data\/.\/image\.png\x1b\[201~$/)]);
  });

  it("pastes several images as several paths", async () => {
    const bridge = heldBridge(); const t = setup(bridge);
    t.paste("", [picture("a.png"), picture("b.png")]);
    await notice("Sending image 1 of 2 to linux-box…");
    bridge.release();
    await notice("2 images pasted");
    expect(t.bytes()).toEqual([expect.stringMatching(/^\/data\/.\/image\.png \/data\/.\/image\.png$/)]);
  });

  it("keeps text pastes as they are, and takes the file when the text is only its name", async () => {
    const t = setup();
    t.paste("some\ntext", [picture()]);
    expect(t.bytes()).toEqual(["some\rtext"]); expect(t.commands).toEqual([]);
    t.paste("shot.png", [picture("shot.png")]);
    await notice("Image pasted");
    expect(t.bytes()).toHaveLength(2); expect(t.bytes()[1]).toMatch(/^\/data\//);
  });

  it("sends nothing for an empty clipboard or a file that is not an image", async () => {
    const t = setup(); await t.write("\x1b[?2004h");
    t.paste("", []);
    t.paste("", [new File(["%PDF-1.7"], "a.pdf", { type: "application/pdf" })]);
    await notice("Only PNG, JPEG, GIF and WebP images can be pasted.");
    expect(t.bytes()).toEqual([]); expect(t.bytes()).not.toContain(EMPTY_PASTE); expect(t.commands).toEqual([]);
  });

  it("lets the person type while the image is on its way", async () => {
    const bridge = heldBridge(); const t = setup(bridge);
    t.paste("", [picture()]);
    await notice("Sending image to linux-box…");
    act(() => { t.term.input("abc", true); });
    expect(t.bytes()).toEqual(["abc"]);
    bridge.release(); await notice("Image pasted");
    expect(t.bytes()).toHaveLength(2);
  });

  it("delivers to the session where the paste began, also after a switch", async () => {
    const bridge = heldBridge(); const t = setup(bridge);
    await t.write("\x1b[?2004h");
    t.paste("", [picture()]);
    await notice("Sending image to linux-box…");
    t.select("s2"); bridge.release();
    await notice("Image pasted into Session s1");
    expect(t.sent).toEqual([]);
    expect(t.commands.at(-1)).toMatchObject({ type: "paste_session_images", payload: { bridgeId: "b1", sessionId: "s1", bracketed: true, uploadIds: [(t.commands[0].payload as { uploadId: string }).uploadId] } });
  });

  it("keeps the order of two pastes when the first one takes longer", async () => {
    let release!: () => void; const released = new Promise<void>(resolve => { release = resolve; });
    const t = setup({ handler: async command => {
      const { totalBytes } = command.payload as { totalBytes: number };
      if (totalBytes === PNG.length) await released;
      return { requestId: command.requestId, success: true, data: { state: "complete", path: `/data/${totalBytes}.png` } };
    } });
    const second = new File([PNG, "more"], "b.png"); const readSecond = vi.spyOn(second, "arrayBuffer");
    t.paste("", [picture()]);
    await notice("Sending image to linux-box…");
    t.paste("", [second]);
    await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
    expect(readSecond).not.toHaveBeenCalled(); expect(t.bytes()).toEqual([]);
    release();
    await waitFor(() => expect(t.bytes()).toEqual([`/data/${PNG.length}.png`, `/data/${PNG.length + 4}.png`]));
  });

  it("keeps the order of pastes in one session, and does not let one session hold up another", async () => {
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    const t = setup({ handler: async command => {
      const { sessionId, totalBytes } = command.payload as { sessionId: string; totalBytes: number };
      if (sessionId === "s1" && totalBytes === PNG.length) await held;
      return { requestId: command.requestId, success: true, data: { state: "complete", path: `/data/${sessionId}-${totalBytes}.png` } };
    } });
    t.paste("", [picture()]);
    t.paste("", [new File([PNG, "more"], "b.png")]);
    await waitFor(() => expect(t.commands).toHaveLength(1));
    t.select("s2"); t.paste("", [picture()]);
    await waitFor(() => expect(t.bytes()).toEqual([`/data/s2-${PNG.length}.png`]));
    t.select("s1"); release();
    await waitFor(() => expect(t.bytes().slice(1)).toEqual([`/data/s1-${PNG.length}.png`, `/data/s1-${PNG.length + 4}.png`]));
  });

  it("keeps the error of one session when a paste into another one succeeds, until its own next paste", async () => {
    let full = true;
    const t = setup({ handler: async command => (command.payload as { sessionId: string }).sessionId === "s1" && full
      ? { requestId: command.requestId, success: false, error: "RAW", data: { code: "session_unavailable" } } : stored(command) });
    t.paste("", [picture()]);
    await notice("Session s1 is no longer running. The image was not pasted.");
    t.select("s2"); t.paste("", [picture()]);
    await waitFor(() => expect(t.bytes()).toHaveLength(1));
    expect(screen.getByText("Session s1 is no longer running. The image was not pasted.")).toBeTruthy();
    full = false; t.select("s1"); t.paste("", [picture()]);
    await notice("Image pasted");
  });

  it("shows how far the image is, and Cancel stops it without a message and without a paste", async () => {
    const big = new Uint8Array(200_000); big.set(PNG); const answers: Array<() => void> = []; let received = 0;
    const t = setup({ clipboard: { images: true, host: false, unitBytes: 8192 }, handler: command => new Promise(resolve => {
      const payload = command.payload as { dataBase64?: string; cancel?: boolean };
      if (payload.cancel) { resolve({ requestId: command.requestId, success: true, data: { state: "cancelled" } }); return; }
      answers.push(() => { received += Buffer.from(payload.dataBase64!, "base64").length; resolve({ requestId: command.requestId, success: true, data: { state: "partial", received } }); });
    }) });
    t.paste("", [new File([big], "a.png")]);
    await notice("Sending image to linux-box…"); expect(screen.getByText("0 %")).toBeTruthy();
    await waitFor(() => expect(answers.length).toBeGreaterThan(0));
    await act(async () => { answers.shift()!(); }); await notice(/^[1-9]\d* %$/);
    const button = screen.getByRole("button", { name: "Cancel" }); expect(fireEvent.mouseDown(button)).toBe(false); fireEvent.click(button);
    await waitFor(() => expect(screen.queryByText(/Sending image/)).toBeNull());
    expect(t.commands.at(-1)).toMatchObject({ type: "upload_session_image", payload: { bridgeId: "b1", sessionId: "s1", cancel: true } });
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull(); expect(t.bytes()).toEqual([]);
  });

  it("a paste that waits behind a cancelled one goes on", async () => {
    let first = true;
    const t = setup({ handler: command => first ? (first = false, new Promise(() => {})) : stored(command) });
    t.paste("", [picture()]); await notice("Sending image to linux-box…"); t.paste("", [picture()]);
    await waitFor(() => expect(t.commands).toHaveLength(1)); // cancelled before that, the first command would be the second paste's
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await notice("Image pasted"); expect(t.bytes()).toHaveLength(1);
  });

  it.each([
    ["session_unavailable", "Session s1 is no longer running. The image was not pasted."],
    ["permission_denied", "This browser is not allowed to type into sessions on linux-box."],
  ])("says so when the session or computer cannot take it (%s)", async (code, text) => {
    const t = setup({ handler: async command => ({ requestId: command.requestId, success: false, error: "RAW", data: { code } }) });
    t.paste("", [picture()]);
    await notice(text);
    expect(t.bytes()).toEqual([]); expect(screen.queryByText(/RAW/)).toBeNull();
  });

  it("goes on trying while the computer is away, and says so when it stays away", async () => {
    const t = setup({ retryDelayMs: 1000, handler: async command => ({ requestId: command.requestId, success: false, error: "RAW", data: { code: "no_data_connection" } }) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      t.paste("", [picture()]);
      // Reading the image and its checksum take real time. The artificial clock may only run once the first try has gone.
      const until = performance.now() + 10_000; // real time: without a first try the test ends here, and gives the clock back
      while (!t.commands.length && performance.now() < until) await act(() => new Promise<void>(resolve => { setImmediate(resolve); }));
      expect(t.commands).not.toHaveLength(0);
      const pass = async (ms: number) => { for (let i = 0; i < ms; i += 500) await act(() => vi.advanceTimersByTimeAsync(500)); };
      await pass(60_000); expect(screen.getByText("Sending image to linux-box…")).toBeTruthy();
      await pass(20_000); expect(screen.getByText("linux-box cannot be reached. The image was not pasted.")).toBeTruthy();
    } finally { vi.useRealTimers(); }
    expect(t.bytes()).toEqual([]); expect(screen.queryByText(/RAW/)).toBeNull();
  });

  it("says so, and sends nothing, when the computer is offline", async () => {
    const t = setup(); t.change({ offline: true });
    t.paste("", [picture()]);
    await notice("linux-box cannot be reached. The image was not pasted.");
    expect(t.commands).toEqual([]); expect(t.bytes()).toEqual([]);
  });

  it("does not claim a paste when the session ended during the upload", async () => {
    const held = heldBridge();
    const t = setup({ handler: async command => command.type === "paste_session_images"
      ? { requestId: command.requestId, success: false, error: "RAW", data: { code: "session_unavailable" } } : held.handler(command) });
    t.paste("", [picture()]);
    await notice("Sending image to linux-box…");
    t.change({ stopped: true }); held.release();
    await notice("Session s1 is no longer running. The image was not pasted.");
    expect(t.bytes()).toEqual([]);
  });

  it("asks for an update when the bridge cannot receive images", async () => {
    const t = setup({ clipboard: undefined });
    t.paste("", [picture()]);
    await notice("Update ftown on linux-box to paste images there.");
    expect(t.commands).toEqual([]); expect(t.bytes()).toEqual([]);
  });
});

describe("Ctrl+V", () => {
  const onMac = () => vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const items = (values: Record<string, Blob>) => [{ types: Object.keys(values), getType: async (type: string) => values[type] }];

  it.each<[string, ShellType, unknown]>([
    ["a host with a clipboard", "claude", { images: true, host: true }],
    ["a bridge that does not report it", "claude", undefined],
    ["a bridge that does not know it yet", "claude", { images: true }],
    ["a plain shell", "shell", { images: true, host: false }],
    ["another agent", "codex", { images: true, host: false }],
  ])("stays the program's key for %s", (_name, shellType, clipboard) => {
    onMac(); const t = setup({ shellType, clipboard });
    t.ctrlV();
    expect(t.bytes()).toEqual(["\x16"]); expect(read).not.toHaveBeenCalled();
  });

  it.each<ShellType>(["claude", "zai"])("reads this computer's clipboard for %s on a host without one", async shellType => {
    onMac(); const t = setup({ shellType });
    read.mockResolvedValue(items({ "image/png": new Blob([PNG], { type: "image/png" }) }));
    expect(t.ctrlV().defaultPrevented).toBe(true);
    await notice("Image pasted");
    expect(t.bytes()).toEqual([expect.stringMatching(/^\/data\//)]);
    read.mockResolvedValue(items({ "text/plain": new Blob(["hello"]), "image/png": new Blob([PNG]) }));
    t.ctrlV();
    await waitFor(() => expect(t.bytes().at(-1)).toBe("hello"));
  });

  it("follows the letter on the key, and its position only where the layout has no Latin letters", async () => {
    onMac(); const t = setup(); read.mockResolvedValue(items({ "text/plain": new Blob(["hello"]) }));
    t.ctrlV("k", "KeyV");
    expect(t.bytes()).toEqual(["\x0b"]); expect(read).not.toHaveBeenCalled();
    t.ctrlV("v", "Period"); expect(read).toHaveBeenCalledTimes(1);
    t.ctrlV("м", "KeyV", 86); expect(read).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(t.bytes()).toEqual(["\x0b", "hello", "hello"]));
  });

  it.each<ShellType>(["claude", "zai", "kimi", "deepseek", "fireworks"])("pastes from here for %s, which runs Claude Code", async shellType => {
    onMac(); const t = setup({ shellType }); read.mockResolvedValue(items({ "text/plain": new Blob(["hello"]) }));
    t.ctrlV();
    await waitFor(() => expect(t.bytes()).toEqual(["hello"]));
  });

  it.each<ShellType>(["kimi-code", "codex", "shell"])("stays the program's own key for %s", shellType => {
    onMac(); const t = setup({ shellType });
    t.ctrlV();
    expect(t.bytes()).toEqual(["\x16"]); expect(read).not.toHaveBeenCalled();
  });

  it("says so when the text arrives after a switch to another session", async () => {
    onMac(); const t = setup(); let deliver!: (value: unknown) => void;
    read.mockReturnValue(new Promise(resolve => { deliver = resolve; }));
    t.ctrlV(); t.select("s2"); deliver(items({ "text/plain": new Blob(["hello"]) }));
    await notice("Session s1 is no longer shown. The text was not pasted.");
    expect(t.bytes()).toEqual([]);
  });

  it("says so when the session ended before the text arrived", async () => {
    onMac(); const t = setup(); let deliver!: (value: unknown) => void;
    read.mockReturnValue(new Promise(resolve => { deliver = resolve; }));
    t.ctrlV(); t.change({ stopped: true }); deliver(items({ "text/plain": new Blob(["hello"]) }));
    await notice("Session s1 cannot take input now. The text was not pasted.");
    expect(t.bytes()).toEqual([]);
  });

  it("points to Cmd+V when the browser refuses", async () => {
    onMac(); const t = setup();
    read.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    t.ctrlV();
    await notice("The browser did not allow reading the clipboard. Press Cmd+V to paste.");
    expect(t.bytes()).toEqual([]);
  });

  it("leaves the key to the browser's own paste on Linux and Windows", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const t = setup();
    expect(t.ctrlV().defaultPrevented).toBe(false);
    expect(t.bytes()).toEqual([]); expect(read).not.toHaveBeenCalled();
  });
});

describe("copy", () => {
  it("copies by itself while the person uses this terminal, and confirms it", async () => {
    const t = setup(); t.use();
    await t.output(osc("copié ✓"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("copié ✓");
    await notice("Copied");
    expect(t.bytes()).toEqual([]);
  });

  it("never answers a read request", async () => {
    const t = setup(); t.use();
    await t.output("\x1b]52;c;?\x07\x1b]52;;?\x1b\\");
    expect(t.bytes()).toEqual([]); expect(writeText).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
  });

  it.each<[string, (t: ReturnType<typeof setup>) => void]>([
    ["the page has no focus", t => { t.use(); focused = false; }],
    ["the page is in the background", t => { t.use(); vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden"); }],
    ["the terminal was not used", () => {}],
    ["the terminal was used a while ago", t => { t.use(); const later = Date.now() + 6_000; vi.spyOn(Date, "now").mockReturnValue(later); }],
    ["the terminal is hidden", t => { t.use(); (t.term.element!.parentElement as unknown as { checkVisibility: () => boolean }).checkVisibility = () => false; }],
    ["only another session was used", t => { t.use(); t.select("s2"); }],
  ])("asks first when %s", async (_name, prepare) => {
    const t = setup(); prepare(t);
    await t.output(osc("héllo🙂"));
    expect(writeText).not.toHaveBeenCalled();
    await notice(/^Session s[12] wants to copy 6 characters$/);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("héllo🙂");
    await notice("Copied");
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it("asks when the browser refuses", async () => {
    writeText.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    const t = setup(); t.use();
    await t.output(osc("x"));
    await notice("Session s1 wants to copy 1 character");
  });

  it("follows the setting: always ask, or off", async () => {
    localStorage.setItem("ftown:terminalCopy", JSON.stringify("ask"));
    const asking = setup(); asking.use(); await asking.output(osc("x"));
    await notice("Session s1 wants to copy 1 character"); expect(writeText).not.toHaveBeenCalled();
    cleanup();
    localStorage.setItem("ftown:terminalCopy", JSON.stringify("off"));
    const off = setup(); off.use(); await off.output(osc("x"));
    expect(screen.queryByText(/wants to copy/)).toBeNull(); expect(writeText).not.toHaveBeenCalled();
  });

  it("does not copy again from a resync or replayed history", async () => {
    const t = setup(); t.use();
    await act(async () => { t.handlers.current!.onScreen(`history ${osc("old")}`); t.handlers.current!.onOutput(osc("new")); await new Promise<void>(resolve => t.term.write("", resolve)); });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("new");
  });

  it("does not carry a request over to another session", async () => {
    const t = setup(); await t.output(osc("x"));
    await notice(/wants to copy/);
    t.select("s2");
    expect(screen.queryByText(/wants to copy/)).toBeNull();
  });

  it("refuses very large text", async () => {
    const t = setup(); t.use();
    await t.output(osc("a".repeat(1_000_001)));
    await notice("Session s1 tried to copy more text than allowed.");
    expect(writeText).not.toHaveBeenCalled();
  });

  it("lets Option+drag select on a Mac, without Option+click moving a program's cursor", async () => {
    const t = setup();
    expect(t.term.options.macOptionClickForcesSelection).toBe(true);
    t.use(); expect(t.term.options.altClickMovesCursor).toBe(true);
    await t.write("\x1b[?1000h"); t.use(); expect(t.term.options.altClickMovesCursor).toBe(false);
  });
});

it("keeps the copy setting in this browser and survives a bad value", () => {
  localStorage.setItem("ftown:terminalCopy", JSON.stringify("nonsense"));
  const rpc = { sendCommand: vi.fn(), onResponse: () => () => {} };
  const { result } = renderHook(() => useSessionClipboard(rpc));
  expect(result.current.copyMode).toBe("auto");
  act(() => { result.current.setCopyMode("off"); });
  expect(JSON.parse(localStorage.getItem("ftown:terminalCopy")!)).toBe("off");
});
