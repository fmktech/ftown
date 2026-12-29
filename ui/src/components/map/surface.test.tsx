// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, memo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bringIntoView, middleTile, nextTile, seenBox, zoomAt } from "./camera";
import { demoGlance, demoInput, largeDemo, smallDemo } from "./demo";
import { buildMapModel } from "./model";
import { Surface, type SurfaceHandle } from "./Surface";
import type { MapActions, ProjectHeadProps, TileProps } from "./types";

const free = { x: 0, y: 0, w: 1000, h: 600 };

describe("camera", () => {
  it("keeps the point under the finger, within the limits", () => {
    const before = { x: 30, y: -20, zoom: 0.5 }, after = zoomAt(before, 2, { x: 200, y: 100 });
    expect((200 - after.x) / after.zoom).toBeCloseTo((200 - before.x) / before.zoom);
    expect((100 - after.y) / after.zoom).toBeCloseTo((100 - before.y) / before.zoom);
    expect(zoomAt(before, 100, { x: 0, y: 0 }).zoom).toBe(1.5);
    expect(zoomAt(before, 0.001, { x: 0, y: 0 }).zoom).toBe(0.12);
  });
  it("does not move for what is in view, and moves as little as it can", () => {
    const camera = { x: 0, y: 0, zoom: 1 };
    expect(bringIntoView(camera, { x: 10, y: 10, w: 340, h: 248 }, free)).toBe(camera);
    expect(bringIntoView(camera, { x: 900, y: 10, w: 340, h: 248 }, free)).toEqual({ x: -240, y: 0, zoom: 1 });
  });
  it("goes farther away for a large box, but not below 56 %, and then shows its beginning", () => {
    const large = bringIntoView({ x: 0, y: 0, zoom: 1 }, { x: 100, y: 100, w: 1400, h: 400 }, free);
    expect(large.zoom).toBeCloseTo(1000 / 1430);
    const seen = seenBox({ x: 100, y: 100, w: 1400, h: 400 }, large);
    expect(seen.x).toBeGreaterThanOrEqual(0); expect(seen.x + seen.w).toBeLessThanOrEqual(1000);
    const huge = bringIntoView({ x: 0, y: 0, zoom: 1 }, { x: 100, y: 100, w: 9000, h: 400 }, free);
    expect(huge.zoom).toBe(0.56);
    expect(seenBox({ x: 100, y: 100, w: 9000, h: 400 }, huge).x).toBeCloseTo(0);
  });
  it("walks straight ahead first", () => {
    const at = (x: number, y: number) => ({ x, y, w: 340, h: 248 }), tiles = new Map([["a", at(0, 0)], ["b", at(400, 0)], ["c", at(400, 300)], ["d", at(0, 300)]]);
    expect(nextTile(tiles, "a", { x: 1, y: 0 })).toBe("b");
    expect(nextTile(tiles, "a", { x: 0, y: 1 })).toBe("d");
    expect(nextTile(tiles, "a", { x: -1, y: 0 })).toBeUndefined();
    expect(middleTile(tiles, { x: 0, y: 0, zoom: 1 }, { x: 0, y: 0, w: 340, h: 248 })).toBe("a");
  });
});

