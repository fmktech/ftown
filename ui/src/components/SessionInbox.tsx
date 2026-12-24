"use client";

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ManualInputNotice } from "@/lib/hook-events";
import { isWithParentNotice } from "@/lib/hook-events";
import { relativeTime } from "@/lib/relative-time";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { BridgeInfo } from "@/hooks/useBridges";
import type { Session } from "@/types";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";
import type { AnswerSessionAttentionResult } from "@/hooks/useAllSessionEvents";
import { AttentionAnswerForm, type AttentionAnswerSubmitResult } from "./AttentionAnswerForm";

export interface InboxEntry { session: Session; notice: ManualInputNotice; bridgeName: string; replyDisabledReason?: string; /** Name of the parent session a parent-routed item is waiting with, resolved from the session list. */ parentName?: string }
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
export function inboxEntries(sessions: readonly Session[], activity: ReadonlyMap<string, SessionActivity>, bridges: readonly BridgeInfo[], hiddenSessions: ReadonlySet<string>, hiddenBridges: ReadonlySet<string>, ready: ReadonlySet<string>, canControl: (bridgeId: string) => boolean, peerRoutes?: ReadonlyMap<string, { label: string }>): InboxEntry[] {
  return sessions.flatMap(session => {
    const notice = activity.get(session.id)?.attention;
    if (!notice || hiddenSessions.has(session.id) || hiddenBridges.has(session.bridgeId)) return [];
    const bridgeName = bridges.find(bridge => bridge.bridgeId === session.bridgeId)?.hostname || peerRoutes?.get(session.bridgeId)?.label || session.bridgeId;
    const replyDisabledReason = session.status !== "running" ? "This session is not running." : !ready.has(session.bridgeId) ? `Reconnect ${bridgeName} before replying.` : !canControl(session.bridgeId) ? `This browser does not have control permission for ${bridgeName}.` : undefined;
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
const FINISHED_TITLE = /^(work|task)\s+(complete|completed|done|finished)[.!]?$/i;
/** Words that can carry a request or say that something is open, and every address to the reader. */
const ASKS_SOMETHING = new RegExp("[?\\uFF1F\\u061F]|\\b(" + [
  "you", "your", "yours", "please", "reply", "respond", "answer", "confirm", "tell me", "let me", "let us", "want me", "should (i|we)", "shall (i|we)", "can (i|we)", "may (i|we)",
  "need", "needs", "needed", "required", "requires", "wait", "waits", "waiting", "await", "awaits", "awaiting", "pending", "blocked", "missing", "cannot", "can't", "can\u2019t", "unable", "until", "unless", "once",
  "review", "approve", "approval", "permission", "sign[- ]?off", "go[- ]?ahead", "merge", "ready (to|for)", "choose", "choice", "pick", "decide", "decision", "which", "whether", "question", "questions",
  "check", "look", "try", "say", "next", "help me", "help us", "input from", "feedback", "wanted", "or", "either",
  "not", "\\w+n['\u2019]t", "expired", "fail", "fails", "failed", "failing", "failure", "broken", "red", "stopped", "stuck", "aborted", "incomplete", "unfinished", "remaining", "remains", "still", "except",
].join("|") + ")\\b", "i");
/** A sentence or a list item that starts with an order: "Deploy it with the script." */
const ORDER = new RegExp("(^|[.!:;]\\s+|\\n)[\\s*\\d.)-]*(" + [
  "add", "ask", "call", "change", "click", "close", "compare", "contact", "copy", "create", "delete", "deploy", "disable", "download", "enable", "fix", "give", "go", "grant", "install", "keep", "leave", "log in", "make", "move",
  "open", "pay", "provide", "publish", "push", "read", "release", "remove", "rename", "restart", "restore", "rotate", "run", "see", "send", "set", "sign in", "start", "stop", "switch", "take", "test", "turn", "update", "upload", "use", "verify", "visit", "write",
].join("|") + ")\\b", "i");
/** Common English words, and no letter outside A to Z: the words above say nothing about a text in another language. */
const ENGLISH = /\b(the|and|are|were|with|this|that|from|all|have)\b/i;
const FOREIGN_LETTER = /(?![A-Za-z])\p{L}/u;
/**
 * A note that only reports finished work. The bridge has no marker for it, so this needs the usual title, no question
 * attached and an English text that asks for nothing. Any doubt leaves it among the questions, and the row of a finished
 * note shows its text without a tap, because a list of words cannot recognise every request.
 */
export function isFinishedNotice(notice: ManualInputNotice): boolean {
  return notice.type === "agent_needs_input" && !notice.prompt && !notice.escalatedAt
    && FINISHED_TITLE.test(notice.title.trim())
    && !ASKS_SOMETHING.test(notice.message) && !ORDER.test(notice.message) && ENGLISH.test(notice.message) && !FOREIGN_LETTER.test(notice.message);
}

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

/** `layout`: the side pane shows everything at once; on the Inbox page the reply box opens on tap, and a finished item is one row that opens. */
export function InboxItemBody({ entry, onOpenSession, onDismiss, onReply, onAnswer, hideOpenSession, initiallyExpanded = false, layout = "pane" }: { layout?: "pane" | "card" | "row";  entry: InboxEntry; onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult>; hideOpenSession?: boolean; initiallyExpanded?: boolean }) {
  const [draft, setDraft] = useState(""); const [message, setMessage] = useState(""); const [error, setError] = useState("");
  const [sending, setSending] = useState(false); const [dismissing, setDismissing] = useState(false);
  const withParent = isWithParent(entry.notice);
  const [expanded, setExpanded] = useState(!withParent || initiallyExpanded);
  const [replying, setReplying] = useState(false); const [rowOpen, setRowOpen] = useState(false); const detailsId = useId();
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
  const answerForm = prompt && <AttentionAnswerForm key={JSON.stringify([inboxItemKey(entry), prompt])} compact={layout !== "pane"} prompt={prompt} sessionName={name} disabledReason={entry.replyDisabledReason} onSubmit={answers => onAnswer(entry, answers)} onAnswerInTerminal={hookPrompt ? () => void answerInTerminal() : undefined} />;
  // On a card the title is worth a line only when it says something the text below does not.
  const showTitle = layout === "pane" || !(GENERIC_TITLES.has(entry.notice.title) || [entry.notice.message, prompt?.questions[0]?.question].some(text => normalizeText(text) === normalizeText(entry.notice.title)));
  const row = layout === "row";
  const rowSaysAll = row && rowText(entry.notice.message) === entry.notice.message.trim() && !entry.notice.message.trim().includes("\n");
  const showReplyBox = layout === "pane" || replying;
  const canReply = !prompt && !trackedWithoutQuestion;
  const dismissButton = <button type="button" className="btn-ghost min-h-11 shrink-0" disabled={dismissing} onClick={() => void dismiss()}>{dismissing ? "Dismissing…" : "Dismiss"}</button>;
  const nameClass = "break-words text-sm font-semibold [overflow-wrap:anywhere]";
  return <>
    {row ? <div className="flex items-center gap-3">
      <h3 className="min-w-0 flex-1"><button type="button" aria-expanded={rowOpen} aria-controls={detailsId} className="block min-h-11 w-full min-w-0 text-left" onClick={() => setRowOpen(value => !value)}>
        <span className={`block ${nameClass}`}>{name}</span>
        <span className="block break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]"><ItemTime at={entry.notice.receivedAt} finished /> · {rowText(entry.notice.message)}</span>
      </button></h3>
      {dismissButton}
    </div> : <div className="min-w-0"><h3 className={nameClass}>{name}</h3><p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{entry.bridgeName} · <ItemTime at={entry.notice.receivedAt} /></p></div>}
    <div id={detailsId} hidden={row && !rowOpen} className={`space-y-2 ${row ? "pt-2" : ""}`}>
    {row ? <p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{entry.bridgeName}</p> : showTitle && <p className={`break-words font-semibold [overflow-wrap:anywhere] ${layout === "pane" ? "text-sm" : "text-xs text-[var(--text-secondary)]"}`}>{entry.notice.title}</p>}
    {!messageDuplicatesQuestion && !rowSaysAll && <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{entry.notice.message}</p>}
    {withParent && <p className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">With parent {entry.parentName ?? "the parent session"}</p>}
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
      {hideOpenSession ? null : <button type="button" className="btn-ghost min-h-11" onClick={() => onOpenSession(entry.session.id)}>Open session</button>}
      {!hookPrompt && !row && dismissButton}
    </div>
    {prompt ? layout === "pane" && answerForm : trackedWithoutQuestion ? <>
    <p className="text-xs text-[var(--text-muted)]">This message has no question to answer. Open the session or dismiss it.</p>
    </> : <>
    {showReplyBox && <label className="flex min-w-0 flex-col gap-1 text-xs text-[var(--text-muted)]">Reply to {name}<textarea autoFocus={replying} className="min-h-20 w-full min-w-0 rounded-md border border-[var(--border-muted)] bg-[var(--bg-surface)] p-2 text-sm text-[var(--text-primary)]" maxLength={65536} value={draft} onChange={event => { setDraft(event.target.value); setMessage(""); setError(""); }} disabled={sending || !!entry.replyDisabledReason} /></label>}
    {entry.replyDisabledReason && <p className="text-xs text-[var(--text-muted)]">{entry.replyDisabledReason}</p>}
    {showReplyBox && <button type="button" className="btn-accent min-h-11" disabled={sending || !!entry.replyDisabledReason || !draft.trim()} onClick={() => void send()}>{sending ? "Sending…" : "Send reply"}</button>}
    </>}
    </>}
    </div>
    {message && <p role="status" className="text-xs text-[var(--text-muted)]">{message}</p>}{error && <p role="alert" className="text-xs text-[var(--status-error)]">{error}</p>}
  </>;
}

function InboxItem({ entry, kind, hidden, onOpenSession, onDismiss, onReply, onAnswer }: { entry: InboxEntry; kind: "waiting" | "finished" | "withParent"; hidden?: boolean; onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult> }) {
  return <article data-inbox-entry={entry.session.id} hidden={hidden} className={`min-w-0 ${kind === "finished" ? "" : "space-y-2"} rounded-md border border-[var(--border-muted)] bg-[var(--bg-base)] p-3 ${kind === "withParent" ? "opacity-60" : ""}`} style={kind === "waiting" ? { borderLeft: "3px solid var(--status-pending)" } : undefined}>
    <InboxItemBody layout={kind === "finished" ? "row" : "card"} entry={entry} onOpenSession={onOpenSession} onDismiss={onDismiss} onReply={onReply} onAnswer={onAnswer} />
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

export function SessionInboxPage({ entries, open, onClose, onOpenSession, onDismiss, onReply, onAnswer, notificationSettings }: { entries: readonly InboxEntry[]; open: boolean; onClose: () => void; onOpenSession: (id: string) => void; onDismiss: (entry: InboxEntry) => Promise<void>; onReply: (entry: InboxEntry, message: string) => Promise<void>; onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult>; notificationSettings?: ReactNode }) {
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
  const { waiting, finished, withParent } = inboxSections(entries);
  const [parentOpen, setParentOpen] = useState(false);
  const groupClass = "pt-2 text-xs";
  const item = (entry: InboxEntry, kind: "waiting" | "finished" | "withParent") => <InboxItem key={inboxItemKey(entry)} kind={kind} hidden={kind === "withParent" && !parentOpen} entry={entry} onOpenSession={onOpenSession} onDismiss={onDismiss} onReply={onReply} onAnswer={answer} />;
  // An answered or dismissed item takes the focus with it; the heading gets it instead of the page.
  const focused = useRef<Element | null>(null);
  useEffect(() => {
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (open && document.activeElement === document.body) heading.current?.focus();
  }, [entries, open]);
  return <section aria-label="Inbox" hidden={!open} onFocus={event => { focused.current = event.target; }} className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--bg-surface)] text-[var(--text-primary)]">
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2"><h1 ref={heading} tabIndex={-1} className="text-lg font-semibold">Inbox</h1><button type="button" aria-label="Back to workspace" title="Back to workspace" className="btn-ghost inline-flex h-11 w-11 items-center justify-center sm:h-8 sm:w-8 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11" style={{ padding: 0 }} onClick={onClose}><svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5m7-7-7 7 7 7" /></svg></button></div>
      {notificationSettings}
      {answerNotice && <p role="status" className={`mb-3 rounded-md border border-[var(--border-muted)] p-2 text-sm ${answerNotice.warn ? "text-[var(--status-pending)]" : "text-[var(--text-primary)]"}`}>{answerNotice.message}</p>}
      {/* One flat list with stable keys: an item that moves to another group keeps its half-typed answer. */}
      {entries.length ? <div className="space-y-3">
        {[
          waiting.length > 0 && <h2 key="waiting" className={`${groupClass} text-[var(--status-pending)]`}>Waiting for your answer · {waiting.length}</h2>,
          ...waiting.map(entry => item(entry, "waiting")),
          finished.length > 0 && <h2 key="finished" className={`${groupClass} text-[var(--text-muted)]`}>Finished · {finished.length}</h2>,
          ...finished.map(entry => item(entry, "finished")),
          withParent.length > 0 && <h2 key="with-parent" className={`${groupClass} text-[var(--text-muted)]`}><button type="button" className="min-h-11 text-left" aria-expanded={parentOpen} onClick={() => setParentOpen(value => !value)}>With a parent session · {withParent.length} <span aria-hidden="true">{parentOpen ? "▾" : "▸"}</span></button></h2>,
          ...withParent.map(entry => item(entry, "withParent")),
        ]}
      </div> : <p className="text-sm text-[var(--text-muted)]">No messages.</p>}
    </div>
  </section>;
}
