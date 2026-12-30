import { isFinishedNotice } from "../../../bridge/src/finished-notice";
import { isWithParent, type InboxEntry } from "@/components/SessionInbox";
import { childSessionsOf } from "@/components/SessionOverview";
import type { Session } from "@/types";

/** The Overview is closed. What became of an answer is said beside its button, because the Overview would have said it. */
export interface OverviewAway { said: { message: string; warn: boolean } | null }
/** The button that opens it again, with what must not be missed meanwhile. */
export interface OverviewOffer extends OverviewAway { count: number; blocked: boolean; onOpen: () => void }

/** What the agents below this one want from the person, from what the page knows anyway: no question to a computer. */
export function childrenWant(session: Session, sessions: Session[], inbox: readonly InboxEntry[]): { count: number; blocked: boolean } {
  const children = childSessionsOf(session, sessions), ids = new Set(children.map(child => child.id));
  return { count: inbox.filter(({ session: { id }, notice }) => ids.has(id) && !isWithParent(notice) && !isFinishedNotice(notice)).length, blocked: children.some(child => !!child.block || child.card?.state === "blocked") };
}
/** For a screen reader. It begins with the word that is seen. */
export const overviewWords = ({ count, blocked }: Pick<OverviewOffer, "count" | "blocked">) =>
  ["Overview", count > 0 && `${count} open ${count === 1 ? "request" : "requests"}`, blocked && "an agent is blocked"].filter(Boolean).join(", ");
