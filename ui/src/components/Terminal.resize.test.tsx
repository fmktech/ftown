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
