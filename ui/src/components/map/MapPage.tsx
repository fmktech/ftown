"use client";

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { acts } from "@/lib/person";
import { Bars } from "./Bars";
import { hiddenWaiting } from "./hidden";
import { Menu, type MenuActions, type MenuProps } from "./Menu";
import { NoStart } from "./NewAgent";
import { NotePanel, type NotePanelProps } from "./NotePanel";
import { PhoneList } from "./PhoneList";
import { ProjectHead } from "./ProjectHead";
import { Surface, type SurfaceHandle } from "./Surface";
import { Tile } from "./Tile";
import type { Camera, MapActions, MapModel, MapNote } from "./types";
import "./map.css";

type Kind = keyof MapModel["waiting"];
export interface MapPageProps {
  model: MapModel;
  actions: MapActions;
  look: "light" | "dark";
  hidden?: boolean;
  phone: boolean;
  menu: Omit<MenuProps, "onClose" | "workers" | "hiddenProjects" | "actions" | "offline"> & { hiddenProjects: string[]; offline: number; actions: Omit<MenuActions, "toggleWorkers"> };
  /** Folds or unfolds every manager. */
  onAllWorkers: (shown: boolean) => void;
  inboxOpen: boolean;
  /** The inbox in its panel, where nothing else shows it. */
  inbox?: ReactNode;
  onSearch: () => void;
  /** What an opened note answers with. */
  notes: NotePanelProps["inbox"];
  /** Filled with the way to move the map from outside. */
  surface: React.RefObject<SurfaceHandle | null>;
  page?: React.RefObject<HTMLDivElement | null>;
  camera?: Camera;
  onCamera?: (camera: Camera) => void;
  /** Computers whose agents are not known, and why the map is empty. */
  about?: React.ReactNode;
  empty?: React.ReactNode;
  /** The agent that was open last. */
  last?: string;
}

