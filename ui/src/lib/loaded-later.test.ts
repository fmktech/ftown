import { beforeEach, expect, it, vi } from "vitest";
import { loadedLater } from "./loaded-later";

const saveLoadedFiles = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./workspace-offline", () => ({ saveLoadedFiles }));
beforeEach(() => { saveLoadedFiles.mockClear(); });
const file = { Page: () => null };

it("is fetched once, and then saved with the page", async () => {
  const fetched = vi.fn(async () => file), part = loadedLater(fetched);
  expect(fetched).not.toHaveBeenCalled(); expect(part.here()).toBeUndefined();
  const both = [part.load(), part.load()];
  expect(part.here()).toBeUndefined(); expect(saveLoadedFiles).not.toHaveBeenCalled();
  expect(await Promise.all(both)).toEqual([file, file]); expect(await part.load()).toBe(file); expect(part.here()).toBe(file);
  expect(fetched).toHaveBeenCalledOnce(); expect(saveLoadedFiles).toHaveBeenCalledOnce();
});

it("asks again after a failure, and nothing is saved before it is here", async () => {
  const fetched = vi.fn(async () => file).mockRejectedValueOnce(new Error("offline")), part = loadedLater(fetched);
  await expect(part.load()).rejects.toThrow("offline");
  expect(part.here()).toBeUndefined(); expect(saveLoadedFiles).not.toHaveBeenCalled();
  expect(await part.load()).toBe(file); expect(fetched).toHaveBeenCalledTimes(2);
});

it("is here although another part hangs or fails", async () => {
  const hangs = loadedLater(() => new Promise<typeof file>(() => {})), fails = loadedLater<typeof file>(async () => { throw new Error("offline"); }), part = loadedLater(async () => file);
  void hangs.load(); await expect(fails.load()).rejects.toThrow("offline");
  expect(await part.load()).toBe(file); expect([hangs.here(), fails.here()]).toEqual([undefined, undefined]);
});
