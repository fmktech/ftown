// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { MobileControlBar } from "./MobileControlBar";
import { readFileSync } from "node:fs";

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, "clipboard", { value, configurable: true });
}

function setup() {
  const onSendInput = vi.fn();
  const onPaste = vi.fn();
  const onSelectText = vi.fn();
  render(<MobileControlBar onSendInput={onSendInput} onPaste={onPaste} onSelectText={onSelectText} />);
  return { onSendInput, onPaste, onSelectText };
}

afterEach(() => {
  cleanup();
  setClipboard(undefined);
});

describe("MobileControlBar", () => {
  it("key buttons send their bytes", () => {
    const { onSendInput } = setup();
    fireEvent.click(screen.getByLabelText("Control C"));
    fireEvent.click(screen.getByLabelText("Up arrow"));
    expect(onSendInput).toHaveBeenNthCalledWith(1, "\x03");
    expect(onSendInput).toHaveBeenNthCalledWith(2, "\x1b[A");
  });

  it("Paste routes clipboard text to onPaste, never onSendInput", async () => {
    setClipboard({ readText: vi.fn().mockResolvedValue("a\nb") });
    const { onSendInput, onPaste } = setup();
    fireEvent.click(screen.getByLabelText("Paste clipboard into terminal"));
    expect((navigator.clipboard as unknown as { readText: ReturnType<typeof vi.fn> }).readText).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onPaste).toHaveBeenCalledWith("a\nb"));
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it("empty clipboard shows a status and sends nothing", async () => {
    setClipboard({ readText: vi.fn().mockResolvedValue("") });
    const { onSendInput, onPaste } = setup();
    fireEvent.click(screen.getByLabelText("Paste clipboard into terminal"));
    expect(await screen.findByText("Clipboard is empty.")).toBeTruthy();
    expect(onPaste).not.toHaveBeenCalled();
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it("missing clipboard API opens the fallback; Send pastes and closes", () => {
    setClipboard(undefined);
    const { onSendInput, onPaste } = setup();
    fireEvent.click(screen.getByLabelText("Paste clipboard into terminal"));
    const area = screen.getByLabelText("Text to paste") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(area);
    fireEvent.change(area, { target: { value: "hello\nworld" } });
    expect(onPaste).not.toHaveBeenCalled();
    expect(onSendInput).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Send"));
    expect(onPaste).toHaveBeenCalledWith("hello\nworld");
    expect(onSendInput).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Text to paste")).toBeNull();
  });

  it("Cancel closes the fallback without sending", () => {
    setClipboard(undefined);
    const { onSendInput, onPaste } = setup();
    fireEvent.click(screen.getByLabelText("Paste clipboard into terminal"));
    fireEvent.change(screen.getByLabelText("Text to paste"), { target: { value: "x" } });
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.queryByLabelText("Text to paste")).toBeNull();
    expect(onPaste).not.toHaveBeenCalled();
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it("readText rejecting opens the fallback", async () => {
    setClipboard({ readText: vi.fn().mockRejectedValue(new Error("NotAllowedError")) });
    setup();
    fireEvent.click(screen.getByLabelText("Paste clipboard into terminal"));
    expect(await screen.findByLabelText("Text to paste")).toBeTruthy();
  });

  it("native paste on the hidden input goes to onPaste and is prevented", () => {
    const { onSendInput, onPaste } = setup();
    const input = screen.getByLabelText("Terminal input");
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { getData: () => "x\ny" } });
    input.dispatchEvent(ev);
    expect(onPaste).toHaveBeenCalledWith("x\ny");
    expect(ev.defaultPrevented).toBe(true);
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it("native paste with empty clipboardData does nothing", () => {
    const { onSendInput, onPaste } = setup();
    const input = screen.getByLabelText("Terminal input");
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { getData: () => "" } });
    input.dispatchEvent(ev);
    expect(onPaste).not.toHaveBeenCalled();
    expect(onSendInput).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false);
  });

  it("Select calls onSelectText", () => {
    const { onSelectText } = setup();
    fireEvent.click(screen.getByLabelText("Select terminal text to copy"));
    expect(onSelectText).toHaveBeenCalledTimes(1);
  });

  it("typing in the fallback textarea sends nothing until Send", () => {
    setClipboard(undefined);
    const { onSendInput, onPaste } = setup();
    fireEvent.click(screen.getByLabelText("Paste clipboard into terminal"));
    const area = screen.getByLabelText("Text to paste");
    fireEvent.keyDown(area, { key: "Enter" });
    fireEvent.change(area, { target: { value: "abc" } });
    fireEvent.input(area, { target: { value: "abcd" } });
    expect(onSendInput).not.toHaveBeenCalled();
    expect(onPaste).not.toHaveBeenCalled();
  });

  it("readText throwing synchronously opens the fallback", () => {
    setClipboard({ readText: () => { throw new Error("x"); } });
    setup();
    fireEvent.click(screen.getByLabelText("Paste clipboard into terminal"));
    expect(screen.getByLabelText("Text to paste")).toBeTruthy();
  });

  it("Paste key title is the phone-clipboard default", () => {
    setup();
    expect(screen.getByLabelText("Paste clipboard into terminal").getAttribute("title")).toBe(
      "Paste this phone's clipboard into the terminal",
    );
  });

  it("no Host key when onHostPaste is not passed", () => {
    setup();
    expect(screen.queryByLabelText("Paste from host clipboard")).toBeNull();
  });

  it("Host key renders right after the Paste key with the host title", () => {
    setupWithHost();
    const paste = screen.getByLabelText("Paste clipboard into terminal");
    const host = screen.getByLabelText("Paste from host clipboard");
    expect(host.textContent).toBe("Host");
    expect(host.getAttribute("title")).toBe(
      "Paste the host computer's clipboard (Claude Code reads it on Ctrl+V)",
    );
    expect(paste.nextElementSibling).toBe(host);
    expect(host.parentElement).toBe(paste.parentElement);
  });

  it("Host click calls onHostPaste once and nothing else", () => {
    setClipboard({ readText: vi.fn().mockResolvedValue("phone text") });
    const { onSendInput, onPaste, onHostPaste } = setupWithHost();
    fireEvent.click(screen.getByLabelText("Paste from host clipboard"));
    expect(onHostPaste).toHaveBeenCalledTimes(1);
    expect((navigator.clipboard as unknown as { readText: ReturnType<typeof vi.fn> }).readText).not.toHaveBeenCalled();
    expect(onPaste).not.toHaveBeenCalled();
    expect(onSendInput).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Text to paste")).toBeNull();
  });

  it("Host touchEnd calls onHostPaste once and nothing else", () => {
    setClipboard({ readText: vi.fn().mockResolvedValue("phone text") });
    const { onSendInput, onPaste, onHostPaste } = setupWithHost();
    fireEvent.touchEnd(screen.getByLabelText("Paste from host clipboard"));
    expect(onHostPaste).toHaveBeenCalledTimes(1);
    expect((navigator.clipboard as unknown as { readText: ReturnType<typeof vi.fn> }).readText).not.toHaveBeenCalled();
    expect(onPaste).not.toHaveBeenCalled();
    expect(onSendInput).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Text to paste")).toBeNull();
  });
});

