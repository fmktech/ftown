import { useEffect, useRef, useState } from "react";
import { isFinishedNotice } from "../../../bridge/src/finished-notice";
import type { Session } from "@/types";
import { inboxItemKey, isWithParent, type InboxEntry } from "./SessionInbox";

/**
 * Says once that the open agent waits. What arrives covers nothing, so a screen reader would not notice it. Polite: it waits until the
 * person has finished typing. What was there when the agent was opened, or when its computer first told what waits, is not said.
 */
export function ArrivalVoice({ session, known, entries }: { session: Session | null; /** Its computer has told what waits. */ known: boolean; entries: readonly InboxEntry[] }) {
  const heard = useRef<{ id: string; known: boolean; keys: Set<string> }>({ id: "", known: false, keys: new Set() });
  const [said, setSaid] = useState<{ key: string; words: string } | null>(null);
  const id = session ? `${session.bridgeId}:${session.id}` : "", name = session?.name || session?.prompt?.slice(0, 36) || "The open agent";
  const waiting = entries.filter(entry => entry.session.id === session?.id && !isWithParent(entry.notice) && !isFinishedNotice(entry.notice)).map(inboxItemKey);
  useEffect(() => {
    const before = heard.current, same = before.id === id, fresh = waiting.filter(key => !before.keys.has(key));
    heard.current = { id, known: (same && before.known) || known, keys: new Set([...(same ? before.keys : []), ...waiting]) };
    if (!same) setSaid(null); else if (before.known && fresh.length) setSaid({ key: fresh[0], words: `${name} is waiting for you` });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, known, waiting.join("\n")]);
  return <p aria-live="polite" className="inbox-visually-hidden">{said && <span key={said.key}>{said.words}</span>}</p>;
}
