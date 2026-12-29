// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHECKING } from "@/lib/pq/checking";
import { demoGlance, smallDemo } from "./demo";
import * as maker from "./model";
import { useMapModel } from "./useMapModel";

const MINUTE = 60_000;
beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const none: ReadonlySet<string> = new Set(), glance = demoGlance();
function start(first: object = {}) {
  const demo = smallDemo(), byProject = new Map(demo.names.map(name => [name, demo.sessions.filter(session => session.projectName === name && !session.parentSessionId).map(session => ({ session }))]));
  const known = { sessions: demo.sessions, sessionActivity: demo.activity, lastActivity: new Map(), workspaceById: undefined, inbox: demo.inbox, boards: undefined, bridgeIdentities: new Map(), offlineBridges: new Map(), directlyReachableBridgeIds: none, currentComputerIds: none, ...first };
  const groups = (hidden: string[]) => ({ projects: new Map(byProject), visibleProjects: demo.names.filter(name => !hidden.includes(name)), hiddenProjects: new Set(hidden) });
  const built = vi.spyOn(maker, "buildMapModel"), quiet = () => false;
  const view = renderHook(({ more, hidden }: { more: object; hidden: string[] }) => useMapModel({ ...known, projectGroups: groups(hidden), ...more } as unknown as Parameters<typeof useMapModel>[0], none, none, quiet, false, "colors", glance), { initialProps: { more: {}, hidden: [] as string[] } });
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  return { demo, built, wait, model: () => view.result.current.model, set: (more: object, hidden: string[] = []) => { view.rerender({ more, hidden }); wait(300); } };
}

it("is not made anew when only the time of the last activity changes, and looks at it once a minute", () => {
  const at = Date.now(), times = (age: number) => new Map([["k3", { at: at - age, offset: 0 }]]);
  const { built, wait, model, set } = start({ lastActivity: times(4 * MINUTE + 30_000) }), text = () => model().tileOf("k3")!.stateText;
  expect(text()).toBe("done"); wait(300); const before = built.mock.calls.length;
  for (let i = 0; i < 20; i++) set({ lastActivity: times(4 * MINUTE + 30_000 + i) });
  expect(built.mock.calls.length).toBe(before);
  set({ lastActivity: times(4 * MINUTE + 30_000) }); wait(MINUTE); wait(300); expect(text()).toBe("done, 5 min ago"); expect(built.mock.calls.length).toBeLessThanOrEqual(before + 1);
});
it("tells the time at once when it becomes known, and forgets it with new work", () => {
  const { demo, model, set } = start(), last = new Map([["k3", { at: Date.now() - 20 * MINUTE, offset: 0 }]]), text = () => model().tileOf("k3")!.stateText;
  expect(text()).toBe("done"); set({ lastActivity: last }); expect(text()).toBe("done, 15 min ago");
  set({ lastActivity: new Map([["k3", { at: Date.now(), offset: 0 }]]), sessionActivity: new Map(demo.activity) }); expect(text()).toBe("done");
});
it("knows a computer whose line is checked or comes back, but one that is offline is offline", () => {
  const line = (path: string, more = {}) => ({ workspaceById: new Map([["birch", { bridgeId: "birch", path }]]), ...more }), { model, set } = start(), of = () => model().tileOf("t3")!.computer;
  expect(of().line).toBeUndefined();
  set(line(CHECKING)); expect(of()).toMatchObject({ path: "relay", line: "checking" });
  set(line("Reconnecting")); expect(of().line).toBe("reconnecting");
  set(line("Direct connection")); expect(of().line).toBeUndefined();
  set(line(CHECKING, { offlineBridges: new Map([["birch", {}]]) })); expect(of()).toMatchObject({ path: "offline" }); expect(of().line).toBeUndefined();
});
it("knows who is in a hidden project as soon as it is hidden", () => {
  const { model, set } = start(); expect(model().hidden).toEqual([]);
  set({}, ["Kiosk"]); expect(model().hidden).toEqual([{ name: "Kiosk", sessions: ["k0", "k1", "k2", "k3"] }]); expect(model().tiles.has("k0")).toBe(false);
  set({}, ["Kiosk", "Tidepool"]); expect(model().hidden.map(({ name }) => name)).toEqual(["Kiosk", "Tidepool"]);
  set({}); expect(model().hidden).toEqual([]); expect(model().tiles.has("k0")).toBe(true);
});
