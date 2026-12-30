import { useEffect, useMemo, useRef } from "react";
import { v4 as uuidv4 } from "uuid";
import type { KeepBegun } from "@/components/AttentionDrafts";
import type { InboxEntry } from "@/components/SessionInbox";
import { BegunReplies, type Question } from "@/lib/begun-replies";
import type { useBridgeRpc } from "@/hooks/useBridgeRpc";
import type { MessageClient } from "@/lib/message-client";

/** Not beside the first screen of a terminal. */
const ASK_AFTER_MS = 5_000;
const OVER = new Set(["attention_not_found", "session_unavailable"]), OLDER = new Set(["unknown_command", "unsupported_command"]);
const nameOf = ({ bridgeId, sessionId, eventId }: Question) => JSON.stringify([bridgeId, sessionId, eventId]);

/**
 * What was typed for a question and not sent, in this browser. A text whose question is not open on this page: its computer is asked for
 * exactly that question, and the text goes when it is closed. Any other answer proves nothing, then the text goes by its age.
 */
export function useBegunReplies({ client, account, ready, inbox, sendCommand }: {
  client: MessageClient | null; account: string; ready: ReadonlySet<string>; inbox: readonly InboxEntry[]; sendCommand: ReturnType<typeof useBridgeRpc>["sendCommand"];
}): KeepBegun {
  const replies = useMemo(() => new BegunReplies(client, account), [client, account]);
  const asked = useRef(new Set<string>()), send = useRef(sendCommand); send.current = sendCommand;
  const open = JSON.stringify(inbox.flatMap(({ session, notice }) => notice.attentionId ? [nameOf({ bridgeId: session.bridgeId, sessionId: session.id, eventId: notice.attentionId })] : []).sort());
  useEffect(() => {
    const now = new Set(JSON.parse(open) as string[]);
    for (const name of now) asked.current.delete(name);
    const timer = setTimeout(() => {
      for (const question of replies.questions()) {
        const name = nameOf(question), { bridgeId, sessionId, eventId } = question;
        if (now.has(name) || asked.current.has(name) || !ready.has(bridgeId)) continue;
        asked.current.add(name);
        void send.current({ type: "get_session_attention_result", requestId: uuidv4(), payload: { bridgeId, sessionId, eventId } }).catch(() => null).then(result => {
          const data = result?.data as { state?: unknown; eventId?: unknown; code?: unknown } | undefined, code = String(data?.code);
          if (result?.success ? data?.state === "resolved" && data.eventId === eventId : OVER.has(code)) replies.drop(question);
          // Still open (a child's question is not in this list), or no answer: again when something changes here.
          else if (!OLDER.has(code)) asked.current.delete(name);
        });
      }
    }, ASK_AFTER_MS);
    return () => clearTimeout(timer);
  }, [replies, ready, open]);
  return useMemo(() => ({ replies, ready }), [replies, ready]);
}
