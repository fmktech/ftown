"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ManualInputNotice } from "@/lib/hook-events";
import { isWithParentNotice } from "@/lib/hook-events";
import { relativeTime } from "@/lib/relative-time";
import { computerName } from "@/lib/computer-name";
import { copyText } from "@/lib/copy-text";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { BridgeInfo } from "@/hooks/useBridges";
import type { Session } from "@/types";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";
import { isFinishedNotice } from "../../../bridge/src/finished-notice";
import type { AnswerSessionAttentionResult } from "@/hooks/useAllSessionEvents";
import { AttentionAnswerForm, type AttentionAnswerSubmitResult } from "./AttentionAnswerForm";
import { useAttentionDraft, useTypedItems, type AnswerDraft } from "./AttentionDrafts";

export interface InboxEntry { session: Session; notice: ManualInputNotice; bridgeName: string; replyDisabledReason?: string; /** Name of the parent session a parent-routed item is waiting with, resolved from the session list. */ parentName?: string;
  /** Set on an item that is not open any more and only stays for the text typed into it: it was closed, or a newer item of its session came after it. */ closed?: "closed" | "replaced" }

/** A closed item as it is shown while text typed for it is left, with what is known of its session now. Null while the item is still open. */
export type DescribeClosed = (entry: InboxEntry) => InboxEntry | null;
const justClosed: DescribeClosed = entry => ({ ...entry, closed: "closed" });
/**
 * Keeps an item that closes while a person has typed text for it. The text itself is kept under the item's key, so it cannot
 * reach another item. `kept` are the closed ones: those of this view or, with `everywhere`, also those typed in another view
 * or before this one was opened.
 */
