// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useLook } from "./look";

const look = () => document.documentElement.dataset.look, WORD = "ftown:map2:";
beforeEach(() => { localStorage.clear(); delete document.documentElement.dataset.look; });
afterEach(cleanup);

describe("the look of the page", () => {
  it("is dark with today's page and that of the device with the map", () => {
    const page = renderHook(({ classic }) => useLook(classic), { initialProps: { classic: true } });
    expect(look()).toBe("dark");
    page.rerender({ classic: false }); expect(look()).toBeUndefined();
    page.rerender({ classic: true }); expect(look()).toBe("dark");
  });
  it("says at the root that the small menus of today's page belong to it, and takes the word back", () => {
    const view = () => document.documentElement.dataset.view;
    const page = renderHook(({ classic }) => useLook(classic), { initialProps: { classic: true } });
    expect(view()).toBe("classic");
    page.rerender({ classic: false }); expect(view()).toBeUndefined();
    page.rerender({ classic: true }); page.unmount(); expect(view()).toBeUndefined();
  });
  it("is that of a start again after locking, and not that of the page before", () => {
    // One account has the map: the page where one is chosen follows the device, also after the other account's dark page.
    localStorage.setItem(`${WORD}a`, "false"); localStorage.setItem(`${WORD}b`, "true");
    renderHook(() => useLook(true)).unmount();
    expect(look()).toBeUndefined();
    // Every account has today's page: a page that was light in between is dark again.
    localStorage.setItem(`${WORD}b`, "false");
    renderHook(() => useLook(false)).unmount();
    expect(look()).toBe("dark");
  });
});
