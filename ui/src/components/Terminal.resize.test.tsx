// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import type { TerminalDataHandlers, TerminalTransportApi } from "@/lib/direct-transport/contract";
import { FitAddon } from "@xterm/addon-fit";
import { runMark, SCREEN_REDRAWN, SCREEN_RESET } from "@ftown/protocol/terminal-screen";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

/** jsdom lays nothing out: the box of the terminal and what fits into it are given here. */
function page(first: { cols: number; rows: number } | null) {
  let fits = first, laidOut = () => {};
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => fits ? 800 : 0);
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => fits ? 600 : 0);
  // A hidden box with a height of "100%" gives a size too, and it is nonsense.
  const proposed = vi.spyOn(FitAddon.prototype, "proposeDimensions").mockImplementation(() => fits ?? { cols: 11, rows: 5 });
  vi.spyOn(FitAddon.prototype, "fit").mockImplementation(function (this: FitAddon) {
    const { cols, rows } = this.proposeDimensions()!, term = (this as unknown as { _terminal: { resize(c: number, r: number): void } })._terminal;
    term.resize(cols, rows);
  });
  const observer = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class { constructor(cb: () => void) { laidOut = cb; } observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  const wire: string[] = [];
  let handlers!: TerminalDataHandlers;
  const transport = { subscribeTerminal: (_s: string, _b: string, given: TerminalDataHandlers, size?: { cols: number; rows: number }) => {
    handlers = given; if (size) wire.push(`${size.cols}x${size.rows}`); wire.push("attach"); return () => {}; },
  sendInput: vi.fn(), sendResize: (_id: string, cols: number, rows: number) => { wire.push(`${cols}x${rows}`); }, getMode: () => "local", onModeChange: () => () => {}, getFallbackReason: () => null } as unknown as TerminalTransportApi;
  const handle: { current: TerminalHandle | null } = { current: null };
  render(<Terminal ref={handle} transport={transport} sessionId="s1" bridgeId="b1" isRunning shellType="shell" />);
  return { wire, handle, get handlers() { return handlers; },
    layOut(size: { cols: number; rows: number } | null) { fits = size; act(() => laidOut()); },
    end() { cleanup(); globalThis.ResizeObserver = observer; width.mockRestore(); height.mockRestore(); proposed.mockRestore(); vi.restoreAllMocks(); } };
}

/** Every size the dashboard sends while it opens a terminal, gets its first screen and more, and fits it once more. */
function sizesOnOpening(screen: string) {
  vi.useFakeTimers();
  const p = page({ cols: 80, rows: 24 });
  try {
    act(() => { p.handlers.onScreen(screen); vi.advanceTimersByTime(1_000); });
    // Another viewer opened the session: a screen for everyone.
    act(() => { p.handlers.onScreen(screen); vi.advanceTimersByTime(1_000); });
    p.handle.current!.refit();
    act(() => { vi.advanceTimersByTime(1_000); });
    return p.wire.filter(message => message !== "attach");
  } finally { p.end(); vi.useRealTimers(); }
}

it("opening a terminal sends its real size and no other", () => {
  const sizes = sizesOnOpening(`${SCREEN_RESET}${SCREEN_REDRAWN}text`);
  expect(sizes.length).toBeGreaterThan(0);
  expect(new Set(sizes).size).toBe(1);
});

it("a bridge that does not redraw its screen gets one change of size, for the first screen only", () => {
  const sizes = sizesOnOpening(`${SCREEN_RESET}text`), real = sizes.at(-1)!, [cols, rows] = real.split("x").map(Number);
  expect(sizes.filter(size => size !== real)).toEqual([`${cols - 1}x${rows}`]);
});

it.each([["a desktop", 126, 38], ["a phone", 45, 24]])("%s says its size once more when another run of the program begins, and only then", async (_name, cols, rows) => {
  const p = page({ cols, rows }), focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  let count = 0;
  const sizes = async (come: (text: string) => void) => { const text = `text${++count}`; p.wire.length = 0; come(text); await vi.waitFor(() => expect(p.handle.current!.getText()).toContain(text)); return [...p.wire]; };
  const screen = (run: string) => (text: string) => p.handlers.onScreen(`${SCREEN_RESET}${SCREEN_REDRAWN}${runMark(run)}${text}`);
  const output = (run: string) => (text: string) => p.handlers.onOutput(`${SCREEN_RESET}${runMark(run)}${text}`);
  try {
    expect(await sizes(screen("a1"))).toEqual([]); // it was said on opening
    expect(await sizes(screen("a1"))).toEqual([]);
    expect(await sizes(output("b2"))).toEqual([`${cols}x${rows}`]);
    expect(await sizes(screen("b2"))).toEqual([]);
    expect(await sizes(screen("c3"))).toEqual([`${cols}x${rows}`]);
    focus.mockReturnValue(false); // somebody works on another page
    expect(await sizes(output("d4"))).toEqual([]);
    focus.mockReturnValue(true);
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden"); // another tab, or the screen is off
    expect(await sizes(output("e5"))).toEqual([]);
    visible.mockRestore(); p.layOut(null); // the terminal itself is hidden
    expect(await sizes(output("f6"))).toEqual([]);
  } finally { p.end(); }
});

