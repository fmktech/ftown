import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { stringSetCodec, usePersistentState } from "@/lib/use-persistent-state";
import type { Session } from "@/types";
import { Icon } from "./icons";
import { agentName, reviewKey } from "./model";

const NONE: ReadonlySet<string> = new Set(), UNDO_MS = 10_000, MAX_KEPT = 200;
interface Said { sessions: readonly Session[]; failed?: string }

/**
 * Reviews the person has put away. The computer of the agent keeps it, for all devices; this device keeps it until the computer has
 * said so, and for good with a computer that cannot.
 */
export function useReviews({ sessions, dismissReview }: Pick<DashboardController, "sessions" | "dismissReview">, store: string): { away: ReadonlySet<string>; dismiss: (ids: readonly string[]) => void; line: ReactNode } {
  const [away, setAway] = usePersistentState<Set<string>>(`${store}:reviews`, NONE as Set<string>, stringSetCodec), [said, setSaid] = useState<Said | null>(null);
  const now = useRef({ sessions, dismissReview }); now.current = { sessions, dismissReview };
  // Forgotten once the computer keeps it, or the agent has another review or none. An agent that is not in the list may come again. The list this device has kept,
  // shown until the computer answers, has no cards: it decides nothing.
  useEffect(() => {
    const known = new Map(sessions.map(session => [session.id, session]));
    setAway(before => {
      const next = new Set([...before].filter(key => { const session = known.get(key.slice("review:".length, key.lastIndexOf("@"))); return !session || session.lastKnownOnly || (reviewKey(session) === key && !session.card?.reviewDismissed); }));
      return next.size === before.size ? before : next;
    });
  }, [sessions, away, setAway]);

  const put = useCallback(async (which: readonly Session[], gone: boolean) => {
    const keep = (some: readonly Session[], yes: boolean) => setAway(before => { const next = new Set(before); for (const session of some) { const key = reviewKey(session); if (key) { if (yes) next.add(key); else next.delete(key); } } return new Set([...next].slice(-MAX_KEPT)); });
    keep(which, gone); setSaid(gone ? { sessions: which } : null);
    const asked = which.filter(session => session.card?.reviewId), done = await Promise.allSettled(asked.map(session => now.current.dismissReview(session, gone)));
    const failed = asked.filter((_, at) => done[at].status === "rejected"), first = done.find(result => result.status === "rejected");
    if (!failed.length) return;
    if (gone) keep(failed, false);
    setSaid({ sessions: failed, failed: first?.reason instanceof Error ? first.reason.message : "Try again." });
  }, [setAway]);
  const dismiss = useCallback((ids: readonly string[]) => {
    const which = now.current.sessions.filter(session => ids.includes(session.id) && reviewKey(session));
    if (which.length) void put(which, true);
  }, [put]);
  // It goes by itself: the review can still be found by its tile. What failed stays until it is read.
  useEffect(() => { if (!said || said.failed) return; const timer = setTimeout(() => setSaid(null), UNDO_MS); return () => clearTimeout(timer); }, [said]);

  const names = said && (said.sessions.length === 1 ? `The review of ${agentName(said.sessions[0])}` : `${said.sessions.length} reviews`), many = (said?.sessions.length ?? 0) > 1;
  const line = useMemo(() => said && <div className="m2-gone"><p role={said.failed ? "alert" : "status"}>{said.failed ? `${names} could not be changed. ${said.failed}` : `${names} ${many ? "are" : "is"} dismissed.`}</p>
    {!said.failed && <button type="button" className="m2-way" onClick={() => void put(said.sessions, false)}>Undo</button>}<button type="button" className="m2-button" aria-label="Close" title="Close" onClick={() => setSaid(null)}><Icon name="close" /></button></div>, [said, names, many, put]);
  return { away, dismiss, line };
}
