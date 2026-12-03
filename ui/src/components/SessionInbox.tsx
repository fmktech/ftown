"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import type { ManualInputNotice } from "@/lib/hook-events";
import { isWithParentNotice } from "@/lib/hook-events";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { BridgeInfo } from "@/hooks/useBridges";
import type { Command, CommandResponse, Session } from "@/types";
import { v4 as uuidv4 } from "uuid";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";
import type { AnswerSessionAttentionResult } from "@/hooks/useAllSessionEvents";
import { AttentionAnswerForm, type AttentionAnswerSubmitResult } from "./AttentionAnswerForm";

export interface InboxEntry { session: Session; notice: ManualInputNotice; bridgeName: string; replyDisabledReason?: string; /** Name of the parent session a parent-routed item is waiting with, resolved from the session list. */ parentName?: string }
/** Queue exactly one browser reply; ambiguous outcomes require an explicit user decision. */
export async function queueSessionReply(send: (command: Command) => Promise<CommandResponse>, entry: InboxEntry, message: string): Promise<void> {
  let response: CommandResponse;
  const payload = entry.notice.attentionId
    ? { bridgeId: entry.session.bridgeId, sessionId: entry.session.id, message, eventId: entry.notice.attentionId }
    : { bridgeId: entry.session.bridgeId, sessionId: entry.session.id, message };
  try { response = await send({ type: "send_message", requestId: uuidv4(), payload }); }
  catch { throw new Error("Reply may have been queued. Check the session before sending again."); }
  const data = response.data && typeof response.data === "object" && !Array.isArray(response.data) ? response.data as Record<string, unknown> : null;
  if (response.success) {
    if (data?.sessionId === entry.session.id && typeof data.messageId === "string" && data.messageId.trim() && data.status === "queued") return;
    throw new Error("Reply may have been queued. Check the session before sending again.");
  }
  const code = data?.code;
  if (code === "permission_denied" || code === "approval_required") throw new Error("This browser does not have permission to reply to this session.");
  if (code === "unknown_command" || code === "unsupported_command" || response.error === "Unknown command type: send_message") throw new Error("This computer needs a bridge upgrade before replies can be sent.");
  if (code === "invalid_request") throw new Error("Check your reply and try again.");
  if (code === "session_unavailable") throw new Error("This session is no longer running. Open it to check.");
  if (code === "mail_not_ready") throw new Error("Session mail is not ready. Reconnect the computer and try again.");
  throw new Error("Reply may have been queued. Check the session before sending again.");
}
/** Turn the bridge's answer outcome into the one-line result the answer form shows. */
export function attentionAnswerSubmitResult(name: string, result: AnswerSessionAttentionResult): AttentionAnswerSubmitResult {
  if (result.ok) {
    if (result.delivery === "waiter") return { ok: true, message: `Answer delivered to ${name}.` };
    if (result.delivery === "mail") return { ok: true, message: `Answer queued in ${name}’s inbox.` };
    return { ok: true, message: "Answer saved, but mail delivery failed. The agent can read it with ftown sessions attention-status." };
  }
  switch (result.code) {
    case "attention_already_resolved": return { ok: false, message: "This question was already answered or dismissed." };
    case "attention_not_found": return { ok: false, message: "This question no longer exists." };
    case "attention_not_answerable": return { ok: false, message: "This message has no question to answer. Dismiss it or open the session." };
    case "answer_waiter_gone": return { ok: false, message: "This bridge needs an update to queue your answer after the session stops waiting. You can still answer in the terminal." };
    case "invalid_answer": return { ok: false, message: `The answer was rejected: ${result.message}` };
    case "invalid_attention_request": return { ok: false, message: "The answer request was malformed. Try again." };
    case "permission_denied": case "approval_required": return { ok: false, message: "This browser does not have permission to answer this session." };
    case "session_unavailable": return { ok: false, message: "This session is no longer running. Open it to check." };
    case "wrong_bridge": return { ok: false, message: "This message belongs to another computer. Open it there." };
    case "attention_not_ready": return { ok: false, message: "This computer is not ready to answer. Try again in a moment." };
    default: return { ok: false, message: result.message };
  }
}
export function noticeKey(sessionId: string, notice: ManualInputNotice): string {
  return JSON.stringify([sessionId, notice.type, notice.attentionId ?? null, notice.attentionSequence ?? null, notice.receivedAt, notice.title, notice.message]);
}
export function inboxItemKey(entry: InboxEntry): string {
  return entry.notice.attentionId ? `att:${entry.notice.attentionId}` : `sess:${entry.session.id}@${entry.notice.receivedAt}`;
}
export function inboxEntries(sessions: readonly Session[], activity: ReadonlyMap<string, SessionActivity>, bridges: readonly BridgeInfo[], hiddenSessions: ReadonlySet<string>, hiddenBridges: ReadonlySet<string>, ready: ReadonlySet<string>, canControl: (bridgeId: string) => boolean, peerRoutes?: ReadonlyMap<string, { label: string }>): InboxEntry[] {
  return sessions.flatMap(session => {
    const notice = activity.get(session.id)?.attention;
    if (!notice || hiddenSessions.has(session.id) || hiddenBridges.has(session.bridgeId)) return [];
    const bridgeName = bridges.find(bridge => bridge.bridgeId === session.bridgeId)?.hostname || peerRoutes?.get(session.bridgeId)?.label || session.bridgeId;
    const replyDisabledReason = session.status !== "running" ? "This session is not running." : !ready.has(session.bridgeId) ? "Reconnect this computer before replying." : !canControl(session.bridgeId) ? "This browser does not have control permission for this computer." : undefined;
    const routedParent = notice.route === "parent" && notice.routedTo ? sessions.find(candidate => candidate.id === notice.routedTo) : undefined;
    const parentName = notice.route === "parent" && notice.routedTo
      ? routedParent ? routedParent.name || routedParent.prompt?.slice(0, 36) || routedParent.id : notice.routedTo
      : undefined;
    return [{ session, notice, bridgeName, replyDisabledReason, ...(parentName ? { parentName } : {}) }];
  }).sort((a, b) => b.notice.receivedAt - a.notice.receivedAt);
}

