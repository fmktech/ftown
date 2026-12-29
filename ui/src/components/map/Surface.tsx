"use client";

import { Fragment, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type Ref } from "react";
import { bringIntoView, middleTile, nextTile, zoomAt } from "./camera";
import { arrangementKey, chooseArrangement, detailAt, fitCamera, layoutMap, type Arrangement } from "./layout";
import { BoardCard, TalkCard } from "./Glance";
import { Lines, Ties } from "./Lines";
import type { Box, Camera, Detail, MapActions, MapModel, MapNote, ProjectHeadProps, TileProps } from "./types";
import "./surface.css";

export interface SurfaceHandle {
  /** Everything in view. */
  fit: () => void;
  zoom: (factor: number) => void;
  /** Brings an agent into view, or the manager it is folded into, and puts the focus on it. */
  goTo: (sessionId: string) => void;
  /** The keys of the map work from here on. */
  focus: () => void;
  /** A finger or the mouse moves the map now: news can wait. */
  isMoving: () => boolean;
}
interface SurfaceProps {
  model: MapModel;
  actions: MapActions;
  onOpenNote: (note: MapNote, opener: HTMLElement) => void;
  Tile: ComponentType<TileProps>;
  ProjectHead: ComponentType<ProjectHeadProps>;
  /** Kept from the last visit. Without it everything is in view. */
  camera?: Camera;
  onCamera?: (camera: Camera) => void;
  /** The agent that was open last. */
  last?: string;
  ref?: Ref<SurfaceHandle>;
}
/** Room for the bars at the top and at the bottom. */
const freeOf = (size: { w: number; h: number }): Box => ({ x: 20, y: 78, w: Math.max(200, size.w - 40), h: Math.max(200, size.h - 166) });
const ARROWS: Record<string, { x: number; y: number }> = { ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 }, ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 } };

