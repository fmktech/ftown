// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { OUTPUT_SKIPPED, SCREEN_REDRAWN } from "@ftown/protocol/terminal-screen";
import { noteSkippedOutput } from "./skipped-output-note";

beforeAll(() => { window.matchMedia ??= (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia; });

it("marks the empty line above the new screen, without words in the output", async () => {
  const term = new Terminal({ cols: 60, rows: 4, allowProposedApi: true });
  const decorate = vi.spyOn(term, "registerDecoration");
  noteSkippedOutput(term);
  await new Promise<void>(done => term.write(`${SCREEN_REDRAWN}old\r\n\n\n\n\n\x1b[H${OUTPUT_SKIPPED}new`, done));
  expect(decorate).toHaveBeenCalledOnce();
  const { marker } = decorate.mock.calls[0]![0], text = Array.from({ length: term.buffer.active.length }, (_, y) => term.buffer.active.getLine(y)!.translateToString(true));
  expect(text.indexOf("new")).toBe(marker.line + 1);
  expect(text[marker.line]).toBe("");
  expect(text.join("")).toBe("oldnew");
  // What xterm calls to draw it.
  const element = document.createElement("div");
  (decorate.mock.results[0]!.value as unknown as { onRenderEmitter: { fire(element: HTMLElement): void } }).onRenderEmitter.fire(element);
  expect(element.textContent).toBe("Earlier output was skipped on this slow connection");
  term.dispose();
});