/** A parent-routed item the parent has not escalated yet: greyed "with parent", expandable, outside the waiting counts. */
export function isWithParent(notice: Pick<ManualInputNotice, "route" | "escalatedAt">): boolean {
  return isWithParentNotice(notice);
}

/** Items that count toward the title-bar waiting prefix and the inbox trigger badge. */
export function waitingInboxCount(entries: readonly InboxEntry[]): number {
  return entries.filter(entry => !isWithParent(entry.notice)).length;
}

export function InboxItemBody({ entry, onOpenSession, onDismiss, onReply, onAnswer, hideOpenSession, initiallyExpanded = false }: { entry: InboxEntry; onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult>; hideOpenSession?: boolean; initiallyExpanded?: boolean }) {
  const [draft, setDraft] = useState(""); const [message, setMessage] = useState(""); const [error, setError] = useState("");
  const [sending, setSending] = useState(false); const [dismissing, setDismissing] = useState(false);
  const withParent = isWithParent(entry.notice);
  const [expanded, setExpanded] = useState(!withParent || initiallyExpanded);
  const sendingRef = useRef(false), dismissingRef = useRef(false);
  const name = entry.session.name || entry.session.prompt?.slice(0, 36) || "Session";
  async function send() {
    if (sendingRef.current || entry.replyDisabledReason || !draft.trim() || draft.length > 65536) return;
    sendingRef.current = true; setSending(true); setError(""); setMessage("");
    try { await onReply(entry, draft); setDraft(""); setMessage("Reply queued."); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Could not send reply. It may have been queued; check before sending again."); }
    finally { sendingRef.current = false; setSending(false); }
  }
  async function dismiss(): Promise<boolean> {
    if (dismissingRef.current) return false;
    dismissingRef.current = true; setDismissing(true); setError("");
    try { await onDismiss(entry); return true; }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Could not dismiss this message. Try again."); return false; }
    finally { dismissingRef.current = false; setDismissing(false); }
  }
  async function answerInTerminal() { if (await dismiss()) onOpenSession(entry.session.id); }
  const prompt = entry.notice.attentionId ? entry.notice.prompt : undefined;
  const hookPrompt = prompt?.channel === "hook";
  // An item the bridge tracks durably but that carries no question cannot be
  // answered (the bridge answers "This attention request has no question to
  // answer"), so it never offers an answer form. When its session is gone there
  // is nobody left to receive a reply either: offer only Dismiss/Open.
  const sessionGone = entry.session.status !== "running";
  const hasNoQuestion = !!entry.notice.attentionId && !prompt;
  const trackedWithoutQuestion = hasNoQuestion && sessionGone;
  const normalizeText = (text?: string) => (text ?? "").trim().replace(/\s+/g, " ");
  const messageDuplicatesQuestion = !!prompt && prompt.questions.length === 1 && normalizeText(entry.notice.message) === normalizeText(prompt.questions[0].question);
  const answeredBy = entry.notice.answeredBy?.kind === "session" ? entry.notice.answeredBy : undefined;
  const answeredByLabel = answeredBy ? answeredBy.name || answeredBy.sessionId || "the parent session" : undefined;
  return <>
    <div className="min-w-0"><h3 className="break-words text-sm font-semibold [overflow-wrap:anywhere]">{name}</h3><p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{entry.bridgeName} · <time dateTime={new Date(entry.notice.receivedAt).toISOString()}>{new Date(entry.notice.receivedAt).toLocaleString()}</time></p></div>
    <p className="break-words text-sm font-semibold [overflow-wrap:anywhere]">{entry.notice.title}</p>
    {!messageDuplicatesQuestion && <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{entry.notice.message}</p>}
    {withParent && <p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">With parent {entry.parentName ?? "the parent session"}</p>}
    {entry.notice.escalatedAt && <p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">Escalated by parent{entry.notice.escalationNote ? `: ${entry.notice.escalationNote}` : ""}</p>}
    {answeredByLabel && <p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">Answered by {answeredByLabel}</p>}
    {withParent && !expanded ? (
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-ghost min-h-11" onClick={() => setExpanded(true)}>{hasNoQuestion ? "Show details" : "Answer now"}</button>
      </div>
    ) : <>
    <div className="flex flex-wrap gap-2">{hideOpenSession ? null : <button type="button" className="btn-ghost min-h-11" onClick={() => onOpenSession(entry.session.id)}>Open session</button>}{!hookPrompt && <button type="button" className="btn-ghost min-h-11" disabled={dismissing} onClick={() => void dismiss()}>{dismissing ? "Dismissing…" : "Dismiss"}</button>}</div>
    {prompt ? <AttentionAnswerForm key={noticeKey(entry.session.id, entry.notice)} prompt={prompt} sessionName={name} disabledReason={entry.replyDisabledReason} onSubmit={answers => onAnswer(entry, answers)} onAnswerInTerminal={hookPrompt ? () => void answerInTerminal() : undefined} /> : trackedWithoutQuestion ? <>
    <p className="text-xs text-[var(--text-muted)]">This message has no question to answer. Open the session or dismiss it.</p>
    </> : <>
    <label className="flex min-w-0 flex-col gap-1 text-xs text-[var(--text-muted)]">Reply to {name}<textarea className="min-h-20 w-full min-w-0 rounded-md border border-[var(--border-muted)] bg-[var(--bg-surface)] p-2 text-sm text-[var(--text-primary)]" maxLength={65536} value={draft} onChange={event => { setDraft(event.target.value); setMessage(""); setError(""); }} disabled={sending || !!entry.replyDisabledReason} /></label>
    {entry.replyDisabledReason && <p className="text-xs text-[var(--text-muted)]">{entry.replyDisabledReason}</p>}
    <button type="button" className="btn-accent min-h-11" disabled={sending || !!entry.replyDisabledReason || !draft.trim()} onClick={() => void send()}>{sending ? "Sending…" : "Send reply"}</button>
    </>}
    </>}
    {message && <p role="status" className="text-xs text-[var(--text-muted)]">{message}</p>}{error && <p role="alert" className="text-xs text-[var(--status-error)]">{error}</p>}
  </>;
}

function InboxItem({ entry, onOpenSession, onDismiss, onReply, onAnswer }: { entry: InboxEntry; onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult> }) {
  const withParent = isWithParent(entry.notice);
  return <article data-inbox-entry={entry.session.id} className={`min-w-0 space-y-2 rounded-md border border-[var(--border-muted)] bg-[var(--bg-base)] p-3 ${withParent ? "opacity-60" : ""}`}>
    <InboxItemBody entry={entry} onOpenSession={onOpenSession} onDismiss={onDismiss} onReply={onReply} onAnswer={onAnswer} />
  </article>;
}
export function SessionInboxTrigger({ count, collapsed, open, onOpen, buttonRef }: { count: number; collapsed: boolean; open: boolean; onOpen: () => void; buttonRef?: RefObject<HTMLButtonElement | null> }) {
  const hasItems = count > 0;
  const prevCount = useRef(0);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    const prev = prevCount.current;
    prevCount.current = count;
    if (count > prev && count > 0) {
      setFlash(true);
      const timer = setTimeout(() => setFlash(false), 1200);
      return () => { clearTimeout(timer); setFlash(false); };
    }
  }, [count]);
  const label = hasItems ? `Inbox, ${count} waiting` : `Inbox, ${count} ${count === 1 ? "message" : "messages"}`;
  return <button ref={buttonRef} type="button" aria-label={label} aria-pressed={open} title="Inbox" className={`flex min-h-11 w-full items-center gap-2 border-b px-3 text-left text-xs hover:bg-[var(--bg-hover)] ${hasItems ? "session-inbox-trigger-active" : "border-[var(--border-muted)] text-[var(--text-secondary)]"} ${flash && hasItems ? "session-inbox-trigger-flash" : ""} ${collapsed ? "justify-center" : ""}`} onClick={onOpen}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 4h16v16H4zM4 14h5l2 3h2l2-3h5"/></svg>{!collapsed && <span className={hasItems ? "session-inbox-trigger-label" : ""}>Inbox</span>}{hasItems ? <span aria-hidden="true" className="session-inbox-trigger-pill">{count}</span> : <span aria-hidden="true" className="font-semibold tabular-nums" style={collapsed ? undefined : { marginLeft: "auto" }}>{count}</span>}
  </button>;
}

export function SessionInboxPage({ entries, open, onClose, onOpenSession, onDismiss, onReply, onAnswer }: { entries: readonly InboxEntry[]; open: boolean; onClose: () => void; onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult> }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [answerNotice, setAnswerNotice] = useState<{ message: string; warn: boolean } | null>(null);
  useEffect(() => { if (open) heading.current?.focus(); setAnswerNotice(null); }, [open]);
  useEffect(() => { if (!answerNotice) return; const timer = setTimeout(() => setAnswerNotice(null), 6000); return () => clearTimeout(timer); }, [answerNotice]);
  // The notice clears on success and unmounts the entry, so its own status line is never seen; keep the outcome here.
  const answer = async (entry: InboxEntry, answers: AttentionAnswerEntry[]) => {
    const result = await onAnswer(entry, answers);
    if (result.ok) setAnswerNotice({ message: result.message, warn: result.message.startsWith("Answer saved, but") });
    return result;
  };
  return <section aria-label="Inbox" hidden={!open} className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--bg-surface)] text-[var(--text-primary)]">
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2"><h1 ref={heading} tabIndex={-1} className="text-lg font-semibold">Inbox</h1><button type="button" aria-label="Back to workspace" title="Back to workspace" className="btn-ghost inline-flex h-11 w-11 items-center justify-center sm:h-8 sm:w-8 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11" style={{ padding: 0 }} onClick={onClose}><svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5m7-7-7 7 7 7" /></svg></button></div>
      {answerNotice && <p role="status" className={`mb-3 rounded-md border border-[var(--border-muted)] p-2 text-sm ${answerNotice.warn ? "text-[var(--status-pending)]" : "text-[var(--text-primary)]"}`}>{answerNotice.message}</p>}
      {entries.length ? <div className="space-y-3">{entries.map(entry => <InboxItem key={noticeKey(entry.session.id, entry.notice)} entry={entry} onOpenSession={onOpenSession} onDismiss={onDismiss} onReply={onReply} onAnswer={answer} />)}</div> : <p className="text-sm text-[var(--text-muted)]">No messages.</p>}
    </div>
  </section>;
}
