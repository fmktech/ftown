import { beforeEach, expect, it, vi } from "vitest";

vi.unmock("@/lib/management-loader");
const saveLoadedFiles = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./workspace-offline", () => ({ saveLoadedFiles }));
const parts = { SkillsPage: () => null, ModelRoutingDialog: () => null };
beforeEach(() => { vi.resetModules(); saveLoadedFiles.mockClear(); });

it("is fetched once, and then saved with the page", async () => {
  const fetched = vi.fn(() => parts); vi.doMock("@/components/management", fetched);
  const loader = await import("./management-loader");
  expect(fetched).not.toHaveBeenCalled(); expect(loader.managementHere()).toBeUndefined();
  loader.managementSoon(); loader.managementSoon();
  const file = await loader.loadManagement();
  expect(file.SkillsPage).toBe(parts.SkillsPage); expect(loader.managementHere()).toBe(file);
  expect(fetched).toHaveBeenCalledOnce(); expect(saveLoadedFiles).toHaveBeenCalledOnce();
});

it("asks again after a failure, and a quiet try says nothing", async () => {
  vi.doMock("@/components/management", () => { throw new Error("offline"); });
  const loader = await import("./management-loader");
  loader.managementSoon(); await expect(loader.loadManagement()).rejects.toThrow();
  expect(loader.managementHere()).toBeUndefined(); expect(saveLoadedFiles).not.toHaveBeenCalled();
  vi.doMock("@/components/management", () => parts);
  expect((await loader.loadManagement()).SkillsPage).toBe(parts.SkillsPage);
});