function setupWithHost() {
  const onSendInput = vi.fn();
  const onPaste = vi.fn();
  const onSelectText = vi.fn();
  const onHostPaste = vi.fn();
  render(
    <MobileControlBar
      onSendInput={onSendInput}
      onPaste={onPaste}
      onSelectText={onSelectText}
      onHostPaste={onHostPaste}
    />,
  );
  return { onSendInput, onPaste, onSelectText, onHostPaste };
}

describe("narrow phones", () => {
  const css = readFileSync("src/app/globals.css", "utf8");
  const rule = (selector: string) => { const from = css.indexOf(`\n${selector} {`); return from < 0 ? "" : css.slice(from, css.indexOf("}", from)); };
  it("no key has a width of its own, so that all seven of a row stay on the screen", () => {
    render(<MobileControlBar onSendInput={() => {}} onPaste={() => {}} onSelectText={() => {}} onHostPaste={() => {}} />);
    const keys = screen.getAllByRole("button", { hidden: true });
    expect(keys).toHaveLength(14);
    for (const key of keys) { expect(key.style.minWidth).toBe("0px"); expect(key.style.flex).toBe("1 1 0px"); expect(key.classList.contains("mobile-ctrl-btn")).toBe(true); }
  });
  it("every word knows its length, by which its letters get smaller", () => {
    render(<MobileControlBar onSendInput={() => {}} onPaste={() => {}} onSelectText={() => {}} onHostPaste={() => {}} />);
    for (const word of ["ESC", "⇧Tab", "Paste", "Host", "Select", "PgUp", "PgDn"]) expect(screen.getByText(word).style.getPropertyValue("--letters"), word).toBe(String(word.length));
    // A browser that does not know cqw would otherwise take the size of the text around the keys.
    expect(rule(".mobile-ctrl-btn")).toContain("font-size: 13px;"); expect(rule(".mobile-ctrl-btn")).not.toContain("cqw");
    expect(rule("@supports (width: 1cqw)")).toContain("font-size: min(13px, calc(((100cqw + 4px) / var(--keys, 7) - 7px) / (var(--letters, 1) * 0.61)))");
    expect(rule(".mobile-key-row")).toContain("container-type: inline-size");
    expect(document.querySelectorAll(".mobile-key-row > button")).toHaveLength(14);
    // It would take the place of the page for the hidden input, and a phone scrolls to that when the keyboard opens.
    expect(css.match(/\.touch-control-bar \{[^}]*container/)).toBeNull(); expect(screen.getByLabelText("Terminal input").closest(".mobile-key-row")).toBeNull();
  });
  it.each([true, false])("every row knows how many keys it has (Host: %s)", host => {
    render(<MobileControlBar onSendInput={() => {}} onPaste={() => {}} onSelectText={() => {}} onHostPaste={host ? () => {} : undefined} />);
    const rows = [...document.querySelectorAll<HTMLElement>(".mobile-key-row")];
    expect(rows).toHaveLength(2); for (const row of rows) expect(row.style.getPropertyValue("--keys")).toBe(String(row.children.length));
  });
  it("taps between two keys reach one of them", () => { expect(rule(".mobile-ctrl-btn::after")).toContain("inset: -3px"); });
});

