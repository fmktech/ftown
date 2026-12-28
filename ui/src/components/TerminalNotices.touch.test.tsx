// @vitest-environment jsdom
/** A finger needs 44 x 44 px. No layout is computed here: this checks that every button on the terminal's notices has the class, and what the class says. */
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HeldInputNotice } from "./HeldInputNotice";
import { TerminalClipboardNotices } from "./TerminalClipboardNotices";

afterEach(cleanup);
const without = () => [...document.querySelectorAll("button")].filter(button => !button.classList.contains("touch-area")).map(button => button.getAttribute("aria-label") ?? button.textContent);
const noop = vi.fn();

it("every button on a notice at the top of the terminal has a touch area", () => {
  render(<TerminalClipboardNotices input="lost" missed="missed" onHideInput={noop} onHideMissed={noop} onHidePaste={noop} onHideCopy={noop} onCopy={noop}
    paste={{ tone: "busy", text: "Sending", sessionId: "s", percent: 4, cancel: noop }} copy={{ kind: "offer", session: "s", text: "x" }} />);
  expect(document.querySelectorAll("button")).toHaveLength(5); expect(without()).toEqual([]);
});

it.each(["waiting", "sending", "unconfirmed"] as const)("every button on the notice for typed text has a touch area (%s)", state => {
  render(<HeldInputNotice view={{ state, characters: 3, canSend: true } as never} text={() => "ls"} onSend={noop} onDiscard={noop} onCopy={noop} />);
  expect(document.querySelectorAll("button")).toHaveLength(state === "waiting" ? 4 : 1); expect(without()).toEqual([]);
});

it("the area is 44 px at least, only where fingers are used, and changes no size", () => {
  const css = readFileSync("src/app/globals.css", "utf8"), from = css.indexOf(".touch-area::after"), rule = css.slice(from, css.indexOf("}", from));
  expect(css.slice(0, from).trimEnd().endsWith("@media (max-width: 767px), (pointer: coarse) {\n  .touch-area { position: relative; }")).toBe(true);
  expect(rule).toContain("position: absolute"); expect(rule).toContain("width: max(100%, 44px)"); expect(rule).toContain("height: max(100%, 44px)");
});