const hasTmux = (() => { try { execFileSync("tmux", ["-V"]); return true; } catch { return false; } })();

// CI has tmux on macOS, where the workflow installs it. The job that builds a release does not, and must not depend on it.
it.skipIf(!hasTmux && !(process.env.CI === "true" && process.platform === "darwin"))("opening a terminal leaves the output of a shell in tmux complete", async () => {
  const sizes = sizesOnOpening(`${SCREEN_RESET}${SCREEN_REDRAWN}text`), real = sizes.at(-1)!, [cols, rows] = real.split("x").map(Number);
  const dir = mkdtempSync(join(tmpdir(), "ftown-open-")), seen = join(dir, "resized");
  const env = { ...process.env, HOME: dir, TERM: "xterm-256color", TMUX: "", BASH_SILENCE_DEPRECATION_WARNING: "1" };
  const tmux = (...args: string[]) => execFileSync("tmux", ["-S", join(dir, "s"), "-f", "/dev/null", ...args], { env, encoding: "utf8" });
  const screen = () => tmux("capture-pane", "-p", "-t", "t").split("\n").map(line => line.trimEnd());
  // Before the limit of the test itself, so that a failure names its step and shows the screen.
  const deadline = Date.now() + 20_000;
  const until = async (step: string, done: () => boolean) => {
    while (!done()) {
      if (Date.now() > deadline) throw new Error(`Still waiting for ${step}. The screen (${real}):\n${screen().join("\n").trimEnd()}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const prompt = `${"p".repeat(cols - 2)}$`;
  // A shell may say something of its own above the first prompt, as the bash of macOS does.
  const lastLine = () => screen().filter(Boolean).at(-1);
  // The prompt fills the line exactly; bash notes every change of size. It keeps no history: it would write
  // that into the folder while it ends, just when the folder is being removed.
  writeFileSync(join(dir, "rc"), `PS1='${prompt} '\ntrap 'echo x >> "${seen}"' WINCH\nunset HISTFILE\n`);
  try {
    tmux("new-session", "-d", "-s", "t", "-x", String(cols), "-y", String(rows), `bash --rcfile '${join(dir, "rc")}' -i`);
    await until("the first prompt", () => lastLine() === prompt);
    tmux("send-keys", "-t", "t", "printf 'line%s\\n' 1 2 3", "Enter");
    // The next prompt is there too: the output is finished.
    await until("the output and the next prompt", () => screen().includes("line3") && lastLine() === prompt);
    let now = real, changes = 0;
    for (const size of sizes) {
      if (now === (now = size)) continue;
      const [x, y] = size.split("x");
      tmux("resize-window", "-t", "t", "-x", x, "-y", y);
      changes++;
      await until(`the shell to notice ${size}`, () => existsSync(seen) && readFileSync(seen, "utf8").length >= changes * 2);
    }
    // Answered only after everything above has been drawn.
    tmux("send-keys", "-t", "t", "printf 'end%s\\n' 1", "Enter");
    await until("the answer after the changes of size", () => screen().includes("end1"));
    expect(screen().filter(line => /^line\d$/.test(line))).toEqual(["line1", "line2", "line3"]);
  } finally {
    try { tmux("kill-server"); } catch { /* it never started */ }
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it("says its size once, and before it asks for the screen", () => {
  const p = page({ cols: 101, rows: 33 });
  try { expect(p.wire).toEqual(["101x33", "attach"]); } finally { p.end(); }
});

it.each([[80, 24], [101, 33]])("a hidden terminal says no size, and its real one as soon as it is shown: %ix%i", (cols, rows) => {
  const p = page(null);
  try {
    p.handle.current!.refit(); p.layOut(null);
    expect(p.wire).toEqual(["attach"]);
    p.layOut({ cols, rows }); // 80x24 is what xterm has by itself: no change that would be told
    expect(p.wire).toEqual(["attach", `${cols}x${rows}`]);
    p.layOut({ cols, rows }); p.layOut(null); p.layOut({ cols, rows });
    expect(p.wire).toEqual(["attach", `${cols}x${rows}`]);
  } finally { p.end(); }
});

it("a box too small for a terminal is no size", () => {
  const p = page({ cols: 2, rows: 1 });
  try { expect(p.wire).toEqual(["attach"]); } finally { p.end(); }
});

it("a hidden terminal of an older bridge has its screen drawn again once it is shown", () => {
  vi.useFakeTimers();
  const p = page(null);
  try {
    act(() => { p.handlers.onScreen(`${SCREEN_RESET}text`); vi.advanceTimersByTime(1_000); });
    expect(p.wire).toEqual(["attach"]);
    p.layOut({ cols: 80, rows: 24 }); act(() => { vi.advanceTimersByTime(1_000); });
    expect(p.wire).toEqual(["attach", "79x24", "80x24"]);
  } finally { p.end(); }
});
