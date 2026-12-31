import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { acts, onAct } from "@/lib/person";
import { chooseMap, loadMap, mapComes, mapFailed, mapKnown, mapStart } from "@/lib/map-loader";
import type { SessionInboxPage } from "@/components/SessionInbox";
import type { TerminalNow } from "@/components/Terminal";
import type { DashboardController } from "./useDashboardController";

/* The map as the first page, unless the person chose today's page on this device. Nothing of the map itself is imported here: today's page must not load it. */

export interface MapFaceProps { c: DashboardController; view: MapView; /** A terminal covers the map. */ hidden: boolean; /** Today's Inbox page, for the panel of the map. */ inbox: Omit<ComponentProps<typeof SessionInboxPage>, "open"> }
type Face = ComponentType<MapFaceProps>;
/** Of any agent, as on its tile. `null` as long as the map does not know it. */
export type AgentPart = "mark" | "words" | "pr" | "sign";
/** For each of the two places. */
export interface TerminalFrame { bar: readonly ((now: TerminalNow) => ReactNode)[]; /** The open question, below the terminal. */ band: readonly ReactNode[]; /** Where the right terminal is going to stand. */ wait: ReactNode; /** For the lines of the Overview. */ agent: (sessionId: string, part: AgentPart) => ReactNode }
/** Place on the page, kept in the browser's own entry: `null` is the map, else the open agent. The address does not change. */
interface Mark { at: string | null; /** This entry was added on top of the map: back leads there. */ above?: true; /** Two agents beside each other, left and right. `at` has the keyboard. */ pair?: Pair }
export type Pair = readonly [string, string];
const KEY = "ftownMap";
const GIVE_UP_MS = 3_000, AGENT_WAIT_MS = 10_000;

const isId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(id);
function readMark(state: unknown = typeof window === "undefined" ? null : window.history.state): Mark | null {
  const mark = state && typeof state === "object" ? (state as Record<string, unknown>)[KEY] : undefined;
  if (!mark || typeof mark !== "object" || !("at" in mark)) return null;
  const { at, above, pair } = mark as { at: unknown; above?: unknown; pair?: unknown };
  const two = Array.isArray(pair) && pair.length === 2 && pair.every(isId) && pair[0] !== pair[1] && isId(at) && pair.includes(at) ? { pair: pair as unknown as Pair } : {};
  return at === null || isId(at) ? { at, ...(above === true && { above }), ...two } : null;
}
/** For every place that cleans the address: it must not lose where the page is. Without the map it is `null`, as always. Next's own marks are left out, or Next misses the change. */
export function keptMark(): Record<string, Mark> | null {
  const mark = readMark();
  return mark && { [KEY]: mark };
}

/** "missed": the map did not load for somebody who has never seen it. */
export type MapProblem = "slow" | "failed" | "missed" | "stopped" | "ready";
export interface MapView {
  /** The map's code, once the map is the page. `null` on today's page. */
  Face: Face | null;
  /** The page starts with the map and its code is on the way: neither page is shown yet, for three seconds at most. */
  waiting: boolean;
  problem: MapProblem | null;
  dismissProblem: () => void;
  /** The map is seen, no agent. Also while an agent of a reload is not in the list yet: without it there is no bar and no way on. */
  atMap: boolean;
  turnOn: () => void;
  /** `problem`: why, when it is not the person who does it. */
  turnOff: (problem?: MapProblem) => void;
  toMap: () => void;
  /** An agent that was asked for is there now. `asked`: `acts()` of that moment. True: open it. False: the person went on, it is offered instead. */
  bring: (sessionId: string, asked: number) => boolean;
  /** The agent that is offered. */
  offer: string | null;
  offerIt: (sessionId: string) => void;
  dismissOffer: () => void;
  /** An agent was opened, from wherever. */
  opened: (sessionId: string) => void;
  /** The browser went to an agent, by back, forward or a reload. */
  wanted: string | null;
  /** It stood beside another one then. */
  wantedPair: Pair | null;
  /** Who is in front now, for a reload and the way back. */
  standing: (at: string, pair: Pair | null) => void;
  arrived: () => void;
  /** What waits for the person as the map counts it, for page title and app badge. `null` on today's page, which has its own number. */
  count: number | null;
  setCount: (count: number) => void;
  /** What the map puts around the open terminal. Missing on today's page, which has its own. */
  frame: TerminalFrame | undefined;
  setFrame: (frame: TerminalFrame | undefined) => void;
}