describe("surface", () => {
  const drawn = vi.fn();
  const Tile = memo(({ tile }: TileProps) => { drawn(tile.session.id); return <button data-open="" onClick={() => actions.openAgent(tile.session.id)}>{tile.name}</button>; });
  const Head = ({ project }: ProjectHeadProps) => <h2>{project.name}</h2>;
  const actions = { openAgent: vi.fn(), toggleWorkers: vi.fn() } as unknown as MapActions;
  const show = (ref = createRef<SurfaceHandle>()) => { render(<Surface ref={ref} model={buildMapModel(demoInput(smallDemo()))} actions={actions} onOpenNote={vi.fn()} Tile={Tile} ProjectHead={Head} />); return ref; };
  const stage = () => screen.getByRole("region", { name: "Map of your agents" });
  const world = () => document.querySelector<HTMLElement>(".m2-world")!;
  const frame = () => act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 1440, height: 900, left: 0, top: 0 } as DOMRect);
    Object.assign(HTMLElement.prototype, { setPointerCapture: vi.fn(), hasPointerCapture: () => false });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("draws the tiles anew only when a hand that zooms rests, and at once for a button", async () => {
    const ref = show(), detail = () => world().dataset.detail, rest = () => act(async () => { await new Promise(done => setTimeout(done, 160)); });
    act(() => ref.current!.zoom(100)); await frame(); expect(detail()).toBe("all");
    await act(async () => { await new Promise(done => setTimeout(done, 250)); }); drawn.mockClear();
    for (let n = 0; n < 6; n++) { fireEvent.wheel(stage(), { ctrlKey: true, deltaY: 60 }); await frame(); }
    expect(Number(/scale\((.+)\)/.exec(world().style.transform)![1])).toBeLessThan(0.37); expect(detail()).toBe("all"); expect(drawn).not.toHaveBeenCalled();
    await rest(); expect(detail()).toBe("name"); expect(world().style.getPropertyValue("--m2-iz")).not.toBe("");
    // Two fingers, held still for longer than a pause of the wheel.
    await act(async () => { await new Promise(done => setTimeout(done, 100)); });
    const finger = (pointerId: number, clientX: number) => ({ pointerId, clientX, clientY: 100, pointerType: "touch", buttons: 1 });
    fireEvent.pointerDown(stage(), finger(1, 100)); fireEvent.pointerDown(stage(), finger(2, 200)); fireEvent.pointerMove(stage(), finger(2, 900)); await frame(); expect(detail()).toBe("name");
    fireEvent.pointerUp(stage(), finger(1, 100)); fireEvent.pointerUp(stage(), finger(2, 900)); await rest(); expect(detail()).toBe("all");
  });

  it("moves without drawing any agent again, and a push is not a click", async () => {
    show();
    const before = world().style.transform, count = drawn.mock.calls.length, button = screen.getByRole("button", { name: "Website texts" });
    fireEvent.pointerDown(button, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(button, { pointerId: 1, buttons: 1, clientX: 160, clientY: 130 });
    fireEvent.pointerUp(button, { pointerId: 1 });
    fireEvent.click(button, { detail: 1 });
    await frame();
    expect(world().style.transform).not.toBe(before);
    expect(drawn).toHaveBeenCalledTimes(count);
    expect(actions.openAgent).not.toHaveBeenCalled();
  });
  it("opens with a click, also when the finger trembles", () => {
    show();
    const button = screen.getByRole("button", { name: "Website texts" });
    fireEvent.pointerDown(button, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(button, { pointerId: 1, buttons: 1, clientX: 103, clientY: 102 });
    fireEvent.pointerUp(button, { pointerId: 1 });
    fireEvent.click(button, { detail: 1 });
    expect(actions.openAgent).toHaveBeenCalledWith("t2");
  });
  it("walks with the arrows, unfolds with W, and leaves letters in a text field alone", () => {
    show();
    fireEvent.keyDown(stage(), { key: "ArrowRight" });
    expect(document.activeElement?.closest("[data-tile]")).not.toBeNull();
    screen.getByRole("button", { name: "Kiosk lead" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "w" });
    expect(actions.toggleWorkers).toHaveBeenCalledWith("k0");
    const field = document.createElement("input");
    stage().append(field);
    fireEvent.keyDown(field, { key: "w" });
    expect(actions.toggleWorkers).toHaveBeenCalledTimes(1);
  });
  it("unfolds without moving the clicked tile and never below 56 %", async () => {
    const draw = (unfolded: string[]) => <Surface model={buildMapModel(demoInput(largeDemo(), unfolded))} actions={actions} onOpenNote={vi.fn()} Tile={Tile} ProjectHead={Head} />;
    const at = (id: string) => {
      const [, x, y, zoom] = /translate\((.+)px, (.+)px\) scale\((.+)\)/.exec(world().style.transform)!.map(Number), { left, top } = document.querySelector<HTMLElement>(`[data-tile="${id}"]`)!.style;
      return { x: parseFloat(left) * zoom + x, y: parseFloat(top) * zoom + y, zoom };
    };
    const { rerender } = render(draw([]));
    await frame();
    const small = at("m5");
    rerender(draw(["m5"])); await frame();
    expect(at("m5").zoom).toBe(small.zoom); // Smaller than 56 % already: it stays as it is.
    rerender(draw([])); await frame();
    for (let i = 0; i < 3; i++) fireEvent.keyDown(stage(), { key: "+" });
    await frame();
    rerender(draw(["m5"])); await frame();
    expect(at("m5").zoom).toBeGreaterThanOrEqual(0.56);
    const one = at("m5");
    rerender(draw(["m5", "m1", "m2", "m3", "m4", "m6", "m7", "m0"])); await frame();
    expect(at("m5").zoom).toBe(one.zoom);
  });
  it.each(["focus", "click"] as const)("shows all workers from the project of the agent chosen by %s", async how => {
    const all = largeDemo().sessions.map(session => session.id);
    const draw = (unfolded: string[]) => <Surface model={buildMapModel(demoInput(largeDemo(), unfolded))} actions={actions} onOpenNote={vi.fn()} Tile={Tile} ProjectHead={Head} />;
    const { rerender } = render(draw([]));
    const button = screen.getByRole("button", { name: "Quarry lead" });
    if (how === "focus") act(() => button.focus()); else fireEvent.click(button);
    rerender(draw(all)); await frame();
    const [, x, y, zoom] = /translate\((.+)px, (.+)px\) scale\((.+)\)/.exec(world().style.transform)!.map(Number), { left, top } = screen.getByRole("region", { name: "Quarry" }).style;
    expect(parseFloat(left) * zoom + x).toBeCloseTo(20, 0);
    expect(parseFloat(top) * zoom + y).toBeCloseTo(78, 0);
  });
  it("marks an agent when the map is pushed by key for the first time", () => {
    show();
    fireEvent.keyDown(stage(), { key: "ArrowRight", shiftKey: true });
    expect(document.activeElement?.closest("[data-tile]")).not.toBeNull();
  });
  it("goes to the manager of an agent that is folded away", () => {
    const ref = show();
    act(() => ref.current!.goTo("k1"));
    expect(document.activeElement?.textContent).toBe("Kiosk lead");
  });
  const camera = () => { const [, x, y, zoom] = /translate\((.+)px, (.+)px\) scale\((.+)\)/.exec(world().style.transform)!.map(Number); return { x, y, zoom }; };
  const onScreen = (id: string) => { const { x, y, zoom } = camera(), { left, top } = document.querySelector<HTMLElement>(`[data-tile="${id}"]`)!.style; return { x: parseFloat(left) * zoom + x, y: parseFloat(top) * zoom + y }; };

  it("Tab to an agent out of sight brings it into view, a click moves nothing", async () => {
    show();
    for (let i = 0; i < 5; i++) fireEvent.keyDown(stage(), { key: "+" });
    fireEvent.wheel(stage(), { deltaX: 4_000, deltaY: 4_000 }); await frame();
    const away = camera(), button = screen.getByRole("button", { name: "Website texts" });
    const byKeyboard = vi.spyOn(button, "matches").mockReturnValue(false);
    act(() => button.focus()); await frame();
    expect(camera()).toEqual(away);
    act(() => button.blur()); byKeyboard.mockReturnValue(true);
    act(() => button.focus()); await frame();
    expect(onScreen("t2").x).toBeGreaterThanOrEqual(20); expect(onScreen("t2").x).toBeLessThan(1440);
    expect(onScreen("t2").y).toBeGreaterThanOrEqual(78); expect(onScreen("t2").y).toBeLessThan(900);
  });
  it.each([["board", "Lantern", "Board"], ["ticket", "Lantern", /^Ticket Icons for the settings/], ["thread", "Tidepool", /^Tone of the website/]])("Tab to a %s out of sight brings its whole card into view", async (_, project, name) => {
    render(<Surface model={buildMapModel({ ...demoInput(smallDemo()), glance: demoGlance() })} actions={actions} onOpenNote={vi.fn()} Tile={Tile} ProjectHead={Head} />);
    fireEvent.wheel(stage(), { deltaX: 9_000, deltaY: 9_000 }); await frame();
    const button = screen.getByRole("button", { name }), place = button.closest<HTMLElement>(".m2-place")!; vi.spyOn(button, "matches").mockReturnValue(true); expect(place.dataset.board ?? place.dataset.talk).toBe(project);
    act(() => button.focus()); await frame();
    const { x, y, zoom } = camera(), left = parseFloat(place.style.left) * zoom + x, top = parseFloat(place.style.top) * zoom + y;
    expect(left).toBeGreaterThanOrEqual(0); expect(left).toBeLessThan(1440); expect(top).toBeGreaterThanOrEqual(0); expect(top).toBeLessThan(900);
  });
  it("starts at the kept place, and hands out the new one once it rests", async () => {
    const kept = { x: 12, y: 34, zoom: 0.5 }, onCamera = vi.fn();
    render(<Surface model={buildMapModel(demoInput(smallDemo()))} actions={actions} onOpenNote={vi.fn()} Tile={Tile} ProjectHead={Head} camera={kept} onCamera={onCamera} />);
    expect(camera()).toEqual(kept);
    fireEvent.wheel(stage(), { deltaX: 10, deltaY: 20 });
    await vi.waitFor(() => expect(onCamera).toHaveBeenCalledWith({ x: 2, y: 14, zoom: 0.5 }), { timeout: 5_000 });
  });
  it("says that it is moved while a finger pushes it, and no longer", () => {
    const ref = show();
    fireEvent.pointerDown(stage(), { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    expect(ref.current!.isMoving()).toBe(false);
    fireEvent.pointerMove(stage(), { pointerId: 1, buttons: 1, clientX: 160, clientY: 130 });
    expect(ref.current!.isMoving()).toBe(true);
    fireEvent.pointerUp(stage(), { pointerId: 1 });
    expect(ref.current!.isMoving()).toBe(false);
  });
  it("keeps its size and place while a terminal covers it", async () => {
    let read = () => {};
    vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { read = run; } observe() {} disconnect() {} });
    show(); await frame();
    const before = camera();
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ width: 0, height: 0, left: 0, top: 0 } as DOMRect);
    act(() => read()); await frame();
    expect(camera()).toEqual(before);
  });
  it.each(["ctrlKey", "metaKey", "altKey"])("leaves keys with %s to the browser", async held => {
    show(); await frame();
    const before = camera();
    for (const key of ["+", "-", "0", "ArrowRight"]) expect(fireEvent.keyDown(stage(), { key, [held]: true })).toBe(true);
    await frame();
    expect(camera()).toEqual(before);
  });
  it("draws every agent in the project the list puts it in, also under an old project name", () => {
    const input = demoInput(smallDemo(), ["k0"]), sessions = input.sessions.map(session => session.id === "k0" ? { ...session, projectName: "Old name" } : session.id === "k1" ? { ...session, projectName: "Elsewhere" } : session);
    const model = buildMapModel({ ...input, sessions });
    render(<Surface model={model} actions={actions} onOpenNote={vi.fn()} Tile={Tile} ProjectHead={Head} />);
    for (const name of ["Kiosk lead", "Receipt printer", "Card reader"]) expect(screen.getByRole("button", { name })).toBeTruthy();
    expect(document.querySelectorAll("[data-tile]")).toHaveLength(model.tiles.size);
    expect(model.tiles.get("k1")!.project).toBe("Kiosk");
  });
});
