// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const Face = () => null;
const files = { load: async (): Promise<unknown> => ({}), save: vi.fn(async () => {}) };

/** Each test gets the file anew: the page asks for the map once and keeps it. */
async function fresh(on = true) {
  vi.resetModules();
  vi.doMock("@/components/map", () => files.load() as Promise<Record<string, unknown>>);
  vi.doMock("@/lib/workspace-offline", () => ({ saveLoadedFiles: files.save }));
  const { useMapView, keptMark } = await import("./useMapView"), { mapIsOn } = await import("@/lib/map-loader");
  if (on) localStorage.setItem("ftown:map2:me", "true");
  const { result, unmount } = renderHook(() => useMapView("me"));
  return { view: () => result.current, keptMark, mapIsOn, unmount };
}
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(1); });
/** Goes, and waits until the browser is there. jsdom's own step runs on the stopped clock. */
const go = (where: "back" | "forward", start = () => window.history[where]()) => act(async () => {
  const there = new Promise<void>(resolve => { window.addEventListener("popstate", () => resolve(), { once: true }); });
  start();
  await vi.advanceTimersByTimeAsync(50);
  await there;
});

describe("the map as the page", () => {
  beforeEach(() => { files.load = async () => ({ MapFace: Face }); files.save.mockReset().mockResolvedValue(undefined); localStorage.clear(); window.history.replaceState(null, "", "/workspace/connect"); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("does nothing, and leaves no mark, while it is switched off", async () => {
    const { view, keptMark } = await fresh(false), before = window.history.length;
    await settle();
    act(() => view().opened("a"));
    expect(view()).toMatchObject({ Face: null, waiting: false, atMap: false, problem: null });
    expect(window.history.length).toBe(before);
    expect(keptMark()).toBeNull();
  });
  it("is there at the next start, and gone after switching it off", async () => {
    const first = await fresh(false);
    act(() => first.view().turnOn());
    await settle();
    expect(first.view().Face).toBe(Face);
    expect(first.mapIsOn("me")).toBe(true);
    expect(first.mapIsOn("somebody else")).toBe(false);
    act(() => first.view().turnOff());
    expect(first.view().Face).toBeNull();
    expect(first.mapIsOn("me")).toBe(false);
  });
  it("goes back from any agent to the map in one step", async () => {
    const { view } = await fresh();
    await settle();
    expect(view().atMap).toBe(true);
    act(() => view().opened("a"));
    act(() => view().opened("b"));
    expect(view().atMap).toBe(false);
    await go("back");
    expect(view()).toMatchObject({ atMap: true, wanted: null });
    await go("forward");
    expect(view()).toMatchObject({ atMap: true, wanted: "b" }); // Until the agent is there.
    act(() => view().arrived());
    expect(view()).toMatchObject({ atMap: false, wanted: null });
  });
  it("keeps an agent that is opened while the step back is still on its way", async () => {
    const { view } = await fresh();
    await settle();
    act(() => view().opened("a"));
    await go("back", () => { view().toMap(); view().opened("b"); });
    expect(view()).toMatchObject({ atMap: false, wanted: null });
    expect(window.history.state).toEqual({ ftownMap: { at: "b", above: true } });
    await go("back");
    expect(view()).toMatchObject({ atMap: true, wanted: null });
  });
  it("keeps the agent that a first click opens while the one of a reload is missing", async () => {
    window.history.replaceState({ ftownMap: { at: null } }, ""); window.history.pushState({ ftownMap: { at: "late", above: true } }, "");
    const { view } = await fresh();
    await settle();
    await go("back", () => { document.dispatchEvent(new MouseEvent("click")); view().opened("b"); });
    expect(view()).toMatchObject({ atMap: false, wanted: null, offer: null });
    await go("back");
    expect(view().atMap).toBe(true);
  });
  it("does not open an agent of a link again when going back", async () => {
    window.history.replaceState(null, "", "/workspace/connect?gateway=g&session=a#key");
    const { view } = await fresh();
    await settle();
    act(() => view().opened("a"));
    await go("back");
    expect(window.location.search + window.location.hash).toBe("?gateway=g#key");
    expect(view().atMap).toBe(true);
  });
  it("keeps the place when the address is cleaned", async () => {
    const { view, keptMark } = await fresh();
    await settle();
    act(() => view().opened("a"));
    window.history.replaceState(keptMark(), "", "/workspace/connect");
    await go("back", () => view().toMap());
    expect(view().atMap).toBe(true);
    expect(keptMark()).toEqual({ ftownMap: { at: null } });
  });
  it("waits for the agent of a reload, and shows the map if it does not come", async () => {
    window.history.replaceState({ ftownMap: { at: "gone", above: true } }, "");
    const { view } = await fresh();
    await settle();
    expect(view()).toMatchObject({ atMap: true, wanted: "gone" });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(view()).toMatchObject({ atMap: true, wanted: null, offer: "gone" });
  });
  it("takes no damaged mark", async () => {
    window.history.replaceState({ ftownMap: { at: "<img src=x>" } }, "");
    const { view } = await fresh();
    await settle();
    expect(view()).toMatchObject({ atMap: true, wanted: null });
  });
  it("shows today's page after three seconds, and does not jump to the map later", async () => {
    let come = (_: unknown) => {};
    files.load = () => new Promise(resolve => { come = resolve; });
    const { view } = await fresh();
    await settle();
    expect(view()).toMatchObject({ waiting: true, Face: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(view()).toMatchObject({ waiting: false, Face: null, problem: "slow" });
    come({ MapFace: Face }); await settle(); await settle();
    expect(view().Face).toBeNull();
    act(() => view().turnOn()); await settle();
    expect(view()).toMatchObject({ Face, problem: null });
  });
  it("offers the map, when somebody went on in today's page while its file was on the way", async () => {
    let come = (_: unknown) => {};
    files.load = () => new Promise(resolve => { come = resolve; });
    const { view } = await fresh(false);
    act(() => view().turnOn()); await settle();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    come({ MapFace: Face }); await settle(); await settle();
    expect(view()).toMatchObject({ Face: null, problem: "ready" });
    act(() => view().turnOn()); await settle();
    expect(view()).toMatchObject({ Face, problem: null });
  });
  it("stays on today's page when the file is missing, and stays switched on", async () => {
    files.load = async () => { throw new Error("404"); };
    const { view, mapIsOn } = await fresh();
    await settle(); await settle();
    expect(view()).toMatchObject({ waiting: false, Face: null, problem: "failed" });
    expect(mapIsOn("me")).toBe(true);
  });
  it("asks again for the file after a failure, and once is enough when it came", async () => {
    let asked = 0;
    files.load = async () => { asked++; throw new Error("no line"); };
    const { view } = await fresh();
    await settle(); await settle();
    expect(view().problem).toBe("failed"); expect(asked).toBe(1);
    files.load = async () => { asked++; return { MapFace: Face }; };
    act(() => view().turnOn()); await settle(); await settle();
    expect(asked).toBe(2); expect(view()).toMatchObject({ Face, problem: null });
    act(() => view().turnOff()); act(() => view().turnOn()); await settle();
    expect(asked).toBe(2); expect(view().Face).toBe(Face);
  });
  it("has the map kept for a start without internet once its file is there, and lives without that", async () => {
    let come = (_: unknown) => {};
    files.load = () => new Promise(resolve => { come = resolve; });
    files.save.mockRejectedValue(new Error("no room"));
    const { view } = await fresh();
    await settle();
    expect(files.save).not.toHaveBeenCalled();
    come({ MapFace: Face }); await settle(); await settle();
    expect(files.save).toHaveBeenCalledOnce(); expect(view()).toMatchObject({ Face, problem: null });
  });
  it.each(["the map", "an agent"])("leaves no mark in the browser when it is switched off at %s", async place => {
    const { view, keptMark } = await fresh();
    await settle();
    if (place === "an agent") act(() => view().opened("a"));
    expect(keptMark()).not.toBeNull();
    act(() => view().turnOff());
    expect(window.history.state).toBeNull(); expect(keptMark()).toBeNull();
  });
});
