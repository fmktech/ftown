"use client";

import { useMapNews } from "@/hooks/dashboard/useMapNews";
import type { MapView } from "@/hooks/dashboard/useMapView";

/** On a phone the words have a line of their own, and all buttons stand side by side below. */
const BAR = "flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center sm:gap-3 border-b border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 py-2 text-sm";

/** Says that the map is on its way, or why today's page is here and not the map. `quiet`: a terminal is open, which must not lose rows to a piece of news. */
export function MapNotice({ view: { waiting, problem, turnOn, dismissProblem, Face }, account, quiet }: { view: MapView; account: string; quiet: boolean }) {
  // Switched off in an older release, by the person or by an error: that release did not say which.
  const { news, close } = useMapNews(account, "left", !quiet && !Face && !waiting && !problem);
  if (waiting) return <p role="status" className="shrink-0 border-b border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 py-3 text-sm">Loading the map…</p>;
  if (news) return <div role="status" className={BAR}>
    <span className="sm:mr-auto">ftown now opens with the map.</span>
    <div className="flex gap-2"><button type="button" className="btn-accent min-h-11 flex-auto px-2 sm:flex-none sm:px-4" onClick={() => { close(); turnOn(); }}>Map view</button>
    <button type="button" className="btn-ghost min-h-11 flex-auto px-2 sm:flex-none sm:px-4" onClick={close}>Not now</button></div>
  </div>;
  if (!problem) return null;
  return <div role="status" className={BAR}>
    <span className="sm:mr-auto">{problem === "ready" ? "The map is ready." : problem === "missed" ? "This is the list of your agents. The map of them did not load this time." : problem === "slow" ? "The map takes long to load." : problem === "stopped" ? "The map had an error and was switched off." : "The map could not be loaded. After an update, load the page again."}</span>
    <div className="flex gap-2"><button type="button" className="btn-accent min-h-11 flex-auto px-2 sm:flex-none sm:px-4" onClick={turnOn}>{problem === "ready" ? "Open the map" : "Try again"}</button>
    {/* A file that hangs is not asked for a second time by "Try again". */}
    {(problem === "failed" || problem === "slow") && <button type="button" className="btn-ghost min-h-11 flex-auto px-2 sm:flex-none sm:px-4" onClick={() => window.location.reload()}>Load page again</button>}
    <button type="button" className="btn-ghost min-h-11 flex-auto px-2 sm:flex-none sm:px-4" onClick={dismissProblem}>Not now</button></div>
  </div>;
}
