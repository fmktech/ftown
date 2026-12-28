// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { followVisibleArea } from "./visible-area";

/** What Safari tells about the part of the page that is seen. With the keyboard open it is lower, and the page may be moved up behind it. */
class Seen extends EventTarget { constructor(public height: number, public pageTop = 0, public scale = 1) { super(); }
  to(kind: "resize" | "scroll", next: Partial<Seen>) { Object.assign(this, next); this.dispatchEvent(new Event(kind)); } }
const page = () => { const root = document.body.appendChild(document.createElement("div")), refit = vi.fn(), seen = new Seen(667); return { root, refit, seen, stop: followVisibleArea(seen as unknown as VisualViewport, root, refit) }; };
/** jsdom has no layout: the body is as high as the window, or as its content when that is higher. */
let screenHeight = 667;
beforeEach(() => { screenHeight = 667; Object.defineProperty(document.body, "offsetHeight", { configurable: true, get: () => Math.max(screenHeight, ...[...document.body.children].map(e => parseFloat((e as HTMLElement).style.height) || 0)) }); });
afterEach(() => { document.body.replaceChildren(); delete (document.body as { offsetHeight?: number }).offsetHeight; });

it("the page fills exactly what is seen above the keyboard, also when Safari has moved it up", () => {
  const { root, refit, seen } = page();
  seen.to("resize", { height: 330, pageTop: 210 });
  expect([root.style.height, root.style.top, root.style.position]).toEqual(["330px", "210px", "relative"]);
  expect(refit).toHaveBeenCalledTimes(1);
  seen.to("scroll", { pageTop: 90 });
  expect(root.style.top).toBe("90px");
  expect(refit, "the terminal has the same size").toHaveBeenCalledTimes(1);
});
it("is as before once the keyboard is gone", () => {
  const { root, seen } = page();
  seen.to("resize", { height: 330, pageTop: 210 }); seen.to("resize", { height: 667, pageTop: 0 });
  expect([root.style.height, root.style.top]).toEqual(["667px", "0px"]);
});
it("two fingers that enlarge the page do not make it smaller or move it", () => {
  const { root, seen } = page();
  seen.to("resize", { height: 333.5, scale: 2, pageTop: 120 }); seen.to("scroll", { pageTop: 200 });
  expect([root.style.height, root.style.top]).toEqual(["667px", "0px"]);
});
it("a page pulled down beyond its start stays", () => { const { root, seen } = page(); seen.to("scroll", { pageTop: -40 }); expect(root.style.top).toBe("0px"); });
it("stops", () => { const { root, seen, stop } = page(); stop(); seen.to("resize", { height: 330 }); expect(root.style.height).toBe(""); });
it("a shift that Safari still tells after the keyboard is gone does not move the page off the screen", () => {
  const { root, seen } = page();
  seen.to("resize", { height: 330, pageTop: 210 }); seen.to("resize", { height: 667 });
  expect([root.style.height, root.style.top]).toEqual(["667px", "0px"]);
});
it("pulling beyond the end does not make the page longer", () => {
  const { root, seen } = page();
  for (const pageTop of [40, 80, 120]) { seen.to("scroll", { pageTop }); expect(root.style.top).toBe("0px"); }
  seen.to("resize", { height: 330, pageTop: 500 });
  expect(root.style.top, "with the keyboard it ends where the page ends").toBe("337px");
});
it("after the phone is turned the end is that of the new height", () => {
  const { root, seen } = page();
  seen.to("resize", { height: 667 }); seen.to("scroll", {}); screenHeight = 375;
  seen.to("resize", { height: 200, pageTop: 400 });
  expect(root.style.top).toBe("175px");
});
