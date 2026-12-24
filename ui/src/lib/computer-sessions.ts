import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import { blockReasonLabel } from "@/components/SessionBlockBadge";
import type { Session } from "@/types";
import { isWithParentNotice } from "./hook-events";

export interface ComputerSession {
  session: Session;
  needsYou: boolean;
  /** What it waits for, or what it last said it is doing. */
  note?: string;
}

function entry(session: Session, activity?: SessionActivity): ComputerSession | null {
  const { block, card, status } = session;
  const notice = activity?.attention;
  // The same cases that mark a row in the session list as waiting for the user.
  if (notice && !isWithParentNotice(notice)) return { session, needsYou: true, note: notice.title };
  if (block) return { session, needsYou: true, note: blockReasonLabel(block.reason) };
  if (status === "error" || card?.state === "failed") return { session, needsYou: true, note: card?.state === "failed" ? card.headline : "Error" };
  return status === "running" || status === "pending" ? { session, needsYou: false, note: card?.headline } : null;
}

/** Per computer: the sessions that run or need the user, those that need the user first. */
export function computerSessions(sessions: readonly Session[], activity: ReadonlyMap<string, SessionActivity>): Map<string, ComputerSession[]> {
  const result = new Map<string, ComputerSession[]>();
  for (const session of sessions) {
    const found = entry(session, activity.get(session.id));
    if (found) result.set(session.bridgeId, [...result.get(session.bridgeId) ?? [], found]);
  }
  for (const list of result.values()) list.sort((a, b) => Number(b.needsYou) - Number(a.needsYou));
  return result;
}
