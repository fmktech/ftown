import { useMemo, useRef } from "react";
import type { BridgeIdentity } from "@/components/BridgeBadge";
import type { AttentionAnswerSubmitResult } from "@/components/AttentionAnswerForm";
import { attentionAnswerSubmitResult, inboxEntries, inboxItemKey, inboxSections, isWithParent, noticeKey, replyBlockedReason, waitingInboxCount, type InboxEntry } from "@/components/SessionInbox";
import type { useAllSessionEvents } from "@/hooks/useAllSessionEvents";
import type { useBridgeRpc } from "@/hooks/useBridgeRpc";
import type { useComputers } from "@/hooks/dashboard/useComputers";
import { nameComputer } from "@/lib/computer-name";
import { queueSessionReply } from "@/lib/session-reply";
import type { Session } from "@/types";
import type { AttentionAnswerEntry } from "../../../../bridge/src/attention-prompt-protocol";

type Events = ReturnType<typeof useAllSessionEvents>;
type Computers = ReturnType<typeof useComputers>;

/** What waits for the person, and every way to answer it. */
export function useAttentionActions({ account, sendCommand, securityRuntime, commandReadyIds, bridges, peerRoutes, bridgeIdentities, sessions, kept, projectSessions, sessionActivity,
  answerSessionAttention, answerAttentionItem, clearSessionAttention, dismissAttentionItem, refreshSessionAttention }: {
  account: string; sendCommand: ReturnType<typeof useBridgeRpc>["sendCommand"]; bridgeIdentities: ReadonlyMap<string, BridgeIdentity>;
  sessions: Session[]; /** Whose questions are in the inbox: on the map also those of hidden projects. */ kept: Session[]; projectSessions: Session[];
} & Pick<Computers, "securityRuntime" | "commandReadyIds" | "bridges" | "peerRoutes">
  & Pick<Events, "sessionActivity" | "answerSessionAttention" | "answerAttentionItem" | "clearSessionAttention" | "dismissAttentionItem" | "refreshSessionAttention">) {
  const canReply = (bridgeId: string) => !!securityRuntime?.bridge(bridgeId)?.permissions.includes("control");
  const inbox = inboxEntries(kept, sessionActivity, bridges, new Set(), new Set(), commandReadyIds, canReply, peerRoutes, bridgeIdentities);
  // Parent-routed non-escalated items wait "with parent": they never count toward needs-you counts or pushes.
  const shownIds = new Set(projectSessions.map(session => session.id));
  /** Without hidden projects: for today's number, the jump key and notifications. */
  const shownInbox = kept === projectSessions ? inbox : inbox.filter(entry => shownIds.has(entry.session.id));
  const waitingCount = waitingInboxCount(shownInbox);
  const inboxRef = useRef(inbox);
  inboxRef.current = inbox;
  // Open attention per session for the overview's children table, from the same entries the inbox renders.
  const openAttentionBySession = useMemo(() => {
    const counts = new Map<string, { open: number; withParent: number }>();
    for (const entry of inbox) {
      const current = counts.get(entry.session.id) ?? { open: 0, withParent: 0 };
      current.open += 1;
      if (isWithParent(entry.notice)) current.withParent += 1;
      counts.set(entry.session.id, current);
    }
    return counts;
  }, [inbox]);
  // The jump key follows the Inbox page. Finished work only counts once no question is left: the key goes on from the selected session, so it would come before an older question.
  const inboxGroups = inboxSections(shownInbox);
  const jumpIds = (inboxGroups.waiting.length ? inboxGroups.waiting : inboxGroups.finished).map(entry => entry.session.id);
  /** An item with typed text after it closed, with what is known of its session now; null while it is still open. */
  const describeClosed = (entry: InboxEntry): InboxEntry | null => {
    const notice = sessionActivity.get(entry.session.id)?.attention;
    if (notice && inboxItemKey({ ...entry, notice }) === inboxItemKey(entry)) return null;
    const session = sessions.find(item => item.id === entry.session.id && item.bridgeId === entry.session.bridgeId);
    const newer = !!notice && (notice.attentionSequence ?? notice.receivedAt) > (entry.notice.attentionSequence ?? entry.notice.receivedAt);
    return { ...entry, session: session ?? entry.session, closed: newer ? "replaced" : "closed",
      replyDisabledReason: session ? replyBlockedReason(session, bridgeIdentities.get(session.bridgeId)?.name || entry.bridgeName, commandReadyIds, canReply) : "This session is not available any more." };
  };
  /** Runs an inbox action; its messages then name the computer of the session. */
  const namingComputer = <Input, Result extends void | AttentionAnswerSubmitResult>(run: (entry: InboxEntry, input: Input) => Promise<Result>) => async (entry: InboxEntry, input: Input): Promise<Result> => {
    const named = (text: string) => nameComputer(text, bridgeIdentities.get(entry.session.bridgeId)?.name);
    try {
      const result = await run(entry, input);
      return result && { ...result, message: named(result.message) };
    } catch (error) { throw error instanceof Error ? new Error(named(error.message), { cause: error }) : error; }
  };
  const replyToInbox: (entry: InboxEntry, message: string) => Promise<void> = namingComputer(async (entry, message: string) => {
    const current = sessions.find(session => session.id === entry.session.id && session.bridgeId === entry.session.bridgeId);
    const notice = sessionActivity.get(entry.session.id)?.attention;
    // A closed item says so itself; the text typed for it still goes to its session, under the item's own id.
    if (entry.closed) return replyChildAttention(entry, message);
    if (!current || !notice || noticeKey(current.id, notice) !== noticeKey(entry.session.id, entry.notice)) throw new Error("This message has changed. Review the latest notice.");
    if (current.status !== "running") throw new Error("This session is no longer running. Open it to check.");
    if (!commandReadyIds.has(current.bridgeId)) throw new Error("Reconnect the computer that runs this session before replying.");
    if (!canReply(current.bridgeId)) throw new Error("This browser does not have permission to reply to this session.");
    await queueSessionReply(sendCommand, account, { ...entry, session: current }, message);
    if (entry.notice.attentionId) await refreshSessionAttention(current.id);
  });
  const answerInbox = namingComputer(async (entry, answers: AttentionAnswerEntry[]): Promise<AttentionAnswerSubmitResult> => {
    const current = sessions.find(session => session.id === entry.session.id && session.bridgeId === entry.session.bridgeId);
    const notice = sessionActivity.get(entry.session.id)?.attention;
    if (!current || !notice || noticeKey(current.id, notice) !== noticeKey(entry.session.id, entry.notice)) return { ok: false, message: "This message has changed. Review the latest notice." };
    if (current.status !== "running") return { ok: false, message: "This session is no longer running. Open it to check." };
    if (!commandReadyIds.has(current.bridgeId)) return { ok: false, message: "Reconnect the computer that runs this session before replying." };
    if (!canReply(current.bridgeId)) return { ok: false, message: "This browser does not have permission to answer this session." };
    const result = await answerSessionAttention(current.id, notice, answers);
    return attentionAnswerSubmitResult(current.name || current.prompt?.slice(0, 36) || "Session", result);
  });
  /** The entry is the session's live inbox item (same guarded path as the inbox). */
  const isLiveEntry = (entry: InboxEntry): boolean => {
    const notice = sessionActivity.get(entry.session.id)?.attention;
    return !!notice && !!entry.notice.attentionId && notice.attentionId === entry.notice.attentionId
      && noticeKey(entry.session.id, notice) === noticeKey(entry.session.id, entry.notice);
  };
  const answerChildAttention = namingComputer(async (entry, answers: AttentionAnswerEntry[]): Promise<AttentionAnswerSubmitResult> => {
    if (isLiveEntry(entry)) return answerInbox(entry, answers);
    const current = sessions.find(session => session.id === entry.session.id && session.bridgeId === entry.session.bridgeId);
    if (!current) return { ok: false, message: "The session is unavailable. Reconnect and try again." };
    if (current.status !== "running") return { ok: false, message: "This session is no longer running. Open it to check." };
    if (!commandReadyIds.has(current.bridgeId)) return { ok: false, message: "Reconnect the computer that runs this session before replying." };
    if (!canReply(current.bridgeId)) return { ok: false, message: "This browser does not have permission to answer this session." };
    // Same answer_session_attention RPC the inbox uses; the bridge allows a human answer to a parent-routed item.
    const result = await answerAttentionItem(current.id, entry.notice, answers);
    return attentionAnswerSubmitResult(current.name || current.prompt?.slice(0, 36) || "Session", result);
  });
  const dismissChildAttention = async (entry: InboxEntry) => {
    if (isLiveEntry(entry)) { await clearSessionAttention(entry.session.id, entry.notice); return; }
    if (!entry.notice.attentionId) throw new Error("This message has changed. Review the latest notice.");
    await dismissAttentionItem(entry.session.id, entry.notice.attentionId);
  };
  const replyChildAttention: (entry: InboxEntry, message: string) => Promise<void> = namingComputer(async (entry, message: string) => {
    if (!entry.closed && isLiveEntry(entry)) return replyToInbox(entry, message);
    const current = sessions.find(session => session.id === entry.session.id && session.bridgeId === entry.session.bridgeId);
    if (!current) throw new Error("The session is unavailable. Reconnect and try again.");
    if (current.status !== "running") throw new Error("This session is no longer running. Open it to check.");
    if (!commandReadyIds.has(current.bridgeId)) throw new Error("Reconnect the computer that runs this session before replying.");
    if (!canReply(current.bridgeId)) throw new Error("This browser does not have permission to reply to this session.");
    await queueSessionReply(sendCommand, account, { ...entry, session: current }, message);
    await refreshSessionAttention(current.id);
  });

  return { canReply, inbox, shownInbox, inboxRef, waitingCount, openAttentionBySession, jumpIds, describeClosed, replyToInbox, answerInbox, answerChildAttention, dismissChildAttention, replyChildAttention };
}