export function useMapView(account: string): MapView {
  const [on, setOn] = useState(false), [Face, setFace] = useState<Face | null>(null), [problem, setProblem] = useState<MapProblem | null>(() => typeof window !== "undefined" && mapStart(account) === "failed" ? "stopped" : null);
  const [waiting, setWaiting] = useState(() => typeof window !== "undefined" && mapStart(account) === "map"), [at, setAt] = useState<string | null>(null), [wanted, setWanted] = useState<string | null>(null), [wantedPair, setWantedPair] = useState<Pair | null>(null), [offer, setOffer] = useState<string | null>(null), [count, setCount] = useState<number | null>(null), [frame, setFrame] = useState<TerminalFrame | undefined>();
  const live = useRef({ on: false, at: null as string | null, asked: 0, loading: false, early: null as string | null, /** `history.back()` works only a moment later. */ leaving: false, pair: null as Pair | null, /** This load has its page. Only the person changes it from now on. */ settled: false });
  const place = useCallback((next: string | null) => { live.current.at = next; setAt(next); }, []);

  const opened = useCallback((sessionId: string) => {
    if (!live.current.on) {
      // A link can be quicker than the map's code: the map then starts with that agent.
      if (live.current.loading) live.current.early = sessionId;
      return;
    }
    setWanted(null); setOffer(null);
    if (live.current.at === sessionId) return;
    // Its entry comes when the step back has arrived, or that step would undo it.
    if (live.current.leaving) { place(sessionId); return; }
    if (live.current.at === null) {
      // Going back brings the old address back too: with the agent in it, the map would open that agent again.
      const url = new URL(window.location.href);
      url.searchParams.delete("session"); url.searchParams.delete("attention");
      window.history.replaceState({ [KEY]: { at: null } }, "", `${url.pathname}${url.search}${url.hash}`);
      window.history.pushState({ [KEY]: { at: sessionId, above: true } }, "");
    } else window.history.replaceState({ [KEY]: { at: sessionId, ...(readMark()?.above && { above: true }) } }, "");
    place(sessionId);
  }, [place]);

  /** `giveUp`: the page starts with the map, nobody has pressed for it. */
  const start = useCallback((giveUp: boolean) => {
    const turn = ++live.current.asked, asked = acts();
    live.current.loading = true; live.current.early = null;
    setProblem(null); setWaiting(giveUp);
    // Too late is too late: the page does not jump to the map while somebody already works in today's page.
    const end = (problem: MapProblem | null, face?: Face) => {
      if (turn !== live.current.asked) return;
      live.current.asked++; live.current.loading = false; live.current.settled = true;
      window.clearTimeout(timer);
      setWaiting(false);
      const late = !!face && !giveUp && acts() !== asked;
      setProblem(late ? "ready" : problem);
      if (!face || late) return;
      // Before the map is drawn for the first time, and writes entries of its own.
      if (giveUp) mapComes(account); else chooseMap(account, true);
      const mark = readMark();
      if (!mark) window.history.replaceState({ [KEY]: { at: null } }, "");
      live.current.on = true; setOn(true); setFace(() => face);
      place(mark?.at ?? null); setWanted(mark?.at ?? null); setWantedPair(mark?.pair ?? null);
      if (live.current.early) opened(live.current.early);
    };
    // Who has pressed for it goes on waiting, and is told after the same time. Who has never seen the map hears nothing of its being late: today's page is whole, and the next load tries again.
    const stranger = giveUp && !mapKnown(account);
    const timer = window.setTimeout(() => { if (giveUp) end(stranger ? null : "slow"); else if (turn === live.current.asked) setProblem("slow"); }, GIVE_UP_MS);
    loadMap().then(face => end(null, face), () => end(stranger ? "missed" : "failed"));
  }, [account, place, opened]);
  useEffect(() => {
    // Another account in an open page changes nothing to be seen, and the map goes on under the new name.
    if (live.current.on) mapComes(account);
    else if (!live.current.settled) { if (mapStart(account) === "map") start(true); else { live.current.settled = true; setWaiting(false); } }
    return () => { live.current.asked++; live.current.loading = false; };
  }, [account, start]);

  useEffect(() => {
    if (!on) return;
    const pop = (event: PopStateEvent) => {
      const opened = live.current.leaving && live.current.at;
      live.current.leaving = false;
      if (opened) { window.history.pushState({ [KEY]: { at: opened, above: true, ...(live.current.pair && { pair: live.current.pair }) } }, ""); return; }
      const mark = readMark(event.state), next = mark?.at ?? null;
      place(next); setWanted(next); setWantedPair(mark?.pair ?? null);
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, [on, place]);

  const toMap = useCallback(() => {
    if (!live.current.on || live.current.at === null) return;
    const above = readMark()?.above;
    setWanted(null); place(null);
    if (live.current.leaving) return;
    if (above) { live.current.leaving = true; window.history.back(); } else window.history.replaceState({ [KEY]: { at: null } }, "");
  }, [place]);
  const standing = useCallback((at: string, pair: Pair | null) => {
    if (!live.current.on || live.current.at === null) return;
    live.current.pair = pair; place(at);
    if (!live.current.leaving) window.history.replaceState({ [KEY]: { at, ...(readMark()?.above && { above: true }), ...(pair && { pair }) } }, "");
  }, [place]);
  const bring = useCallback((sessionId: string, asked: number) => {
    if (!live.current.on || acts() === asked) return true;
    setOffer(sessionId);
    return false;
  }, []);
  useLayoutEffect(() => {
    if (!wanted) return;
    // The agent of a reload may still be missing from the list. On a slow line it may come after the wait: then it is offered too.
    const end = () => { setOffer(wanted); toMap(); }, timer = window.setTimeout(end, AGENT_WAIT_MS), quiet = onAct(end);
    return () => { window.clearTimeout(timer); quiet(); };
  }, [wanted, toMap]);
  const turnOff = useCallback((problem: MapProblem | null = null) => {
    if (problem) mapFailed(account); else chooseMap(account, false);
    live.current.asked++; live.current.settled = true; live.current.on = live.current.loading = live.current.leaving = false;
    setOn(false); setFace(null); setWaiting(false); setProblem(problem); setWanted(null); setOffer(null); setCount(null); place(null);
    window.history.replaceState(null, "");
  }, [account, place]);
  const turnOn = useCallback(() => start(false), [start]), dismissProblem = useCallback(() => setProblem(null), []), arrived = useCallback(() => setWanted(null), []), dismissOffer = useCallback(() => setOffer(null), []);

  return useMemo(() => ({ Face: on ? Face : null, waiting, problem, dismissProblem, atMap: on && (at === null || wanted !== null), turnOn, turnOff, toMap, opened, bring, offer, dismissOffer, offerIt: setOffer, wanted, wantedPair, standing, arrived, count: on ? count : null, setCount, frame: on ? frame : undefined, setFrame }),
    [on, Face, waiting, problem, dismissProblem, at, turnOn, turnOff, toMap, opened, bring, offer, dismissOffer, wanted, wantedPair, standing, arrived, count, frame]);
}
