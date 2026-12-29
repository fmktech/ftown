import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { stringSetCodec, usePersistentState } from "@/lib/use-persistent-state";
import type { Session } from "@/types";
import { Icon } from "./icons";
import { agentName, reviewKey, stuckKey } from "./model";
import type { MapNote } from "./types";

const NONE: ReadonlySet<string> = new Set(), UNDO_MS = 10_000, MAX_KEPT = 200;
/** One thing put away: what an agent says on its card, or that it is stuck. */
interface Gone { session: Session; stuck: boolean }
interface Said { gone: readonly Gone[]; failed?: string }
const keyOf = ({ session, stuck }: Gone) => stuck ? stuckKey(session) : reviewKey(session);
const wordOf = ({ session, stuck }: Gone) => stuck ? "warning" : session.card?.state === "blocked" ? "question" : "review";

/**
 * Reviews, questions on a card and warnings the person has put away. The computer of the agent keeps it, for all devices; this device keeps
 * it until the computer has said so, and for good with a computer that cannot.
 */
export function useReviews({ sessions, dismissReview, dismissSessionBlock }: Pick<DashboardController, "sessions" | "dismissReview" | "dismissSessionBlock">, store: string): { away: ReadonlySet<string>; dismiss: (notes: readonly Pick<MapNote, "kind" | "sessionId" | "key">[]) => void; line: ReactNode } {
  const [away, setAway] = usePersistentState<Set<string>>(`${store}:reviews`, NONE as Set<string>, stringSetCodec), [said, setSaid] = useState<Said | null>(null);
  const now = useRef({ sessions, dismissReview, dismissSessionBlock }); now.current = { sessions, dismissReview, dismissSessionBlock };
  // Forgotten once the computer keeps it, or the agent has another one or none. An agent that is not in the list may come again. The list this device has kept,
  // shown until the computer answers, has no cards: it decides nothing.
  useEffect(() => {
    const known = new Map(sessions.map(session => [session.id, session]));
    setAway(before => {
      const next = new Set([...before].filter(key => { const session = known.get(key.slice(key.indexOf(":") + 1, key.indexOf("@"))); return !session || session.lastKnownOnly || stuckKey(session) === key || (reviewKey(session) === key && !session.card?.reviewDismissed); }));
      return next.size === before.size ? before : next;
    });
  }, [sessions, away, setAway]);

  const put = useCallback(async (which: readonly Gone[], gone: boolean) => {
    const keep = (some: readonly Gone[], yes: boolean) => setAway(before => { const next = new Set(before); for (const item of some) { const key = keyOf(item); if (key) { if (yes) next.add(key); else next.delete(key); } } return new Set([...next].slice(-MAX_KEPT)); });
    keep(which, gone); setSaid(gone ? { gone: which } : null);
    const asked = which.filter(({ session, stuck }) => stuck || session.card?.reviewId), done = await Promise.allSettled(asked.map(({ session, stuck }) => stuck ? now.current.dismissSessionBlock(session) : now.current.dismissReview(session, gone)));
    const failed = asked.filter((_, at) => done[at].status === "rejected"), first = done.find(result => result.status === "rejected");
    if (!failed.length) return;
    if (gone) keep(failed, false);
    setSaid({ gone: failed, failed: first?.reason instanceof Error ? first.reason.message : "Try again." });
  }, [setAway]);
  const dismiss = useCallback((notes: readonly Pick<MapNote, "kind" | "sessionId" | "key">[]) => {
    // Only what the person saw: the agent may have come to something else meanwhile, and that note stays.
    const which = notes.flatMap(note => { const session = now.current.sessions.find(item => item.id === note.sessionId), item = session && { session, stuck: note.kind === "stuck" }, key = item && keyOf(item); return key && (item.stuck ? key.startsWith(`${note.key}@`) : key === note.key) ? [item] : []; });
    if (which.length) void put(which, true);
  }, [put]);
  // It goes by itself: the agent can still be found by its tile. What failed stays until it is read.
  useEffect(() => { if (!said || said.failed) return; const timer = setTimeout(() => setSaid(null), UNDO_MS); return () => clearTimeout(timer); }, [said]);

  const many = (said?.gone.length ?? 0) > 1, names = said && (many ? `${said.gone.length} ${wordOf(said.gone[0])}s` : `The ${wordOf(said.gone[0])} of ${agentName(said.gone[0].session)}`);
  // The computer has forgotten a warning, so that cannot be taken back.
  const back = said && !said.failed && !said.gone.some(item => item.stuck);
  const line = useMemo(() => said && <div className="m2-gone"><p role={said.failed ? "alert" : "status"}>{said.failed ? `${names} could not be changed. ${said.failed}` : `${names} ${many ? "are" : "is"} dismissed.`}</p>
    {back && <button type="button" className="m2-way" onClick={() => void put(said.gone, false)}>Undo</button>}<button type="button" className="m2-button" aria-label="Close" title="Close" onClick={() => setSaid(null)}><Icon name="close" /></button></div>, [said, names, many, back, put]);
  return { away, dismiss, line };
}
