// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { followVisibleArea } from "./visible-area";

/** What Safari tells about the part of the page that is seen. With the keyboard open it is lower, and the page may be moved up behind it. */
class Seen extends EventTarget { constructor(public height: number, public pageTop = 0, public scale = 1) { super(); }
  to(kind: "resize" | "scroll", next: Partial<Seen>) { Object.assign(this, next); this.dispatchEvent(new Event(kind)); } }
const page = () => { const root = document.body.appendChild(document.createElement("div")), refit = vi.fn(), seen = new Seen(667); return { root, refit, seen, stop: followVisibleArea(seen as unknown as VisualViewport, root, refit) }; };
afterEach(() => { document.body.replaceChildren(); });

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
