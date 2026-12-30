// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { stylesBesideThePage } from "./late-styles";

const load = (href: string) => (globalThis as unknown as { _N_E_STYLE_LOAD: (href: string) => Promise<void> })._N_E_STYLE_LOAD(href);
const link = () => document.head.querySelector<HTMLLinkElement>("link");
afterEach(() => { document.head.replaceChildren(); vi.unstubAllGlobals(); });

it("takes the place of Next's function, and tells only when the file is there", async () => {
  const next = vi.fn(async () => {}); vi.stubGlobal("_N_E_STYLE_LOAD", next); stylesBesideThePage();
  let there = false; const file = load("/_next/static/css/a.css?dpl=one").then(() => { there = true; });
  expect(next).not.toHaveBeenCalled(); expect(link()!.getAttribute("href")).toBe("/_next/static/css/a.css?dpl=one");
  // Nothing waits for it meanwhile.
  expect(link()!.media).toBe("print"); await Promise.resolve(); expect(there).toBe(false);
  link()!.dispatchEvent(new Event("load")); await file; expect(there).toBe(true); expect(link()!.media).toBe("all");
});
it("leaves nothing of a file that did not arrive, so that it can be asked for again", async () => {
  vi.stubGlobal("_N_E_STYLE_LOAD", undefined); stylesBesideThePage();
  const file = load("/_next/static/css/a.css"); link()!.dispatchEvent(new Event("error")); await expect(file).rejects.toThrow("did not arrive"); expect(link()).toBeNull();
  const again = load("/_next/static/css/a.css"); link()!.dispatchEvent(new Event("load")); await again; expect(document.head.querySelectorAll("link")).toHaveLength(1);
});
