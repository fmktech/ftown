import { useEffect, useMemo, useRef, useState } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { CHECKING } from "@/lib/pq/checking";
import { activeStep } from "./active-step";
import { buildMapModel, keepColors } from "./model";
import type { MapComputer, MapGlance, MapInput, MapModel } from "./types";

const PAUSE_MS = 250, COVERED_MS = 2_000, MINUTE_MS = 60_000;

/** The newest value, at most once in `pause`, and not while `wait` says so. */
export function useSteady<T>(value: T, wait: () => boolean, pause = PAUSE_MS): T {
  const [shown, setShown] = useState(value), last = useRef(0), newest = useRef(value), waiting = useRef(wait);
  newest.current = value; waiting.current = wait;
  useEffect(() => {
    if (Object.is(value, shown)) return;
    let timer = 0;
    const look = () => {
      if (waiting.current()) { timer = window.setTimeout(look, PAUSE_MS); return; }
      last.current = Date.now(); setShown(newest.current);
    };
    timer = window.setTimeout(look, Math.max(0, last.current + pause - Date.now()));
    return () => window.clearTimeout(timer);
  }, [value, shown, pause]);
  return shown;
}

type Known = Pick<DashboardController, "sessions" | "sessionActivity" | "lastActivity" | "workspaceById" | "inbox" | "projectGroups" | "boards" | "bridgeIdentities" | "offlineBridges" | "directlyReachableBridgeIds" | "currentComputerIds">;

function readColors(key: string): Record<string, unknown> {
  try { const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "{}"); return stored && typeof stored === "object" ? stored as Record<string, unknown> : {}; } catch { return {}; }
}

/** The map's model from what the page knows. `wait` is true while a finger moves the map. Covered by a terminal it only keeps the count fresh. */
export function useMapModel({ sessions, sessionActivity, lastActivity, workspaceById, inbox, projectGroups, boards, bridgeIdentities, offlineBridges, directlyReachableBridgeIds, currentComputerIds }: Known, unfolded: ReadonlySet<string>, seen: ReadonlySet<string>, wait: () => boolean, covered: boolean, colorStore: string, glance: MapGlance): { model: MapModel; colors: ReadonlyMap<string, number>; tileOf: MapModel["tileOf"] } {
  const { projects, visibleProjects, hiddenProjects } = projectGroups, hiddenNames = [...projects.keys()].filter(name => hiddenProjects.has(name));
  // It changes with nearly every piece of news, and is shown in coarse steps: looked at once a minute, and when the model is made anew anyway.
  const times = useRef(lastActivity), [minute, setMinute] = useState(0);
  times.current = lastActivity;
  useEffect(() => { const timer = setInterval(() => setMinute(now => now + 1), MINUTE_MS); return () => clearInterval(timer); }, []);
  // As text: the computers are new objects with every drawing.
  const lines = JSON.stringify([...workspaceById?.values() ?? []].flatMap(({ bridgeId, path }) => path === CHECKING ? [[bridgeId, "checking"]] : path === "Reconnecting" ? [[bridgeId, "reconnecting"]] : []));
  const known = JSON.stringify([...projects.keys()].map(name => ({ name, id: boards?.projects.find(project => project.name === name)?.id })));
  const colors = useMemo(() => {
    const kept = keepColors(JSON.parse(known) as Array<{ name: string; id?: string }>, readColors(colorStore));
    try { localStorage.setItem(colorStore, JSON.stringify(kept.store)); } catch { /* Then they are chosen anew at the next start. */ }
    return kept.colors;
  }, [known, colorStore]);
  const input = useMemo<Omit<MapInput, "unfolded" | "seen">>(() => { const now = Date.now(), unsure = new Map(JSON.parse(lines) as Array<[string, MapComputer["line"]]>); return {
    sessions, activity: sessionActivity, inbox,
    projects: visibleProjects.map(name => ({ name, color: colors.get(name) ?? 0, roots: (projects.get(name) ?? []).map(node => node.session.id), boards: (boards?.projects ?? []).filter(project => project.name === name).length })),
    hidden: hiddenNames.map(name => ({ name, roots: (projects.get(name) ?? []).map(node => node.session.id) })),
    lastActive: new Map(sessions.flatMap(({ id }) => { const step = activeStep(times.current.get(id), now); return step ? [[id, step] as const] : []; })),
    computerOf: ({ bridgeId: id }): MapComputer => {
      const away = offlineBridges.get(id), line = away ? undefined : unsure.get(id);
      return { id, name: bridgeIdentities.get(id)?.name ?? id, path: away ? "offline" : currentComputerIds.has(id) ? "local" : directlyReachableBridgeIds.has(id) ? "direct" : "relay", ...(away?.lastSeen && { lastSeen: away.lastSeen }), ...(line && { line }) };
    },
    // A project that is hidden or shown changes `visibleProjects` too. `projects` and `visibleProjects` are made anew with each drawing, from the sessions and the stored order below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }; }, [sessions, sessionActivity, inbox, JSON.stringify(visibleProjects), lines, minute, lastActivity.size, colors, boards, bridgeIdentities, offlineBridges, directlyReachableBridgeIds, currentComputerIds]);
  const steady = useSteady(input, wait, covered ? COVERED_MS : PAUSE_MS);
  // Folding is an answer to a click: it does not wait.
  const beside = useSteady(glance, wait);
  const model = useMemo(() => buildMapModel({ ...steady, unfolded, seen, glance: beside }), [steady, unfolded, seen, beside]);
  // An agent made just now is opened before the map knows it.
  return { model, colors, tileOf: id => model.tileOf(id) ?? buildMapModel({ ...input, unfolded, seen }).tileOf(id) };
}
