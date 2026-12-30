// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useClampedMenuPosition } from "./ContextMenu";
import { ProjectMenu } from "./SessionMenus";

/** A phone that lies on its side, 844 x 390, its camera left; upright it covers the top. The menu is 200 x 300. */
const EDGES = { top: 20, right: 59, bottom: 21, left: 59 };
const box = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) });

beforeEach(() => {
  vi.stubGlobal("innerWidth", 844); vi.stubGlobal("innerHeight", 390);
  for (const [side, px] of Object.entries(EDGES)) document.documentElement.style.setProperty(`--safe-${side}`, `${px}px`);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) { return this.dataset.at ? box(...(this.dataset.at.split(",").map(Number) as [number, number]), 0, 0) : box(0, 0, 200, 300); });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.documentElement.removeAttribute("style"); });

function Plain({ x, y }: { x: number; y: number }) { const ref = useRef<HTMLDivElement>(null); return <div ref={ref} role="menu" style={{ position: "fixed", ...useClampedMenuPosition(x, y, ref) }} />; }
const project = (x: number, y: number) => { const anchor = document.createElement("button"); anchor.dataset.at = `${x},${y}`; document.body.append(anchor); return <ProjectMenu anchor={anchor} onClose={() => {}} onHide={() => {}} />; };

it.each([["of a list", (x: number, y: number) => <Plain x={x} y={y} />], ["of a project", project]])("the menu %s stays clear of the clock and the camera", (_, menu) => {
  const place = (x: number, y: number) => { render(menu(x, y)); const { left, top } = screen.getByRole("menu").style; cleanup(); return [left, top]; };
  expect(place(0, 0)).toEqual(["67px", "28px"]);
  // 844 - 59 - 200 - 8, and 390 - 21 - 300 - 8.
  expect(place(840, 380)).toEqual(["577px", "61px"]);
  expect(place(300, 40)).toEqual(["300px", "40px"]);
});

/** Closes on a scroll of the page, but only from the frame after it opened. */
const nextFrame = () => new Promise(done => requestAnimationFrame(done));
it("a menu that is higher than the screen can be scrolled itself; a scroll of the page closes it", async () => {
  const onClose = vi.fn(), anchor = document.createElement("button"); document.body.append(anchor);
  render(<ProjectMenu anchor={anchor} onClose={onClose} onHide={() => {}} />);
  await nextFrame();
  screen.getByRole("menu").dispatchEvent(new Event("scroll"));
  expect(onClose).not.toHaveBeenCalled();
  document.body.dispatchEvent(new Event("scroll"));
  expect(onClose).toHaveBeenCalledTimes(1);
});
