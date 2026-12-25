// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { answered, STORAGE_WAIT_SECONDS, StorageSilentError } from "./storage-wait";
import { listDevices } from "./pq/device-store";

let visibility: DocumentVisibilityState = "visible";
beforeEach(() => {
  vi.useFakeTimers(); visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("gives up on a silent storage, counting only the seconds the page is visible", async () => {
  const failed = vi.fn(), late = vi.fn();
  let answer!: (value: string) => void;
  void answered(new Promise<string>(resolve => { answer = resolve; }), late).catch(failed);
  visibility = "hidden"; await vi.advanceTimersByTimeAsync(600_000);
  visibility = "visible"; await vi.advanceTimersByTimeAsync((STORAGE_WAIT_SECONDS - 1) * 1000);
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(failed).toHaveBeenCalledWith(expect.any(StorageSilentError));
  answer("db"); await vi.advanceTimersByTimeAsync(0);
  expect(late).toHaveBeenCalledWith("db");
});

it("passes an answer and an error on, and leaves no timer behind", async () => {
  await expect(answered(Promise.resolve(1))).resolves.toBe(1);
  await expect(answered(Promise.reject(new Error("blocked")))).rejects.toThrow("blocked");
  expect(vi.getTimerCount()).toBe(0);
});

it("ends the search for this device's workspaces when the browser never opens its storage", async () => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("indexedDB", { open: () => ({}) });
  const failed = vi.fn();
  void listDevices().catch(failed);
  await vi.advanceTimersByTimeAsync(STORAGE_WAIT_SECONDS * 1000);
  expect(failed).toHaveBeenCalledWith(expect.any(StorageSilentError));
});
