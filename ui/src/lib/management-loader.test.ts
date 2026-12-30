import { expect, it, vi } from "vitest";
import { boardHere, loadBoard } from "./board-loader";
import { loadManagement, managementHere, managementSoon } from "./management-loader";

vi.unmock("@/lib/management-loader");
vi.mock("./workspace-offline", () => ({ saveLoadedFiles: async () => {} }));
const parts = vi.hoisted(() => ({ management: { SkillsPage: () => null }, board: { ProjectBoardPanel: () => null }, fetched: [] as string[] }));
vi.mock("@/components/management", () => { parts.fetched.push("management"); return parts.management; });
vi.mock("@/components/ProjectBoardPanel", () => { parts.fetched.push("board"); return parts.board; });

it("fetches both parts for later when it is told, each once, and not before", async () => {
  expect(parts.fetched).toEqual([]); expect([managementHere(), boardHere()]).toEqual([undefined, undefined]);
  managementSoon(); managementSoon();
  // Nobody has asked for one of them by name yet.
  await vi.waitFor(() => { expect(managementHere()?.SkillsPage).toBe(parts.management.SkillsPage); expect(boardHere()?.ProjectBoardPanel).toBe(parts.board.ProjectBoardPanel); });
  expect(await loadManagement()).toBe(managementHere()); expect(await loadBoard()).toBe(boardHere());
  expect([...parts.fetched].sort()).toEqual(["board", "management"]);
});
