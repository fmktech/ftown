// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const Face = () => null;
const KEY = "ftown:map2:me", word = (account = "me") => localStorage.getItem(`ftown:map2:${account}`);
const files = { load: async (): Promise<unknown> => ({}), save: vi.fn(async () => {}) };

/** Each test gets the file anew: the page asks for the map once and keeps it. */
async function fresh(word: string | null = "true", store = true) {
  vi.resetModules(); vi.stubEnv("FTOWN_UI_BUILD_ID", "b2");
  vi.doMock("@/components/map", () => files.load() as Promise<Record<string, unknown>>);
  vi.doMock("@/lib/workspace-offline", () => ({ saveLoadedFiles: files.save }));
  const { useMapView, keptMark } = await import("./useMapView"), { mapStart } = await import("@/lib/map-loader");
  if (store) { if (word === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, word); }
  const { result, unmount, rerender } = renderHook(({ account }) => useMapView(account), { initialProps: { account: "me" } });
  return { view: () => result.current, keptMark, mapStart, unmount, as: (account: string) => rerender({ account }) };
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
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  it("does nothing, and leaves no mark, on today's page", async () => {
    const { view, keptMark } = await fresh("false"), before = window.history.length;
    await settle();
    act(() => view().opened("a"));
    expect(view()).toMatchObject({ Face: null, waiting: false, atMap: false, problem: null });
    expect(window.history.length).toBe(before);
    expect(keptMark()).toBeNull();
  });
  it("is there at the next start, and gone after switching it off", async () => {
    const first = await fresh("false");
    act(() => first.view().turnOn());
    await settle();
    expect(first.view().Face).toBe(Face);
    expect(word()).toBe("true"); expect(word("somebody else")).toBeNull();
    act(() => first.view().turnOff());
    expect(first.view().Face).toBeNull();
    expect(word()).toBe("false"); expect(first.mapStart("me")).toBe("classic");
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
  it("tells who pressed for the map that it takes long, and still brings it", async () => {
    let come = (_: unknown) => {};
    files.load = () => new Promise(resolve => { come = resolve; });
    const { view } = await fresh("false");
    act(() => view().turnOn()); await settle(); expect(view().problem).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); }); expect(view()).toMatchObject({ waiting: false, Face: null, problem: "slow" });
    come({ MapFace: Face }); await settle(); await settle(); expect(view()).toMatchObject({ Face, problem: null });
    // Switched off meanwhile: nothing is said later.
    act(() => view().turnOff()); await act(async () => { await vi.advanceTimersByTimeAsync(3_000); }); expect(view().problem).toBeNull();
  });
  it("offers the map, when somebody went on in today's page while its file was on the way", async () => {
    let come = (_: unknown) => {};
    files.load = () => new Promise(resolve => { come = resolve; });
    const { view } = await fresh("false");
    act(() => view().turnOn()); await settle();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    come({ MapFace: Face }); await settle(); await settle();
    expect(view()).toMatchObject({ Face: null, problem: "ready" });
    act(() => view().turnOn()); await settle();
    expect(view()).toMatchObject({ Face, problem: null });
  });
  it("stays on today's page when the file is missing, and stays switched on", async () => {
    files.load = async () => { throw new Error("404"); };
    const { view, mapStart } = await fresh();
    await settle(); await settle();
    expect(view()).toMatchObject({ waiting: false, Face: null, problem: "failed" });
    expect(mapStart("me")).toBe("map");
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

  describe("which page comes first", () => {
    const trace = (account = "me") => localStorage.setItem(`ftown:map2:${account}:digests`, "{}");
    it.each([
      ["the map for who chose it", "true", true, "map", "true"], ["the map for who has it as first page", "default", true, "map", "default"], ["the map for who never chose", null, false, "map", "default"],
      ["today's page for who chose it", "false", true, "classic", "false"], ["today's page for who left the map in an older release", null, true, "left", null],
      ["today's page after an error of the map in this build", "failed:b2", true, "failed", "failed:b2"], ["the map once more in another build", "failed:b1", true, "map", "default"],
    ] as const)("%s", async (_, stored, traces, start, after) => {
      if (traces) trace();
      const { view, mapStart } = await fresh(stored); expect(mapStart("me")).toBe(start); expect(view().waiting).toBe(start === "map");
      await settle(); expect(view().Face).toBe(start === "map" ? Face : null); expect(view().problem).toBe(start === "failed" ? "stopped" : null); expect(word()).toBe(after);
    });
    it("stays the map for somebody new with a project, three loads in a row", async () => {
      for (let load = 0; load < 3; load++) {
        const { view, unmount } = await fresh(null, load === 0); await settle();
        expect(view().Face).toBe(Face); trace(); unmount(); window.history.replaceState(null, "");
      }
      expect(word()).toBe("default");
    });
    it("has its word before the map is drawn, which then writes entries of its own", async () => {
      let drawn: string | null | undefined; await fresh(null); cleanup(); localStorage.clear(); const { useMapView } = await import("./useMapView");
      renderHook(() => { if (useMapView("me").Face) drawn ??= word(); }); await settle(); expect(drawn).toBe("default");
    });
    it.each(["true", "default"])("tells who has had the map (%s) that it is slow or missing", async known => {
      vi.useFakeTimers();
      files.load = async () => { throw new Error("404"); }; const missing = await fresh(known); await settle(); await settle(); expect(missing.view().problem).toBe("failed"); expect(word()).toBe(known); missing.unmount();
      files.load = () => new Promise(() => {}); const late = await fresh(known); await act(async () => { await vi.advanceTimersByTimeAsync(3_000); }); expect(late.view().problem).toBe("slow"); expect(word()).toBe(known); late.unmount();
    });
    it("stores an error of the running map, but nothing when its file is late or missing", async () => {
      const ran = await fresh(null); await settle(); act(() => ran.view().turnOff("stopped"));
      expect(ran.view()).toMatchObject({ Face: null, problem: "stopped" }); expect(word()).toBe("failed:b2");
      act(() => ran.view().turnOn()); await settle(); expect(ran.view().Face).toBe(Face); expect(word()).toBe("true"); ran.unmount();
      files.load = async () => { throw new Error("404"); }; const missing = await fresh(null); await settle(); await settle(); expect(missing.view().problem).toBe("missed"); expect(word()).toBeNull(); missing.unmount();
      files.load = () => new Promise(() => {}); const late = await fresh(null); await act(async () => { await vi.advanceTimersByTimeAsync(3_000); }); expect(late.view()).toMatchObject({ waiting: false, Face: null, problem: null }); expect(word()).toBeNull(); expect(late.mapStart("me")).toBe("map");
    });
    it("does not change in an open page with another account, and the map stands under its name too", async () => {
      const map = await fresh(null); await settle(); map.as("other"); await settle();
      expect(map.view().Face).toBe(Face); expect(word("other")).toBe("default"); trace("other"); expect(map.mapStart("other")).toBe("map"); map.unmount(); window.history.replaceState(null, "");
      const classic = await fresh("false"); classic.as("third"); await settle(); expect(classic.view()).toMatchObject({ Face: null, waiting: false }); expect(word("third")).toBeNull();
    });
    it("is decided for the account that is there when the map's file comes", async () => {
      let come = (_: unknown) => {}; files.load = () => new Promise(resolve => { come = resolve; });
      const { view, as } = await fresh(null); await settle(); localStorage.setItem("ftown:map2:other", "false"); as("other"); expect(view().waiting).toBe(false);
      come({ MapFace: Face }); await settle(); await settle(); expect(view().Face).toBeNull(); expect(word()).toBeNull();
    });
    it("is the map in a browser that keeps nothing, and today's page until the next load when asked for", async () => {
      const blocked = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); }), full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
      try { const { view } = await fresh(null, false); await settle(); expect(view().Face).toBe(Face); act(() => view().turnOff()); expect(view().Face).toBeNull(); } finally { blocked.mockRestore(); full.mockRestore(); }
    });
    it("asks for the map's file early, but not when every known account starts with today's page", async () => {
      const early = async (entries: Record<string, string>) => {
        let asked = 0; localStorage.clear(); for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
        vi.resetModules(); vi.doMock("@/components/map", () => { asked++; return { MapFace: Face }; });
        const { preloadMap } = await import("@/lib/map-loader"); preloadMap(); await settle(); return asked;
      };
      expect(await early({})).toBe(1); expect(await early({ [KEY]: "false" })).toBe(0); expect(await early({ [`${KEY}:digests`]: "{}" })).toBe(0);
      expect(await early({ [KEY]: "false", "ftown:map2:other": "default" })).toBe(1);
    });
  });
});
