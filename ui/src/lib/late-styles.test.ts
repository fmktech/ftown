// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { withStyles } from "./late-styles";

/** As webpack does it: asks for the styles in the call, the first time only. */
const part = (href: string, code = async () => "the part") => {
  let asked = false;
  return withStyles(() => { if (!asked) { asked = true; void (globalThis as unknown as { _N_E_STYLE_LOAD: (href: string) => Promise<void> })._N_E_STYLE_LOAD(href); } return code(); });
};
const links = () => [...document.head.querySelectorAll<HTMLLinkElement>("link")];
const settled = async (file: Promise<unknown>) => { let state = "waits"; file.then(() => { state = "there"; }, () => { state = "failed"; }); for (let n = 0; n < 10; n++) await Promise.resolve(); return state; };
afterEach(() => { document.head.replaceChildren(); vi.unstubAllGlobals(); });

it("lets only the part wait for its styles, and puts them into force when they are there", async () => {
  const load = part("/_next/static/css/a.css"), file = load();
  expect(links().map(link => [link.getAttribute("href"), link.media])).toEqual([["/_next/static/css/a.css", "print"]]);
  expect(await settled(file)).toBe("waits");
  links()[0].dispatchEvent(new Event("load"));
  expect(await file).toBe("the part"); expect(links()[0].media).toBe("all");
  expect(await load()).toBe("the part"); expect(links()).toHaveLength(1);
});
it("fails without the styles, and asks for them again at the next call", async () => {
  const load = part("/_next/static/css/a.css"), file = load();
  links()[0].dispatchEvent(new Event("error")); await expect(file).rejects.toThrow("did not arrive"); expect(links()).toEqual([]);
  const again = load(); expect(links()).toHaveLength(1); links()[0].dispatchEvent(new Event("load")); expect(await again).toBe("the part");
});
it("keeps the styles when only the code fails, and one part does not wait for the styles of another", async () => {
  const code = vi.fn(async () => "the part").mockRejectedValueOnce(new Error("no line"));
  const load = part("/_next/static/css/a.css", code), file = load();
  expect(await withStyles(async () => "without styles")()).toBe("without styles");
  await expect(file).rejects.toThrow("no line"); links()[0].dispatchEvent(new Event("load"));
  expect(await load()).toBe("the part"); expect(links()).toHaveLength(1);
});
it("asks with the ending of the hosted page, which Next leaves out", async () => {
  vi.stubEnv("NEXT_DEPLOYMENT_ID", "dpl_one"); vi.resetModules();
  const hosted = (await import("./late-styles")).withStyles(async () => { void (globalThis as unknown as { _N_E_STYLE_LOAD: (href: string) => Promise<void> })._N_E_STYLE_LOAD("/_next/static/css/a.css"); return "the part"; });
  const file = hosted(); expect(links()[0].getAttribute("href")).toBe("/_next/static/css/a.css?dpl=dpl_one");
  links()[0].dispatchEvent(new Event("load")); expect(await file).toBe("the part");
  vi.unstubAllEnvs();
});
