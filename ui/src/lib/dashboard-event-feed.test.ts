// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { DashboardEventPositions } from "./dashboard-event-feed";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); sessionStorage.clear(); });

it("a reloaded tab resumes only its own recently acknowledged bridge position, including a pending consumer", () => {
  const first = new DashboardEventPositions("account-a");
  first.snapshot("studio", { epoch: "boot-a", cursor: 8 });
  first.save("studio", { epoch: "boot-a", cursor: 12 }, 11);
  expect(first.get("studio")?.cursor).toBe(12);
  const reload = new DashboardEventPositions("account-a");
  reload.snapshot("studio", { epoch: "boot-a", cursor: 17 });
  expect(reload.get("studio")).toEqual({ epoch: "boot-a", cursor: 11 });
  expect(reload.get("air")).toBeNull();
  expect(new DashboardEventPositions("account-b").get("studio")).toBeNull();
  reload.snapshot("studio", { epoch: "boot-b", cursor: 1 });
  expect(reload.get("studio")).toEqual({ epoch: "boot-b", cursor: 1 });
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 10 * 60_000);
  expect(new DashboardEventPositions("account-a").get("studio")).toBeNull();
});

it("an authenticated session snapshot starts the feed when browser storage is unavailable", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("disabled"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disabled"); });
  const tab = new DashboardEventPositions("account-a");
  tab.snapshot("studio", { epoch: "start", cursor: 5 });
  expect(tab.get("studio")).toEqual({ epoch: "start", cursor: 5 });
});
