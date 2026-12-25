// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import type { TerminalTransportApi } from "@/lib/direct-transport/contract";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

/** Every size the dashboard sends while it opens a terminal and fits it once more. */
function sizesOnOpening() {
  vi.useFakeTimers();
  const sizes: { cols: number; rows: number }[] = [];
  const transport = { subscribeTerminal: () => () => {}, sendInput: vi.fn(), sendResize: (_id: string, cols: number, rows: number) => { sizes.push({ cols, rows }); }, getMode: () => "local", onModeChange: () => () => {}, getFallbackReason: () => null } as unknown as TerminalTransportApi;
  const handle: { current: TerminalHandle | null } = { current: null };
  render(<Terminal ref={handle} transport={transport} sessionId="s1" bridgeId="b1" isRunning shellType="shell" />);
  act(() => { vi.advanceTimersByTime(1_000); });
  handle.current!.refit();
  act(() => { vi.advanceTimersByTime(1_000); });
  cleanup();
  vi.useRealTimers();
  return sizes;
}

it("opening a terminal sends its real size and no other", () => {
  const sizes = sizesOnOpening();
  expect(sizes.length).toBeGreaterThan(0);
  expect(new Set(sizes.map(({ cols, rows }) => `${cols}x${rows}`)).size).toBe(1);
});

const hasTmux = (() => { try { execFileSync("tmux", ["-V"]); return true; } catch { return false; } })();

it.skipIf(!hasTmux && process.env.CI !== "true")("opening a terminal leaves the output of a shell in tmux complete", async ({ signal }) => {
  const sizes = sizesOnOpening(), { cols, rows } = sizes.at(-1)!;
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
    let now = `${cols}x${rows}`, changes = 0;
    for (const size of sizes) {
      if (now === (now = `${size.cols}x${size.rows}`)) continue;
      tmux("resize-window", "-t", "t", "-x", String(size.cols), "-y", String(size.rows));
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