/** The map with its bars and panels, from plain data: the page and the preview both draw this. */
export function MapPage({ model, actions, look, hidden = false, phone, menu, onAllWorkers, inboxOpen, inbox, onSearch, notes, surface, page: given, camera, onCamera, last, about, empty }: MapPageProps) {
  const [menuOpen, setMenuOpen] = useState(false), [open, setOpen] = useState<{ note: MapNote; opener: HTMLElement }>();
  const onOpenNote = useCallback((note: MapNote, opener: HTMLElement) => setOpen({ note, opener }), []), closeNote = useCallback(() => setOpen(undefined), []);
  const noStart = useContext(NoStart), own = useRef<HTMLDivElement>(null), page = given ?? own, turn = useRef<Partial<Record<Kind, string>>>({});
  const tiles = [...model.tiles.values()], managers = tiles.filter(tile => tile.children.length > 0);
  const workers = managers.some(tile => tile.unfolded) ? "shown" as const : "folded" as const;
  /** In a hidden project, and on the way to its place on the map. `asked`: somebody who does something else meanwhile keeps the front. */
  const coming = useRef<{ id: string; kind?: Kind; asked: number } | null>(null);
  const goTo = useCallback((id: string, kind?: Kind) => {
    if (surface.current) { surface.current.goTo(id); return; }
    // The phone's list has them all at its top.
    const notes = [...page.current?.querySelectorAll<HTMLElement>(".m2-waiting .m2-note") ?? []];
    (notes.find(note => note.dataset.of === id && (!kind || note.classList.contains(`m2-note-${kind}`))))?.focus();
  }, [surface]);
  const showHidden = useCallback((kind?: Kind) => {
    const { projects, sessions } = hiddenWaiting(model.waiting, model.hidden, kind);
    if (!sessions.length) return;
    coming.current = { id: sessions[0], kind, asked: acts() };
    actions.showProjects(projects);
  }, [model, actions]);
  useEffect(() => {
    const next = coming.current;
    if (!next || !model.seenAt(next.id)) return;
    coming.current = null;
    if (!hidden && acts() === next.asked) goTo(next.id, next.kind);
  }, [model, hidden, goTo]);

  /** Each press goes one further, in the order of the map. */
  const next = useCallback((kind: Kind) => {
    const ids = model.waiting[kind].filter(id => model.seenAt(id)), id = ids[(ids.indexOf(turn.current[kind] ?? "") + 1) % ids.length];
    turn.current[kind] = id;
    if (!id) showHidden(kind);
    else if (surface.current) goTo(id);
    else {
      const notes = [...page.current?.querySelectorAll<HTMLElement>(`.m2-waiting .m2-note-${kind}`) ?? []];
      notes[(notes.findIndex(note => note === document.activeElement) + 1) % notes.length]?.focus();
    }
  }, [model, surface, goTo, showHidden]);
  // Behind a terminal a panel would wait for a person who is no longer looking for it.
  useEffect(() => { if (hidden) { setMenuOpen(false); setOpen(undefined); } }, [hidden]);
  const menuActions = useMemo<MenuActions>(() => ({ ...menu.actions, toggleWorkers: () => onAllWorkers(workers === "folded") }), [menu.actions, onAllWorkers, workers]);

  // The map has the keys from the start, and again after a window closed whose button is gone.
  useEffect(() => {
    if (hidden || phone) return;
    const idle = () => document.activeElement === document.body && !document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]');
    const frame = requestAnimationFrame(() => { if (idle()) surface.current?.focus(); });
    const lost = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.target !== document.body || !idle()) return;
      // With a panel open they may be the rest of a sentence whose field has just closed or was switched off: no letter is a command then.
      const panel = document.querySelector<HTMLElement>(".m2 .m2-panel");
      if (panel) panel.focus({ preventScroll: true }); else surface.current?.focus();
      const again = new globalThis.KeyboardEvent("keydown", { key: event.key, code: event.code, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, bubbles: true, cancelable: true });
      if (document.activeElement !== document.body && !document.activeElement!.dispatchEvent(again)) event.preventDefault();
    };
    window.addEventListener("keydown", lost);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("keydown", lost); };
  }, [hidden, phone, surface]);

  const key = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement).closest("input, textarea, select, [contenteditable], [role=dialog], [data-quiet]")) return;
    const letter = event.key.toLowerCase();
    if (letter === "m") setMenuOpen(true);
    else if (letter === "w" && event.shiftKey) onAllWorkers(workers === "folded");
    else if (letter === "q") actions.openInbox();
    else if (letter === "n") {
      const on = (event.target as HTMLElement).closest<HTMLElement>("[data-tile]")?.dataset.tile;
      // Without a computer the button in the bar says why.
      if (noStart) page.current?.querySelector<HTMLElement>(".m2-new")?.click();
      else actions.newAgent((on && model.tiles.get(on)?.project) || "");
    } else if (event.key === "/") onSearch();
    else return;
    event.preventDefault();
  };

  // Cut off at its edges: the ring of the map would show as a line where a phone's camera leaves room at the sides.
  return <div ref={page} className="m2 relative overflow-clip min-h-0 min-w-0 flex-1" data-look={look} style={{ display: hidden ? "none" : "block" }} aria-hidden={hidden} onKeyDown={key}>
    {phone ? <PhoneList model={model} actions={actions} onOpenNote={onOpenNote} about={about && <div className="m2-about m2-today">{about}</div>} empty={empty} onShowHidden={() => showHidden()} />
      : <Surface ref={surface} model={model} actions={actions} onOpenNote={onOpenNote} Tile={Tile} ProjectHead={ProjectHead} camera={camera} onCamera={onCamera} last={last} />}
    {!phone && (about || !model.projects.length) && <div className="m2-about m2-today">{about}{!model.projects.length && <div className="m2-nothing">{empty ?? "No agents yet"}</div>}</div>}
    <Bars waiting={model.waiting} news={model.news} hidden={hiddenWaiting(model.waiting, model.hidden)} onShowHidden={() => showHidden()} online={menu.computers - menu.offline} computers={menu.computers} actions={actions} onNext={next} onFit={() => surface.current?.fit()} onZoom={factor => surface.current?.zoom(factor)}
      onSearch={onSearch} onMenu={() => setMenuOpen(open => !open)} workers={managers.length ? workers : undefined} onWorkers={() => onAllWorkers(workers === "folded")} />
    {menuOpen && !inboxOpen && <Menu {...menu} workers={workers} actions={menuActions} onClose={() => setMenuOpen(false)} />}
    {open && !hidden && !inboxOpen && <NotePanel key={open.note.key} {...open} model={model} actions={actions} inbox={notes} phone={phone} onClose={closeNote} />}
    {inboxOpen && !hidden && inbox}
  </div>;
}
