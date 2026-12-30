import { useEffect, useMemo, useRef } from "react";
import { v4 as uuidv4 } from "uuid";
import type { KeepBegun } from "@/components/AttentionDrafts";
import type { InboxEntry } from "@/components/SessionInbox";
import { BegunReplies, type Question } from "@/lib/begun-replies";
import { unconfirmedReply } from "@/lib/session-reply";
import type { AttentionAnswerEntry } from "../../../../bridge/src/attention-prompt-protocol";
import type { useBridgeRpc } from "@/hooks/useBridgeRpc";
import type { MessageClient } from "@/lib/message-client";

/** Not beside the first screen of a terminal. */
const ASK_AFTER_MS = 5_000;
const OLDER = new Set(["unknown_command", "unsupported_command"]);
/** The answer that closed the question is the one that was filled in here: it arrived. */
const sameAnswer = (theirs: unknown, ours: readonly AttentionAnswerEntry[] | undefined) => {
  const plain = (entries: readonly AttentionAnswerEntry[]) => JSON.stringify(entries.map(({ selected, text }) => [[...selected].sort((a, b) => a - b), text?.trim() ?? ""]));
  try { return !!ours && plain((theirs as { answers: AttentionAnswerEntry[] }).answers) === plain(ours); } catch { return false; }
};
const nameOf = ({ bridgeId, sessionId, eventId }: Question) => JSON.stringify([bridgeId, sessionId, eventId]);

/**
 * What was typed for a question and not sent, in this browser. A text whose question is not open on this page: its computer is asked for
 * exactly that question. When it is closed the text stays, marked, and its agent says so (UnsentReplyStrip). Any other answer proves nothing,
 * then the text goes by its age.
 */
export function useBegunReplies({ client, account, ready, inbox, sendCommand }: {
  client: MessageClient | null; account: string; ready: ReadonlySet<string>; inbox: readonly InboxEntry[]; sendCommand: ReturnType<typeof useBridgeRpc>["sendCommand"];
}): KeepBegun {
  const replies = useMemo(() => new BegunReplies(client, account), [client, account]);
  const asked = useRef(new Set<string>()), send = useRef(sendCommand); send.current = sendCommand;
  const open = JSON.stringify(inbox.flatMap(({ session, notice }) => notice.attentionId ? [nameOf({ bridgeId: session.bridgeId, sessionId: session.id, eventId: notice.attentionId })] : []).sort());
  useEffect(() => {
    const now = new Set(JSON.parse(open) as string[]);
    for (const name of now) {
      asked.current.delete(name);
      const [bridgeId, sessionId, eventId] = JSON.parse(name) as string[]; replies.open({ bridgeId, sessionId, eventId });
    }
    const timer = setTimeout(() => {
      for (const question of replies.questions()) {
        const name = nameOf(question), { bridgeId, sessionId, eventId } = question;
        if (now.has(name) || asked.current.has(name) || !ready.has(bridgeId)) continue;
        asked.current.add(name);
        void send.current({ type: "get_session_attention_result", requestId: uuidv4(), payload: { bridgeId, sessionId, eventId } }).catch(() => null).then(result => {
          const data = result?.data as { state?: unknown; eventId?: unknown; code?: unknown; answer?: unknown } | undefined, code = String(data?.code);
          if (!result?.success && code === "session_unavailable") replies.drop(question);
          else if (result?.success ? data?.state === "resolved" && data.eventId === eventId : code === "attention_not_found") {
            const begun = replies.read(question);
            if (!begun || sameAnswer(data?.answer, begun.answer?.entries)) replies.drop(question);
            else replies.close(question, unconfirmedReply(account, { session: { bridgeId, id: sessionId }, notice: { attentionId: eventId, receivedAt: 0 } }, begun.reply) ? "maybe" : "unsent");
          }
          // Still open (a child's question is not in this list), or no answer: again when something changes here.
          else if (!OLDER.has(code)) asked.current.delete(name);
        });
      }
    }, ASK_AFTER_MS);
    return () => clearTimeout(timer);
  }, [replies, account, ready, open]);
  return useMemo(() => ({ replies, ready }), [replies, ready]);
}
