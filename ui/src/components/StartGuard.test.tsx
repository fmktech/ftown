// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { StartGuard } from "@/lib/start-guard";
import { AppCrashed, AppStarted, CopyStartDetails, Opening } from "./StartGuard";

function guard(): StartGuard {
  return window.__ftownStart = { step: vi.fn(), started: vi.fn(), crashed: vi.fn(), note: vi.fn(), recover: vi.fn(), show: vi.fn(), hide: vi.fn(),
    reload: vi.fn(async () => false), details: () => "" };
}
afterEach(() => { cleanup(); vi.useRealTimers(); delete window.__ftownStart; });

it("tells the page that the app is there", () => {
  const page = guard();
  render(<AppStarted />);
  expect(page.started).toHaveBeenCalledTimes(1);
});

it("hands a crash to the page, and shows the sentence itself without it", () => {
  const page = guard(), error = new Error("x");
  const { container, unmount } = render(<AppCrashed error={error} />);
  expect(page.crashed).toHaveBeenCalledWith(error);
  expect(container.textContent).toBe("");
  unmount();
  expect(page.hide).toHaveBeenCalled();
  delete window.__ftownStart;
  render(<AppCrashed error={error} />);
  expect(screen.getByRole("heading").textContent).toBe("ftown has stopped");
  expect(screen.getByRole("button", { name: "Reload" })).toBeDefined();
});

it("offers a reload when a screen waits longer than ten seconds, and says when there is no connection", async () => {
  const page = guard();
  vi.useFakeTimers();
  render(<Opening>Opening…</Opening>);
  await act(() => vi.advanceTimersByTimeAsync(9_000));
  expect(screen.queryByRole("button")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Reload" })); });
  expect(page.reload).toHaveBeenCalled();
  expect(screen.getByText(/No connection/)).toBeDefined();
});

it("copies the note about the last starts, or shows it when the browser does not allow that", async () => {
  guard().details = () => "[the note]";
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    render(<CopyStartDetails />);
    const button = screen.getByRole("button", { name: "Copy start details" });
    await act(async () => { fireEvent.click(button); });
    expect(writeText).toHaveBeenCalledWith("[the note]");
    expect(screen.getByRole("status").textContent).toBe("Copied.");
    expect(screen.queryByText("[the note]")).toBeNull();
    writeText.mockRejectedValueOnce(new Error("denied"));
    await act(async () => { fireEvent.click(button); });
    expect(screen.getByRole("status").textContent).toMatch(/Could not copy/);
    expect(screen.getByText("[the note]")).toBeDefined();
  } finally { vi.unstubAllGlobals(); }
});
