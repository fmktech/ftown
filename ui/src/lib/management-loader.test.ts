import { beforeEach, expect, it, vi } from "vitest";

vi.unmock("@/lib/management-loader");
const saveLoadedFiles = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./workspace-offline", () => ({ saveLoadedFiles }));
const parts = { SkillsPage: () => null, ModelRoutingDialog: () => null };
const board = { ProjectBoardPanel: () => null };
beforeEach(() => { vi.doMock("@/components/ProjectBoardPanel", () => board); vi.resetModules(); saveLoadedFiles.mockClear(); });

it("is fetched once, and then saved with the page", async () => {
  const fetched = vi.fn(() => parts); vi.doMock("@/components/management", fetched);
  const loader = await import("./management-loader");
  expect(fetched).not.toHaveBeenCalled(); expect(loader.managementHere()).toBeUndefined();
  loader.managementSoon(); loader.managementSoon();
  const file = await loader.loadManagement();
  expect(file.SkillsPage).toBe(parts.SkillsPage); expect(loader.managementHere()).toBe(file);
  expect(fetched).toHaveBeenCalledOnce(); expect((await (await import("./board-loader")).loadBoard()).ProjectBoardPanel).toBe(board.ProjectBoardPanel);
  expect(saveLoadedFiles).toHaveBeenCalledTimes(2); // Each part when it is here.
});

it("does not wait for the board, and the board not for it", async () => {
  vi.doMock("@/components/management", () => parts); vi.doMock("@/components/ProjectBoardPanel", () => { throw new Error("offline"); });
  const loader = await import("./management-loader"), { boardHere, loadBoard } = await import("./board-loader");
  loader.managementSoon(); await expect(loadBoard()).rejects.toThrow();
  expect((await loader.loadManagement()).SkillsPage).toBe(parts.SkillsPage); expect(boardHere()).toBeUndefined();
  vi.doMock("@/components/ProjectBoardPanel", () => board);
  expect((await loadBoard()).ProjectBoardPanel).toBe(board.ProjectBoardPanel);
});

it("asks again after a failure, and a quiet try says nothing", async () => {
  vi.doMock("@/components/management", () => { throw new Error("offline"); });
  const loader = await import("./management-loader");
  loader.managementSoon(); await expect(loader.loadManagement()).rejects.toThrow();
  expect(loader.managementHere()).toBeUndefined();
  vi.doMock("@/components/management", () => parts);
  expect((await loader.loadManagement()).SkillsPage).toBe(parts.SkillsPage);
});
