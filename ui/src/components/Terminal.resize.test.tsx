// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import type { TerminalDataHandlers, TerminalTransportApi } from "@/lib/direct-transport/contract";
import { SCREEN_REDRAWN, SCREEN_RESET } from "@ftown/protocol/terminal-screen";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

/** Every size the dashboard sends while it opens a terminal, gets its first screen and more, and fits it once more. */
function sizesOnOpening(screen: string) {
  vi.useFakeTimers();
  const sizes: string[] = [];
  let handlers: TerminalDataHandlers;
  const transport = { subscribeTerminal: (_s: string, _b: string, given: TerminalDataHandlers) => { handlers = given; return () => {}; }, sendInput: vi.fn(), sendResize: (_id: string, cols: number, rows: number) => { sizes.push(`${cols}x${rows}`); }, getMode: () => "local", onModeChange: () => () => {}, getFallbackReason: () => null } as unknown as TerminalTransportApi;
  const handle: { current: TerminalHandle | null } = { current: null };
  render(<Terminal ref={handle} transport={transport} sessionId="s1" bridgeId="b1" isRunning shellType="shell" />);
  act(() => { handlers.onScreen(screen); vi.advanceTimersByTime(1_000); });
  // Another viewer opened the session: a screen for everyone.
  act(() => { handlers.onScreen(screen); vi.advanceTimersByTime(1_000); });
  handle.current!.refit();
  act(() => { vi.advanceTimersByTime(1_000); });
  cleanup();
  vi.useRealTimers();
  return sizes;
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

const hasTmux = (() => { try { execFileSync("tmux", ["-V"]); return true; } catch { return false; } })();

// CI has tmux on macOS, where the workflow installs it. The job that builds a release does not, and must not depend on it.
it.skipIf(!hasTmux && !(process.env.CI === "true" && process.platform === "darwin"))("opening a terminal leaves the output of a shell in tmux complete", async ({ signal }) => {
  const sizes = sizesOnOpening(`${SCREEN_RESET}${SCREEN_REDRAWN}text`), real = sizes.at(-1)!, [cols, rows] = real.split("x").map(Number);
  const dir = mkdtempSync(join(tmpdir(), "ftown-open-")), seen = join(dir, "resized");
  const env = { ...process.env, HOME: dir, TERM: "xterm-256color", TMUX: "" };
  const tmux = (...args: string[]) => execFileSync("tmux", ["-S", join(dir, "s"), "-f", "/dev/null", ...args], { env, encoding: "utf8" });
  // Ends with the test, so that a hanging one still stops its tmux.
  const until = async (done: () => boolean) => { while (!done()) { signal.throwIfAborted(); await new Promise(resolve => setTimeout(resolve, 10)); } };
  const screen = () => tmux("capture-pane", "-p", "-t", "t").split("\n").map(line => line.trimEnd());
  // The prompt fills the line exactly; bash notes every change of size.
  writeFileSync(join(dir, "rc"), `PS1='${"p".repeat(cols - 2)}$ '\ntrap 'echo x >> "${seen}"' WINCH\n`);
  try {
    tmux("new-session", "-d", "-s", "t", "-x", String(cols), "-y", String(rows), `bash --rcfile '${join(dir, "rc")}' -i`);
    await until(() => screen()[0].endsWith("$"));
    tmux("send-keys", "-t", "t", "printf 'line%s\\n' 1 2 3", "Enter");
    // The next prompt is there too: the output is finished.
    await until(() => { const lines = screen(); return lines.includes("line3") && lines.lastIndexOf(lines[0]) > lines.indexOf("line3"); });
    let now = real, changes = 0;
    for (const size of sizes) {
      if (now === (now = size)) continue;
      const [x, y] = size.split("x");
      tmux("resize-window", "-t", "t", "-x", x, "-y", y);
      changes++;
      await until(() => existsSync(seen) && readFileSync(seen, "utf8").length >= changes * 2);
    }
    // Answered only after everything above has been drawn.
    tmux("send-keys", "-t", "t", "printf 'end%s\\n' 1", "Enter");
    await until(() => screen().includes("end1"));
    expect(screen().filter(line => /^line\d$/.test(line))).toEqual(["line1", "line2", "line3"]);
  } finally {
    try { tmux("kill-server"); } catch { /* it never started */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