it("while text is pasted by hand the keys make room for it, because the keyboard leaves little", () => {
  render(<MobileControlBar onSendInput={() => {}} onPaste={() => {}} onSelectText={() => {}} />);
  const keys = () => [...document.querySelectorAll<HTMLElement>(".mobile-key-row")].filter(row => !row.hidden).length;
  expect(keys()).toBe(2);
  fireEvent.click(screen.getByLabelText("Paste clipboard into terminal"));
  expect(screen.getByLabelText("Text to paste")).toBe(document.activeElement); expect(keys()).toBe(0);
  fireEvent.click(screen.getByText("Cancel")); expect(keys()).toBe(2);
});

it("a terminal that is higher than its box does not lie over what is below it", () => {
  const css = readFileSync("src/app/globals.css", "utf8"), from = css.indexOf("\n.scanlines {");
  expect(css.slice(from, css.indexOf("}", from))).toContain("overflow: hidden;");
});

it("has a first button when it is given one, and the letters of the keys make room for it", () => {
  const onPress = vi.fn(), onSendInput = vi.fn(); render(<MobileControlBar onSendInput={onSendInput} onPaste={() => {}} onSelectText={() => {}} onHostPaste={() => {}} first={{ label: "Back to the map", icon: <svg />, onPress }} />);
  const row = document.querySelectorAll<HTMLElement>(".mobile-key-row")[1]; expect(row.children[0]).toBe(screen.getByRole("button", { name: "Back to the map" }));
  expect(row.style.getPropertyValue("--keys")).toBe(String(row.children.length));
  fireEvent.click(row.children[0]); expect(onPress).toHaveBeenCalledTimes(1); expect(onSendInput).not.toHaveBeenCalled();
});
