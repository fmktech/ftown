// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { safeArea } from "./safe-area";

afterEach(() => document.documentElement.removeAttribute("style"));

it("reads what a phone's clock and camera cover, and nothing elsewhere", () => {
  expect(safeArea()).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
  document.documentElement.style.setProperty("--safe-top", "59px");
  document.documentElement.style.setProperty("--safe-left", "44px");
  expect(safeArea()).toEqual({ top: 59, right: 0, bottom: 0, left: 44 });
});

it("takes the four sizes from the phone", () => {
  const css = readFileSync("src/app/globals.css", "utf8");
  for (const side of ["top", "right", "bottom", "left"]) expect(css).toContain(`--safe-${side}: env(safe-area-inset-${side}, 0px);`);
});