/** The map that is pushed and zoomed. Moving it writes to the page directly, once for each frame and without React. */
export function Surface({ model, actions, onOpenNote, Tile, ProjectHead, camera: kept, onCamera, last, ref }: SurfaceProps) {
  const stage = useRef<HTMLDivElement>(null), world = useRef<HTMLDivElement>(null), ground = useRef<HTMLDivElement>(null);
  const camera = useRef<Camera>(kept ?? { x: 0, y: 0, zoom: 1 }), size = useRef({ w: 1200, h: 800 }), frame = useRef(0);
  /** Nobody has moved the map yet: it keeps everything in view when agents come and the window changes. */
  const untouched = useRef(!kept), pointers = useRef(new Map<number, { x: number; y: number }>()), dragged = useRef(false), wheelAt = useRef(0), ownFocus = useRef(false), saving = useRef(0), resting = useRef(0), drawn = useRef(0);
  const [measured, setMeasured] = useState<{ w: number; h: number }>(), [detail, setDetail] = useState<Detail>(detailAt(camera.current.zoom)), [marked, setMarked] = useState(last);

  const arrangement = useRef<Arrangement>(undefined);
  const layout = useMemo(() => {
    const free = freeOf(measured ?? size.current), key = arrangementKey(model, free.w, free.h);
    if (arrangement.current?.key !== key) arrangement.current = chooseArrangement(model, free.w, free.h);
    return layoutMap(model, arrangement.current);
  }, [model, measured]);
  const places = useRef(layout);
  places.current = layout;

  const draw = useCallback(() => {
    frame.current = 0;
    const surface = world.current, { x, y, zoom } = camera.current;
    if (!surface || !stage.current) return;
    surface.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    // The dots only shift by a part of their distance: painted once, moved by the browser.
    if (ground.current) ground.current.style.transform = `translate(${(x % 28 + 28) % 28}px, ${(y % 28 + 28) % 28}px)`;
    // Every tile reads this for its sizes, and what it shows. While the hand still zooms, the picture is only scaled; both follow when it rests, or one frame would have to lay out the whole map.
    const sizes = () => {
      setDetail(detailAt(camera.current.zoom));
      const inverse = (Math.ceil(20 / camera.current.zoom) / 20).toFixed(2);
      if (surface.style.getPropertyValue("--m2-iz") !== inverse) surface.style.setProperty("--m2-iz", inverse);
    };
    window.clearTimeout(resting.current);
    if (surface.style.getPropertyValue("--m2-iz") && zoom !== drawn.current) resting.current = window.setTimeout(sizes, 120); else sizes();
    drawn.current = zoom;
    if (Date.now() - wheelAt.current > 200 && pointers.current.size < 2) setDetail(detailAt(zoom));
  }, []);
  const move = useCallback((next: Camera, how: "at once" | "fly" = "at once") => {
    if (next === camera.current) return;
    camera.current = next;
    world.current?.classList.toggle("m2-fly", how === "fly");
    if (!frame.current) frame.current = requestAnimationFrame(draw);
    window.clearTimeout(saving.current);
    saving.current = window.setTimeout(() => onCamera?.(camera.current), 400);
  }, [draw, onCamera]);
  useEffect(() => () => { cancelAnimationFrame(frame.current); frame.current = 0; window.clearTimeout(saving.current); window.clearTimeout(resting.current); }, []);

  const whole = useCallback((how: "at once" | "fly") => {
    const { width, height } = places.current;
    if (width) move(fitCamera({ x: 0, y: 0, w: width, h: height }, freeOf(size.current)), how);
  }, [move]);
  useLayoutEffect(() => {
    const element = stage.current!;
    const read = () => {
      const { width: w, height: h } = element.getBoundingClientRect();
      if (!w || !h || (w === size.current.w && h === size.current.h)) return; // Hidden behind a terminal: it keeps its size.
      size.current = { w, h };
      setMeasured(size.current);
    };
    read(); draw();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [draw]);
  // Folding and unfolding: the tile in question stays where it is on the screen, and its team comes into view, never smaller than 56 %.
  const before = useRef<{ unfolded: Set<string>; layout: typeof layout }>(undefined);
  useLayoutEffect(() => {
    const now = new Set([...model.tiles.values()].filter(tile => tile.unfolded).map(tile => tile.session.id)), old = before.current;
    before.current = { unfolded: now, layout };
    const changed = old ? [...new Set([...now, ...old.unfolded])].filter(id => now.has(id) !== old.unfolded.has(id)) : [];
    if (!old || !changed.length) return;
    untouched.current = false;
    const free = freeOf(size.current), one = changed.length === 1 ? changed[0] : undefined;
    const anchor = [one, marked, middleTile(old.layout.tiles, camera.current, free)].find(id => id && old.layout.tiles.has(id) && layout.tiles.has(id));
    let next = camera.current;
    if (anchor) {
      const from = old.layout.tiles.get(anchor)!, to = layout.tiles.get(anchor)!;
      next = { ...next, x: next.x + (from.x - to.x) * next.zoom, y: next.y + (from.y - to.y) * next.zoom };
    }
    if (one && now.has(one)) {
      const boxes = [one, ...model.tiles.get(one)!.children].flatMap(id => layout.tiles.get(id) ?? []), x = Math.min(...boxes.map(box => box.x)), y = Math.min(...boxes.map(box => box.y));
      next = bringIntoView(next, { x, y, w: Math.max(...boxes.map(box => box.x + box.w)) - x, h: Math.max(...boxes.map(box => box.y + box.h)) - y }, free);
    }
    else if (!one && now.size > old.unfolded.size) {
      // Everything unfolded: to the start of the chosen agent's project, else of the first one.
      const chosen = marked && model.tiles.get(marked)?.project, area = layout.areas.get(chosen ?? "") ?? layout.areas.get(model.projects[0]?.name ?? "");
      if (area) next = { ...next, x: free.x - area.x * next.zoom, y: free.y - area.y * next.zoom };
    } else if (!one) {
      const tile = layout.tiles.get(anchor ?? (marked && model.seenAt(marked)) ?? model.projects[0]?.roots[0] ?? "");
      if (tile) next = bringIntoView(next, tile, free);
    }
    move(next, "fly");
    // Together with the tiles, not a frame later.
    if (frame.current) { cancelAnimationFrame(frame.current); draw(); }
  }, [model, layout, move, marked, draw]);

  useLayoutEffect(() => { if (untouched.current) { whole("at once"); if (frame.current) { cancelAnimationFrame(frame.current); draw(); } } }, [layout, measured, whole, draw]);

  const mark = useCallback((id: string) => {
    setMarked(id);
    const place = [...world.current?.querySelectorAll<HTMLElement>("[data-tile]") ?? []].find(element => element.dataset.tile === id);
    ownFocus.current = true;
    place?.querySelector<HTMLElement>("[data-open]")?.focus({ preventScroll: true });
    ownFocus.current = false;
  }, []);
  const focus = useCallback((id: string) => {
    const box = places.current.tiles.get(id);
    if (!box) return;
    untouched.current = false;
    move(bringIntoView(camera.current, box, freeOf(size.current)), "fly");
    mark(id);
  }, [move, mark]);
  const step = useCallback((factor: number) => { untouched.current = false; move(zoomAt(camera.current, factor, { x: size.current.w / 2, y: size.current.h / 2 }), "fly"); }, [move]);
  const fit = useCallback(() => { untouched.current = true; whole("fly"); }, [whole]);
  useImperativeHandle(ref, () => ({ fit, zoom: step, focus: () => stage.current?.focus({ preventScroll: true }), isMoving: () => (dragged.current && pointers.current.size > 0) || Date.now() - wheelAt.current < 200,
    goTo: id => { const seen = model.seenAt(id); if (seen) focus(seen); } }), [fit, step, focus, model]);

  useEffect(() => {
    const element = stage.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault(); // Or the browser zooms the page, or goes back.
      wheelAt.current = Date.now(); untouched.current = false;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size.current.h : 1, { left, top } = element.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) move(zoomAt(camera.current, Math.exp(-Math.max(-80, Math.min(80, event.deltaY * unit)) * 0.006), { x: event.clientX - left, y: event.clientY - top }));
      else move({ ...camera.current, x: camera.current.x - event.deltaX * unit, y: camera.current.y - event.deltaY * unit });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [move]);

  const down = (event: PointerEvent) => {
    if (event.button) return;
    if (!pointers.current.size) dragged.current = false;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
  };
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    const from = pointers.current.get(event.pointerId);
    if (!from) return;
    if (event.pointerType === "mouse" && !event.buttons) { pointers.current.delete(event.pointerId); return; } // Let go outside the window.
    const x = event.clientX - from.x, y = event.clientY - from.y;
    if (!dragged.current && Math.hypot(x, y) < 6) return; // Still a click.
    if (!dragged.current) { dragged.current = true; untouched.current = false; }
    // Only now: a captured pointer would take the click away from the button below it.
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId);
    const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1], now = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, now);
    if (!other) { move({ ...camera.current, x: camera.current.x + x, y: camera.current.y + y }); return; }
    const { left, top } = event.currentTarget.getBoundingClientRect(), apart = (point: { x: number; y: number }) => Math.max(1, Math.hypot(point.x - other.x, point.y - other.y));
    const pushed = { ...camera.current, x: camera.current.x + x / 2, y: camera.current.y + y / 2 };
    move(zoomAt(pushed, apart(now) / apart(from), { x: (now.x + other.x) / 2 - left, y: (now.y + other.y) / 2 - top }));
  };
  const up = (event: PointerEvent) => { pointers.current.delete(event.pointerId); };
  /** Chosen is the agent that has the focus, else the one used last. Safari gives a clicked button no focus, so a click counts too. */
  const choose = (event: { target: EventTarget }) => { const id = (event.target as HTMLElement).closest<HTMLElement>("[data-tile]")?.dataset.tile; if (id) setMarked(id); };
  /** Tab can go to what is out of sight. The browser would scroll the map under the camera, so the camera goes there. */
  const focused = (event: FocusEvent<HTMLElement>) => {
    choose(event);
    const target = event.target, frame = target.closest<HTMLElement>("[data-tile], [data-talk], [data-board], .m2-area");
    if (ownFocus.current || !frame || !target.matches(":focus-visible")) return;
    const { tile: id = "", talk = "", board = "" } = frame.dataset, tile = layout.tiles.get(id) ?? layout.talks.get(talk) ?? layout.boards.get(board), at = tile ?? layout.areas.get(frame.dataset.area ?? "");
    if (!at) return;
    // Measured against its frame: the camera may still be on its way.
    const outer = frame.getBoundingClientRect(), inner = target.getBoundingClientRect(), scale = outer.width / at.w || 1;
    const x = at.x + (inner.left - outer.left) / scale, y = at.y + (inner.top - outer.top) / scale, right = x + inner.width / scale, bottom = y + inner.height / scale;
    const box = tile ? { x: Math.min(x, tile.x), y: Math.min(y, tile.y), w: Math.max(right, tile.x + tile.w) - Math.min(x, tile.x), h: Math.max(bottom, tile.y + tile.h) - Math.min(y, tile.y) } : { x, y, w: right - x, h: bottom - y };
    const next = bringIntoView(camera.current, box, freeOf(size.current));
    if (next !== camera.current) { untouched.current = false; move(next, "fly"); }
  };
  const click = (event: MouseEvent) => { if (dragged.current && event.detail) { event.preventDefault(); event.stopPropagation(); } else choose(event); };

  const key = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
    const arrow = ARROWS[event.key], on = (event.target as HTMLElement).closest<HTMLElement>("[data-tile]")?.dataset.tile;
    if (arrow && event.shiftKey) { untouched.current = false; move({ ...camera.current, x: camera.current.x - arrow.x * 90, y: camera.current.y - arrow.y * 90 }, "fly");
      const middle = on ? undefined : middleTile(layout.tiles, camera.current, freeOf(size.current));
      if (middle) mark(middle);
    }
    else if (arrow) {
      const start = marked && layout.tiles.has(marked) ? marked : middleTile(layout.tiles, camera.current, freeOf(size.current));
      const next = on ? nextTile(layout.tiles, on, arrow) : start;
      if (next) focus(next);
    } else if (event.key === "0") fit();
    else if (event.key === "+" || event.key === "=") step(1.25);
    else if (event.key === "-") step(0.8);
    else if (event.key.toLowerCase() === "w" && !event.shiftKey && on && model.tiles.get(on)?.children.length) actions.toggleWorkers(on);
    else return;
    event.preventDefault();
  };

  return <div ref={stage} className="m2-stage" role="region" aria-label="Map of your agents" tabIndex={-1} onPointerDown={down} onPointerMove={drag} onPointerUp={up} onPointerCancel={up} onClickCapture={click} onFocus={focused} onKeyDown={key}
    onScroll={event => { if (event.target === event.currentTarget) event.currentTarget.scrollTo(0, 0); /* Browsers without `clip`. */ }}>
    <div ref={ground} className="m2-ground" aria-hidden="true" />
    <div ref={world} className="m2-world" data-detail={detail}>
      {/* Project by project, so that Tab goes from the tools of one to its agents. */}
      {model.projects.map(project => {
        const { x, y, w, h } = layout.areas.get(project.name)!, talkAt = layout.talks.get(project.name), boardAt = layout.boards.get(project.name);
        return <Fragment key={project.name}>
          <section className="m2-area" data-area={project.name} data-color={project.color} aria-label={project.name || "No project"} style={{ left: x, top: y, width: w, height: h }}>
            <ProjectHead project={project} detail={detail} actions={actions} />
          </section>
          {[...model.tiles.values()].filter(tile => tile.project === project.name).map(tile => {
            const id = tile.session.id, place = layout.tiles.get(id)!;
            return <div key={id} className="m2-place" data-tile={id} data-color={project.color} style={{ left: place.x, top: place.y }}><Tile tile={tile} detail={detail} marked={marked === id} actions={actions} onOpenNote={onOpenNote} /></div>;
          })}
          {project.talk && talkAt && <div className="m2-place" data-talk={project.name} style={{ left: talkAt.x, top: talkAt.y, height: talkAt.h }}><TalkCard project={project} now={project.talk} actions={actions} /></div>}
          {project.board && boardAt && <div className="m2-place" data-board={project.name} style={{ left: boardAt.x, top: boardAt.y, width: boardAt.w, height: boardAt.h }}><BoardCard project={project} now={project.board} actions={actions} /></div>}
        </Fragment>;
      })}
      <Ties model={model} layout={layout} />
      <Lines model={model} layout={layout} />
    </div>
  </div>;
}
