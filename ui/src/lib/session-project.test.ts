import { expect, it } from "vitest";
import { projectLabeler } from "./session-project";

it("labels by board name for a known ID, by the newest session name for an unknown ID, else by name", () => {
  const sessions = [
    { projectName: "Old", projectId: "p1", updatedAt: "2026-01-01" },
    { projectName: "New", projectId: "p1", updatedAt: "2026-02-01" },
    { projectName: "Stale", projectId: "p2" },
    { projectName: "Legacy" },
    {},
  ];
  const label = projectLabeler(sessions, [{ id: "p2", name: "Board" }]);
  expect(sessions.map(label)).toEqual(["New", "New", "Board", "Legacy", ""]);
});
