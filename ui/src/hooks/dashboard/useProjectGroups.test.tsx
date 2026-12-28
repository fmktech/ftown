// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import { useProjectGroups } from "./useProjectGroups";

beforeEach(() => localStorage.clear());
const start = () => renderHook(() => useProjectGroups({ sessions: [] } as unknown as Parameters<typeof useProjectGroups>[0])).result;

it("hides and shows projects whatever was there before", () => {
  const groups = start(), hidden = () => [...groups.current.hiddenProjects];
  act(() => groups.current.setProjectsHidden(["Lantern"], true)); act(() => groups.current.setProjectsHidden(["Lantern"], true));
  expect(hidden()).toEqual(["Lantern"]);
  act(() => groups.current.toggleProject("Lantern")); act(() => groups.current.setProjectsHidden(["Lantern"], false));
  expect(hidden()).toEqual([]);
  act(() => groups.current.setProjectsHidden(["Lantern", "Harbour", ""], true)); act(() => groups.current.setProjectsHidden(["Lantern", "", "Unknown"], false));
  expect(hidden()).toEqual(["Harbour"]);
});
