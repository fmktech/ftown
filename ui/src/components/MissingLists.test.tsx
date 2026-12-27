// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MissingLists } from "./MissingLists";

afterEach(() => { cleanup(); vi.useRealTimers(); });
it("names the computers whose sessions are still loading, after a second, and those that failed at once", async () => {
  vi.useFakeTimers();
  render(<MissingLists onRetry={vi.fn()} loading names={["Air", "Studio", "Desk"]} />);
  expect(screen.queryByRole("status")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1100));
  expect(screen.getByRole("status").textContent).toBe("Sessions on Air, Studio and Desk are still loading…");
  expect(screen.queryByRole("button")).toBeNull();
  const retry = vi.fn(); cleanup(); render(<MissingLists onRetry={retry} loading={false} names={["Air"]} />);
  expect(screen.getByRole("status").textContent).toBe("The sessions on Air could not be loaded.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" })); expect(retry).toHaveBeenCalledOnce();
});
