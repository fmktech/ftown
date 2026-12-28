"use client";

import type { MapView } from "@/hooks/dashboard/useMapView";

/** Says that the map is on its way, or why today's page is here and not the map. */
export function MapNotice({ view: { waiting, problem, turnOn, dismissProblem } }: { view: MapView }) {
  if (waiting) return <p role="status" className="shrink-0 border-b border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 pb-3 text-sm" style={{ paddingTop: "calc(12px + env(safe-area-inset-top))" }}>Loading the map…</p>;
  if (!problem) return null;
  return <div role="status" className="flex shrink-0 flex-wrap items-center gap-3 border-b border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 py-2 text-sm">
    <span className="mr-auto">{problem === "ready" ? "The map is ready." : problem === "slow" ? "The map takes long to load." : problem === "stopped" ? "The map had an error and was switched off." : "The map could not be loaded. After an update, load the page again."}</span>
    <button type="button" className="btn-accent min-h-11 px-4" onClick={turnOn}>{problem === "ready" ? "Open the map" : "Try again"}</button>
    {problem === "failed" && <button type="button" className="btn-ghost min-h-11 px-4" onClick={() => window.location.reload()}>Load page again</button>}
    <button type="button" className="btn-ghost min-h-11 px-4" onClick={dismissProblem}>Not now</button>
  </div>;
}