export function useKeptDrafts(live: readonly InboxEntry[], describe: DescribeClosed = justClosed, everywhere = false) {
  const typed = useTypedItems();
  const [drafts, setDrafts] = useState<ReadonlyMap<string, InboxEntry>>(new Map());
  const onDraft = useCallback((entry: InboxEntry, typed: boolean) => setDrafts(current => {
    const key = inboxItemKey(entry), known = current.get(key);
    if (typed ? known && noticeKey(known.session.id, known.notice) === noticeKey(entry.session.id, entry.notice) : !known) return current;
    const next = new Map(current);
    if (typed) next.set(key, entry); else next.delete(key);
    return next;
  }), []);
  const open = new Set(live.map(inboxItemKey));
  const kept = [...(everywhere && typed && new Map(typed.map(entry => [inboxItemKey(entry), entry]))) || drafts].flatMap(([key, entry]) => open.has(key) ? [] : describe(entry) ?? []);
  return { kept, onDraft };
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
    case "answer_waiter_gone": return { ok: false, message: "ftown on the computer that runs this session needs an update to queue your answer after the session stops waiting. You can still answer in the terminal." };
    case "invalid_answer": return { ok: false, message: `The answer was rejected: ${result.message}` };
    case "invalid_attention_request": return { ok: false, message: "The answer request was malformed. Try again." };
    case "permission_denied": case "approval_required": return { ok: false, message: "This browser does not have permission to answer this session." };
    case "session_unavailable": return { ok: false, message: "This session is no longer running. Open it to check." };
    case "wrong_bridge": return { ok: false, message: "This message belongs to another computer. Open it there." };
    case "attention_not_ready": return { ok: false, message: "The computer that runs this session is not ready to answer. Try again in a moment." };
    default: return { ok: false, message: result.message };
  }
}
export function noticeKey(sessionId: string, notice: ManualInputNotice): string {
  return JSON.stringify([sessionId, notice.type, notice.attentionId ?? null, notice.attentionSequence ?? null, notice.receivedAt, notice.title, notice.message]);
}
export function inboxItemKey(entry: InboxEntry): string {
  return entry.notice.attentionId ? `att:${entry.notice.attentionId}` : `sess:${entry.session.id}@${entry.notice.receivedAt}`;
}
export function replyBlockedReason(session: Session, computer: string, ready: ReadonlySet<string>, canControl: (bridgeId: string) => boolean): string | undefined {
  return session.status !== "running" ? "This session is not running." : !ready.has(session.bridgeId) ? `Reconnect ${computer} before replying.` : !canControl(session.bridgeId) ? `This browser does not have control permission for ${computer}.` : undefined;
}
export function inboxEntries(sessions: readonly Session[], activity: ReadonlyMap<string, SessionActivity>, bridges: readonly BridgeInfo[], hiddenSessions: ReadonlySet<string>, hiddenBridges: ReadonlySet<string>, ready: ReadonlySet<string>, canControl: (bridgeId: string) => boolean, peerRoutes?: ReadonlyMap<string, { label: string }>, known: ReadonlyMap<string, { name: string }> = new Map()): InboxEntry[] {
  return sessions.flatMap(session => {
    const notice = activity.get(session.id)?.attention;
    if (!notice || hiddenSessions.has(session.id) || hiddenBridges.has(session.bridgeId)) return [];
    const named = computerName(session.bridgeId, known, bridges);
    const bridgeName = named === session.bridgeId ? peerRoutes?.get(session.bridgeId)?.label || named : named;
    const replyDisabledReason = replyBlockedReason(session, bridgeName, ready, canControl);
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

/** Titles the hook parser and the bridge fill in themselves. */
const GENERIC_TITLES = new Set(["Session needs your input", "Session is asking a question"]);
const ROW_TEXT = 600;
/** The text on a finished row: all of it. A very long one loses its middle, never the end, where a request usually stands. */
function rowText(message: string): string {
  const text = message.trim();
  return text.length <= ROW_TEXT ? text : `${text.slice(0, 150).trimEnd()} … ${text.slice(150 - ROW_TEXT).trimStart()}`;
}

/** The Inbox page's groups: questions with the longest wait first, finished work with the newest first, and what a parent session still handles. */
export function inboxSections(entries: readonly InboxEntry[]): { waiting: InboxEntry[]; finished: InboxEntry[]; withParent: InboxEntry[] } {
  const oldestFirst = [...entries].sort((a, b) => a.notice.receivedAt - b.notice.receivedAt);
  const own = oldestFirst.filter(entry => !isWithParent(entry.notice));
  return {
    waiting: own.filter(entry => !isFinishedNotice(entry.notice)),
    finished: own.filter(entry => isFinishedNotice(entry.notice)).reverse(),
    withParent: oldestFirst.filter(entry => isWithParent(entry.notice)),
  };
}

/** "waiting 3h" for an open item, "8m ago" for finished work; the full date is in the title. */
function ItemTime({ at, finished }: { at: number; finished?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  // An item can arrive after the last tick, and another computer's clock can be ahead.
  const ago = Math.max(now, at) - at < 60_000 ? "just now" : relativeTime(at, now);
  const text = finished || ago === "just now" ? ago : ago.endsWith(" ago") ? `waiting ${ago.slice(0, -4)}` : `waiting since ${ago}`;
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={date.toLocaleString()}>{text}</time>;
}

/** `layout`: the side pane shows everything at once; on the Inbox page the reply box opens on tap, and a finished item is one row that opens; a note on the map is a card in the words of the map. */
export function InboxItemBody({ entry, onOpenSession, onDismiss, onReply, onAnswer, hideOpenSession, initiallyExpanded = false, layout = "pane", onDraft }: { /** Says whether the item holds typed text, for `useKeptDrafts`. */ onDraft?: (entry: InboxEntry, typed: boolean) => void; layout?: "pane" | "card" | "row" | "note";  entry: InboxEntry; onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult>; hideOpenSession?: boolean; initiallyExpanded?: boolean }) {
  const { draft: typedDraft, change: changeDraft, remember, maybeSent } = useAttentionDraft(entry); const draft = typedDraft.reply;
  const setDraft = (reply: string) => changeDraft(previous => ({ ...previous, reply }));
  const changeAnswer = useCallback((change: (answer: AnswerDraft | null) => AnswerDraft | null) => changeDraft(previous => ({ ...previous, answer: change(previous.answer) })), [changeDraft]);
  const forget = () => changeDraft(() => ({ reply: "", answer: null }));
  const [message, setMessage] = useState(""); const [error, setError] = useState("");
  const [sending, setSending] = useState(false); const [dismissing, setDismissing] = useState(false);
  const withParent = isWithParent(entry.notice);
  const [expanded, setExpanded] = useState(!withParent || initiallyExpanded);
  const [replying, setReplying] = useState(false); const [rowOpen, setRowOpen] = useState(false); const detailsId = useId();
  const sendingRef = useRef(false), dismissingRef = useRef(false);
  const [answerText, setAnswerText] = useState(""); const [answering, setAnswering] = useState(false);
  const typed = draft.trim() ? draft : answerText;
  const latest = useRef({ entry, onDraft }); latest.current = { entry, onDraft };
  const currentNotice = noticeKey(entry.session.id, entry.notice);
  useEffect(() => {
    const { entry, onDraft } = latest.current;
    onDraft?.(entry, !!typed);
    if (typed && !entry.closed) remember(entry);
  }, [!typed, currentNotice, remember]);
  useEffect(() => () => { latest.current.onDraft?.(latest.current.entry, false); }, []);
  const name = entry.session.name || entry.session.prompt?.slice(0, 36) || "Session";
  async function send() {
    if (sendingRef.current || entry.replyDisabledReason || !draft.trim() || draft.length > 65536) return;
    sendingRef.current = true; setSending(true); setError(""); setMessage("");
    try { await onReply(entry, draft); changeDraft(now => now.reply === draft ? { ...now, reply: "" } : now); setMessage("Reply queued."); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Could not send reply. It may have been queued; check before sending again."); }
    finally { sendingRef.current = false; setSending(false); }
  }
  async function dismiss(): Promise<boolean> {
    if (dismissingRef.current) return false;
    dismissingRef.current = true; setDismissing(true); setError("");
    try { await onDismiss(entry); forget(); onDraft?.(entry, false); return true; }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Could not dismiss this message. Try again."); return false; }
    finally { dismissingRef.current = false; setDismissing(false); }
  }
  async function copyTyped() { const copied = await copyText(typed); setMessage(copied ? "Text copied." : ""); setError(copied ? "" : "Could not copy the text."); }
  async function submitAnswer(answers: AttentionAnswerEntry[]) { setAnswering(true); try { return await onAnswer(entry, answers); } finally { setAnswering(false); } }
  async function answerInTerminal() { if (await dismiss()) onOpenSession(entry.session.id); }
  const prompt = entry.notice.attentionId ? entry.notice.prompt : undefined;
  const hookPrompt = prompt?.channel === "hook";
  // An item the bridge tracks durably but that carries no question cannot be
  // answered (the bridge answers "This attention request has no question to
  // answer"), so it never offers an answer form. When its session is gone there
  // is nobody left to receive a reply either: offer only Dismiss/Open.
  const sessionGone = entry.session.status !== "running";
  const hasNoQuestion = !!entry.notice.attentionId && !prompt;
  const trackedWithoutQuestion = hasNoQuestion && sessionGone && !typed;
  const normalizeText = (text?: string) => (text ?? "").trim().replace(/\s+/g, " ");
  const messageDuplicatesQuestion = !!prompt && prompt.questions.length === 1 && normalizeText(entry.notice.message) === normalizeText(prompt.questions[0].question);
  const answeredBy = entry.notice.answeredBy?.kind === "session" ? entry.notice.answeredBy : undefined;
  const answeredByLabel = answeredBy ? answeredBy.name || answeredBy.sessionId || "the parent session" : undefined;
  const answerForm = prompt && <AttentionAnswerForm key={JSON.stringify([inboxItemKey(entry), prompt])} compact={layout !== "pane"} prompt={prompt} sessionName={name} disabledReason={entry.replyDisabledReason} closed={!!entry.closed} onText={setAnswerText} draft={typedDraft.answer} onDraft={changeAnswer} onSubmit={submitAnswer} onAnswerInTerminal={hookPrompt ? () => void answerInTerminal() : undefined} />;
  // On a card the title is worth a line only when it says something the text below does not.
  const showTitle = layout === "pane" || !(GENERIC_TITLES.has(entry.notice.title) || [entry.notice.message, prompt?.questions[0]?.question].some(text => normalizeText(text) === normalizeText(entry.notice.title)));
  const row = layout === "row", onMap = layout === "note";
  const rowSaysAll = row && rowText(entry.notice.message) === entry.notice.message.trim() && !entry.notice.message.trim().includes("\n");
  const showReplyBox = layout === "pane" || replying || !!draft; // Text typed for it in another place is shown here too.
  const canReply = !prompt && !trackedWithoutQuestion;
  // Its own reply or dismissal also closes an item: that is no news while it is under way.
  const showClosed = !!entry.closed && !sending && !dismissing && !answering;
  const closedText = `${entry.closed === "replaced" ? `A newer message from this session came after this one.${hideOpenSession ? " It shows here once you send or close this one." : ""}` : "This item is closed."} ${
    prompt ? "Your answer can no longer be sent, but you can copy your text." : entry.replyDisabledReason ? `Your text cannot be sent: ${entry.replyDisabledReason} You can copy it.` : "You can still send your text: the session gets it as a message."}`;
  const draftNote = (showClosed || (!!typed && !!entry.replyDisabledReason && !entry.closed)) && <div className="space-y-2">
    {showClosed && <p role="status" className="break-words text-xs text-[var(--status-pending)] [overflow-wrap:anywhere]">{closedText}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className="btn-ghost min-h-11" onClick={() => void copyTyped()}>Copy text</button>
      {showClosed && <button type="button" className="btn-ghost min-h-11" onClick={() => { forget(); onDraft?.(entry, false); }}>Close</button>}
    </div>
  </div>;
  const dismissButton = entry.closed ? null : <button type="button" className="btn-ghost min-h-11 shrink-0 aria-disabled:opacity-50" aria-disabled={dismissing || undefined} onClick={() => void dismiss()}>{dismissing ? "Dismissing…" : "Dismiss"}</button>;
  const nameClass = "break-words text-sm font-semibold [overflow-wrap:anywhere]";
  return <>
    {row ? <div className="flex items-center gap-3">
      <h3 className="min-w-0 flex-1"><button type="button" aria-expanded={rowOpen} aria-controls={detailsId} className="block min-h-11 w-full min-w-0 text-left" onClick={() => setRowOpen(value => !value)}>
        <span className={`block ${nameClass}`}>{name}</span>
        <span className="block break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]"><ItemTime at={entry.notice.receivedAt} finished /> · {rowText(entry.notice.message)}</span>
      </button></h3>
      {dismissButton}
    </div> : <div className="min-w-0"><h3 className={nameClass}>{name}</h3><p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{entry.bridgeName} · <ItemTime at={entry.notice.receivedAt} finished={!!entry.closed || (onMap && isFinishedNotice(entry.notice))} /></p></div>}
    {draftNote}
    <div id={detailsId} hidden={row && !rowOpen} className={`space-y-2 ${row ? "pt-2" : ""}`}>
    {row ? <p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{entry.bridgeName}</p> : showTitle && <p className={`break-words font-semibold [overflow-wrap:anywhere] ${layout === "pane" ? "text-sm" : "text-xs text-[var(--text-secondary)]"}`}>{entry.notice.title}</p>}
    {!messageDuplicatesQuestion && !rowSaysAll && <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{entry.notice.message}</p>}
    {withParent && <p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{onMap ? `${entry.parentName ?? "Its manager"} answers first. You can answer too.` : `With parent ${entry.parentName ?? "the parent session"}`}</p>}
    {entry.notice.escalatedAt && <p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">Escalated by parent{entry.notice.escalationNote ? `: ${entry.notice.escalationNote}` : ""}</p>}
    {answeredByLabel && <p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">Answered by {answeredByLabel}</p>}
    {withParent && !expanded ? (
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-ghost min-h-11" onClick={() => setExpanded(true)}>{hasNoQuestion ? "Show details" : "Answer now"}</button>
      </div>
    ) : <>
    {prompt && layout !== "pane" && answerForm}
    <div className="flex flex-wrap gap-2">
      {canReply && !showReplyBox && <button type="button" className={`${row ? "btn-ghost" : "btn-accent"} min-h-11`} disabled={!!entry.replyDisabledReason} onClick={() => setReplying(true)}>Reply</button>}
      {hideOpenSession ? null : <button type="button" className="btn-ghost min-h-11" onClick={() => onOpenSession(entry.session.id)}>{onMap ? "Open the terminal" : "Open session"}</button>}
      {!hookPrompt && !row && dismissButton}
    </div>
    {prompt ? layout === "pane" && answerForm : trackedWithoutQuestion ? !onMap && <>
    <p className="text-xs text-[var(--text-muted)]">This message has no question to answer. Open the session or dismiss it.</p>
    </> : <>
    {showReplyBox && <label className="flex min-w-0 flex-col gap-1 text-xs text-[var(--text-muted)]">Reply to {name}<textarea autoFocus={replying} onFocus={() => setReplying(true)} className="min-h-20 w-full min-w-0 rounded-md border border-[var(--border-muted)] bg-[var(--bg-surface)] p-2 text-sm text-[var(--text-primary)]" maxLength={65536} value={draft} onChange={event => { setDraft(event.target.value); setMessage(""); setError(""); }} disabled={sending || (!!entry.replyDisabledReason && !entry.closed)} readOnly={!!entry.closed && !!entry.replyDisabledReason} /></label>}
    {showReplyBox && maybeSent && !sending && <p className="text-xs text-[var(--status-pending)]">{maybeSent === "legacy" ? "This was sent, and may have arrived. Open the session to check before you send it again." : "This was sent, and may have arrived. Sent again unchanged, it arrives only once."}</p>}
    {entry.replyDisabledReason && !entry.closed && <p className="text-xs text-[var(--text-muted)]">{entry.replyDisabledReason}</p>}
    {showReplyBox && <button type="button" className="btn-accent min-h-11 aria-disabled:opacity-50" disabled={!!entry.replyDisabledReason || !draft.trim()} aria-disabled={sending || undefined} onClick={() => void send()}>{sending ? "Sending…" : "Send reply"}</button>}
    </>}
    </>}
    </div>
    {message && <p role="status" className="text-xs text-[var(--text-muted)]">{message}</p>}{error && <p role="alert" className="text-xs text-[var(--status-error)]">{error}</p>}
  </>;
}

function InboxItem({ entry, kind, hidden, onOpenSession, onDismiss, onReply, onAnswer, onDraft }: { onDraft: (entry: InboxEntry, typed: boolean) => void; entry: InboxEntry; kind: "waiting" | "finished" | "withParent"; hidden?: boolean; onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult> }) {
  return <article data-inbox-entry={entry.session.id} hidden={hidden} className={`min-w-0 ${kind === "finished" ? "" : "space-y-2"} rounded-md border border-[var(--border-muted)] bg-[var(--bg-base)] p-3 ${kind === "withParent" ? "opacity-60" : ""}`} style={kind === "waiting" && !entry.closed ? { borderLeft: "3px solid var(--status-pending)" } : undefined}>
    <InboxItemBody layout={kind === "finished" ? "row" : "card"} entry={entry} onOpenSession={onOpenSession} onDismiss={onDismiss} onReply={onReply} onAnswer={onAnswer} onDraft={onDraft} />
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

export function SessionInboxPage({ entries: live, describeClosed, open, onClose, onOpenSession, onDismiss, onReply, onAnswer, notificationSettings }: { describeClosed?: DescribeClosed; entries: readonly InboxEntry[]; open: boolean; onClose: () => void; onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult>; notificationSettings?: ReactNode }) {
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
  const { kept, onDraft } = useKeptDrafts(live, describeClosed, true);
  // A closed item stays in its place in the list, so the text field keeps the focus.
  const entries = [...live, ...kept];
  const { waiting, finished, withParent } = inboxSections(entries);
  const groupTitle = (name: string, group: InboxEntry[]) => { const count = group.filter(entry => !entry.closed).length; return count ? `${name} · ${count}` : "Closed, with your text"; };
  const [parentOpen, setParentOpen] = useState(false);
  const groupClass = "pt-2 text-xs";
  const item = (entry: InboxEntry, kind: "waiting" | "finished" | "withParent") => <InboxItem key={inboxItemKey(entry)} kind={kind} hidden={kind === "withParent" && !parentOpen} entry={entry} onOpenSession={onOpenSession} onDismiss={onDismiss} onReply={onReply} onAnswer={answer} onDraft={onDraft} />;
  // An answered or dismissed item takes the focus with it; the heading gets it instead of the page.
  const focused = useRef<Element | null>(null);
  useEffect(() => {
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (open && document.activeElement === document.body) heading.current?.focus();
  }, [live, kept.length, open]);
  return <section aria-label="Inbox" hidden={!open} onFocus={event => { focused.current = event.target; }} className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--bg-surface)] text-[var(--text-primary)]">
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2"><h1 ref={heading} tabIndex={-1} className="text-lg font-semibold">Inbox</h1><button type="button" aria-label="Back to workspace" title="Back to workspace" className="btn-ghost inline-flex h-11 w-11 items-center justify-center sm:h-8 sm:w-8 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11" style={{ padding: 0 }} onClick={onClose}><svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5m7-7-7 7 7 7" /></svg></button></div>
      {notificationSettings}
      {answerNotice && <p role="status" className={`mb-3 rounded-md border border-[var(--border-muted)] p-2 text-sm ${answerNotice.warn ? "text-[var(--status-pending)]" : "text-[var(--text-primary)]"}`}>{answerNotice.message}</p>}
      {/* One flat list with stable keys: an item that moves to another group keeps its half-typed answer. */}
      {entries.length ? <div className="space-y-3">
        {[
          waiting.length > 0 && <h2 key="waiting" className={`${groupClass} text-[var(--status-pending)]`}>{groupTitle("Waiting for your answer", waiting)}</h2>,
          ...waiting.map(entry => item(entry, "waiting")),
          finished.length > 0 && <h2 key="finished" className={`${groupClass} text-[var(--text-muted)]`}>{groupTitle("Finished", finished)}</h2>,
          ...finished.map(entry => item(entry, "finished")),
          withParent.length > 0 && <h2 key="with-parent" className={`${groupClass} text-[var(--text-muted)]`}><button type="button" className="min-h-11 text-left" aria-expanded={parentOpen} onClick={() => setParentOpen(value => !value)}>{groupTitle("With a parent session", withParent)} <span aria-hidden="true">{parentOpen ? "▾" : "▸"}</span></button></h2>,
          ...withParent.map(entry => item(entry, "withParent")),
        ]}
      </div> : <p className="text-sm text-[var(--text-muted)]">No messages.</p>}
    </div>
  </section>;
}
