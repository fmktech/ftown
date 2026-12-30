// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { SessionConfirmDialog } from "./SessionConfirmDialog";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(cleanup);

const base = { sessionId: "s1", name: "Payment form", running: true, working: true };

it("names the session, starts on the safe answer and stops only on the red button", () => {
  const onConfirm = vi.fn(), onClose = vi.fn();
  render(<SessionConfirmDialog {...base} action="stop" onConfirm={onConfirm} onClose={onClose} />);
  const dialog = screen.getByRole("dialog", { name: "Stop “Payment form”?" });
  expect(dialog.textContent).toContain("The work in progress is interrupted.");
  const keep = screen.getByRole("button", { name: "Keep running" });
  expect(document.activeElement).toBe(keep);
  fireEvent.click(keep);
  expect(onConfirm).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(2);
});

it("treats Escape as no", () => {
  const onConfirm = vi.fn(), onClose = vi.fn();
  render(<SessionConfirmDialog {...base} action="stop" onConfirm={onConfirm} onClose={onClose} />);
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onConfirm).not.toHaveBeenCalled();
});

it("says that removing a running session also stops it", () => {
  const { rerender } = render(<SessionConfirmDialog {...base} action="remove" onConfirm={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByRole("dialog", { name: "Remove “Payment form”?" }).textContent).toContain("still running");
  rerender(<SessionConfirmDialog {...base} running={false} working={false} action="remove" onConfirm={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByRole("dialog").textContent).not.toContain("still running");
  expect(screen.getByRole("button", { name: "Keep session" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove session" })).toBeTruthy();
});

it("gives the focus to the session's row when the menu that opened it is gone", () => {
  const view = render(<><div data-session-row="s1"><button data-session-select="">Row</button></div>
    <SessionConfirmDialog {...base} action="remove" onConfirm={vi.fn()} onClose={vi.fn()} /></>);
  view.rerender(<><div data-session-row="s1"><button data-session-select="">Row</button></div></>);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Row" }));
});

it("treats a click outside as no, and a click inside as nothing", () => {
  const onConfirm = vi.fn(), onClose = vi.fn();
  render(<SessionConfirmDialog {...base} action="stop" onConfirm={onConfirm} onClose={onClose} />);
  fireEvent.click(screen.getByText("Stop “Payment form”?"));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("dialog"));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onConfirm).not.toHaveBeenCalled();
});
