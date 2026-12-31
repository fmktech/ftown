"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Session, SessionBlock, SessionCard, SessionStatus } from "@/types";
import { HandoffDialog, SessionBlockBadge, type HandoffInput } from "./SessionBlockBadge";
import { useManagement } from "@/hooks/useManagement";
import { StillLoading } from "./Later";
import { isWithParentNotice } from "@/lib/hook-events";
import { relativeTime } from "@/lib/relative-time";
import type { TerminalFrame } from "@/hooks/dashboard/useMapView";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { AttentionPrompt } from "../../../bridge/src/attention-prompt-protocol";
import type { ChildAttentionItem, ChildSessionPrompt } from "./child-attention";
import { SessionCardChip, cardStateLabel, cardStateStyle } from "./SessionCardChip";
import { PullRequestLink } from "./PullRequestLink";

export interface OpenAttentionCount { open: number; withParent: number }

// ───────────────── Snapshot shapes (mirror bridge/src/coordination/contract-c.ts) ─────────────────

export type PlanItem = NonNullable<Session["plan"]>["items"][number];
export interface PlanView { items: PlanItem[]; ready: string[] }

export interface SnapshotCard {
  archived?: boolean;
  sessionId: string;
  name: string;
  parentSessionId?: string;
  declared: SessionCard | null;
  derived: {
    status: SessionStatus;
    activity: "thinking" | "tool_use" | "idle" | "unknown";
    idleSince?: string;
    openAttention: number;
    unreadMail: number;
    pr?: { url: string; state: string; stale: boolean; checkedAt: string | null };
    previews: string[];
    shellType?: string;
    model?: string;
    block?: SessionBlock;
  };
  stale: boolean;
}

export interface SnapshotEvent {
  seq: number;
  ts: string;
  sessionId: string;
  sessionName: string;
  kind: string;
  summary: string;
  ref?: string;
}

export interface SnapshotAttentionEvent {
  id: string;
  type?: string;
  title: string;
  message?: string;
  createdAt?: string;
  sequence?: number;
  resolvedAt?: string;
  route?: string;
  routedTo?: string;
  escalatedAt?: string;
  escalationNote?: string;
  answeredBy?: { kind: "human" | "session"; sessionId?: string; name?: string };
  prompt?: AttentionPrompt;
}

export interface OverviewSnapshot {
  board: { rootId: string; cards: ReadonlyArray<SnapshotCard>; plan?: PlanView };
  events: ReadonlyArray<SnapshotEvent>;
  attention: ReadonlyArray<{ sessionId: string; event: SnapshotAttentionEvent }>;
}

export interface SessionOverviewProps {
  /** With the map: the lines have its marks, words and signs in place of today's. */
  agentPart?: TerminalFrame["agent"];
  /** The selected manager session whose children are summarised. */
  session: Session;
  /** All known sessions; children are derived (parentSessionId === session.id). */
  sessions: ReadonlyArray<Session>;
  /** Live activity per session id, when the caller has the dashboard map. */
  activityBySession?: ReadonlyMap<string, Pick<SessionActivity, "activity" | "attention" | "toolName" | "statusText">>;
  /** Open attention items per session id; withParent counts items still waiting with the parent. */
  openAttentionBySession?: ReadonlyMap<string, OpenAttentionCount>;
  /** Board snapshot (get_session_board). Without it the Overview falls back to the session list. */
  snapshot?: OverviewSnapshot;
  /** ISO timestamp at which each session's activity became idle (recorded from hook events). */
  idleSince?: Readonly<Record<string, string>>;
  /** Plan in precedence order; defaults to the snapshot's plan, then the manager session's own plan. */
  plan?: PlanView;
  /** Clock for deterministic card-age rendering in tests. */
  now?: number;
  /** Continue a blocked child in a new session. Blank fields let the bridge pick. */
  onHandoff?: (sessionId: string, input: HandoffInput) => Promise<void>;
  /**
   * Children's open attention items. `onOpen` shows one of `items` in the side pane and gets the element that asked for it;
   * `sessionPrompts` can only be answered in the child's own session, which `onOpenSession` selects.
   */
  childAttention?: {
    items: ReadonlyArray<ChildAttentionItem>;
    sessionPrompts: ReadonlyArray<ChildSessionPrompt>;
    onOpen: (eventId: string, opener: HTMLElement) => void;
    onOpenSession: (sessionId: string) => void;
  };
  /** Outcome of the item answered last, shown here because its pane has closed. */
  notice?: { message: string; warn: boolean } | null;
}

/** Children of `session`, oldest first (the order the tree was built in). */
export function childSessionsOf(session: Session, sessions: ReadonlyArray<Session>): Session[] {
  return sessions
    .filter(candidate => candidate.id !== session.id && candidate.parentSessionId === session.id
      && (!candidate.parentBridgeId || candidate.parentBridgeId === session.bridgeId))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

// ───────────────── Plan ordering (identical to bridge/src/coordination/plan.ts orderPlan) ─────────────────

const byTime = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** ready>waiting>started>done>dropped; within ready/waiting: priority asc, createdAt asc. */
export function orderPlan(items: ReadonlyArray<PlanItem>): PlanView {
  const settled = new Set(items.filter(item => item.state === "done" || item.state === "dropped").map(item => item.id));
  const isReady = (item: PlanItem) => item.state === "todo" && item.after.every(id => settled.has(id));
  const queue = (a: PlanItem, b: PlanItem) => a.priority - b.priority || byTime(a.createdAt, b.createdAt);
  const ready = items.filter(isReady).sort(queue);
  const waiting = items.filter(item => item.state === "todo" && !isReady(item)).sort(queue);
  const started = items.filter(item => item.state === "started").sort((a, b) => byTime(a.updatedAt, b.updatedAt));
  const done = items.filter(item => item.state === "done").sort((a, b) => byTime(b.updatedAt, a.updatedAt));
  const dropped = items.filter(item => item.state === "dropped").sort((a, b) => byTime(b.updatedAt, a.updatedAt));
  return { items: [...ready, ...waiting, ...started, ...done, ...dropped], ready: ready.map(item => item.id) };
}

// ───────────────── Rows model ─────────────────

export type AttentionOwner = "you" | "manager";

export interface OverviewEntry {
  id: string;
  name: string;
  archived: boolean;
  status?: SessionStatus;
  createdAt: string;
  card?: SessionCard;
  stale: boolean;
  activity?: "thinking" | "tool_use" | "idle" | "unknown";
  toolName?: string;
  statusText?: string;
  idleSince?: string;
  /** open attention items waiting on the human (not parent-routed). */
  humanQuestions: number;
  openAttention: number;
  unreadMail: number;
  prUrl?: string;
  prState?: string;
  requireGreenPr?: boolean;
  worktree?: Session["worktree"];
  previews: string[];
  agent: string;
  block?: SessionBlock;
}

export interface PartitionedChildren<T> { attention: T[]; active: T[] }

const CARD_STALE_MS = 10 * 60_000;

function isDone(entry: OverviewEntry): boolean {
  return entry.archived || entry.card?.state === "done" || (!entry.card && entry.status === "completed");
}

/**
 * Splits children into needs-attention (only what the user must act on; `attention` maps id → owner) and
 * active: waiting review → card (newest first) → no card. Children that are done or retired are left out,
 * except a done child the user still has to answer, or one the bridge reports as blocked.
 */
export function partitionChildren<T extends OverviewEntry>(children: ReadonlyArray<T>, attention: ReadonlyMap<string, AttentionOwner>): PartitionedChildren<T> {
  const needs: T[] = [];
  const active: T[] = [];
  for (const child of children) {
    if (attention.get(child.id) === "you" && !child.archived) needs.push(child);
    else if (!isDone(child) || (child.block && !child.archived)) active.push(child);
  }
  const rank = (child: T) => (child.card?.state === "waiting_review" ? 0 : child.card ? 1 : 2);
  const updated = (child: T) => child.card?.updatedAt ?? "";
  active.sort((a, b) => rank(a) - rank(b) || (rank(a) === 1 ? byTime(updated(b), updated(a)) : 0));
  return { attention: needs, active };
}

/** Waiting with the manager: routed to it and not passed on to the user. */
function withManager(event: Pick<SnapshotAttentionEvent, "route" | "escalatedAt">): boolean {
  return event.route === "parent" && !event.escalatedAt;
}

function agentLabel(shellType?: string, model?: string): string {
  return [shellType, model].filter(Boolean).join(" · ");
}

function buildEntries(children: ReadonlyArray<Session>, props: SessionOverviewProps): OverviewEntry[] {
  const { snapshot, activityBySession, openAttentionBySession, idleSince, childAttention, now = Date.now() } = props;
  const byId = new Map(children.map(child => [child.id, child]));
  const questions = questionsByChild(props);
  const humanQuestions = (id: string): number | undefined => childAttention || snapshot
    ? questions.get(id)?.filter(question => !question.withManager).length ?? 0
    : undefined;
  const shared = (id: string, card: SessionCard | undefined, derivedActivity: OverviewEntry["activity"], derivedIdle: string | undefined, openFallback: number) => {
    const live = activityBySession?.get(id);
    const counts = openAttentionBySession?.get(id);
    const open = counts?.open ?? openFallback;
    return {
      activity: live?.activity ?? derivedActivity,
      toolName: live?.toolName,
      statusText: live?.statusText,
      idleSince: idleSince?.[id] ?? derivedIdle,
      openAttention: open,
      humanQuestions: humanQuestions(id) ?? Math.max(0, open - (counts?.withParent ?? 0)),
      stale: card?.state === "working" && now - Date.parse(card.updatedAt) > CARD_STALE_MS,
    };
  };

  const entries: OverviewEntry[] = [];
  const seen = new Set<string>();
  for (const card of snapshot?.board.cards ?? []) {
    seen.add(card.sessionId);
    const session = byId.get(card.sessionId);
    const base = shared(card.sessionId, card.declared ?? undefined, card.derived.activity, card.derived.idleSince, card.derived.openAttention);
    entries.push({
      id: card.sessionId,
      name: card.name || session?.name || card.sessionId,
      archived: !!card.archived,
      status: card.derived.status,
      createdAt: session?.createdAt ?? "",
      card: card.declared ?? undefined,
      ...base,
      stale: card.declared ? card.stale : false,
      unreadMail: card.derived.unreadMail,
      prUrl: card.derived.pr?.url ?? session?.pullRequestUrl,
      prState: card.derived.pr?.state,
      requireGreenPr: session?.requireGreenPr,
      worktree: session?.worktree,
      previews: card.derived.previews,
      agent: agentLabel(card.derived.shellType ?? session?.shellType, card.derived.model ?? session?.model),
      block: session?.block ?? card.derived.block,
    });
  }
  for (const child of children) {
    if (seen.has(child.id)) continue;
    entries.push({
      id: child.id,
      name: child.name || child.prompt?.slice(0, 48) || child.id,
      archived: false,
      status: child.status,
      createdAt: child.createdAt,
      card: child.card,
      ...shared(child.id, child.card, undefined, undefined, 0),
      unreadMail: 0,
      prUrl: child.pullRequestUrl,
      requireGreenPr: child.requireGreenPr,
      worktree: child.worktree,
      previews: child.preview?.files.map(file => file.fileName) ?? [],
      agent: agentLabel(child.shellType, child.model),
      block: child.block,
    });
  }
  return entries;
}

function attentionOwners(entries: ReadonlyArray<OverviewEntry>): Map<string, AttentionOwner> {
  const owners = new Map<string, AttentionOwner>();
  for (const entry of entries) {
    const state = entry.card?.state;
    if (entry.humanQuestions > 0 || (state === "blocked" && entry.card?.blockedOn?.kind === "human")) owners.set(entry.id, "you");
    else if (entry.block) owners.set(entry.id, "manager");
    else if (state === "failed" || state === "blocked") owners.set(entry.id, "manager");
  }
  return owners;
}

// ───────────────── Formatting ─────────────────

/** `10:05` in the viewer's local time; "" when the timestamp is unparseable. */
function clock(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function idleLabel(idleSince: string | undefined, now: number): string {
  const minutes = idleSince ? Math.max(0, Math.floor((now - Date.parse(idleSince)) / 60_000)) : null;
  return minutes === null || Number.isNaN(minutes) ? "idle" : `idle ${minutes}m`;
}

function activityText(entry: OverviewEntry, now: number): string | null {
  if (entry.status === "completed" || entry.status === "error") return "■ session exited";
  if (entry.activity === "tool_use" && entry.statusText) return `⚙ ${entry.statusText}`;
  if (entry.activity === "tool_use") return `⚙ using ${entry.toolName ?? "a tool"}`;
  if (entry.activity === "thinking") return "◌ thinking…";
  if (entry.activity === "idle") return `◦ ${idleLabel(entry.idleSince, now)}`;
  return null;
}

function firstSegment(summary: string): string {
  return summary.includes(" | ") ? summary.split(" | ")[0]! : summary;
}

// ───────────────── Styles ─────────────────

/** As classes, not at the elements: with the map, app/overview.css says some of it anew. */
const STYLE_SHEET = `
.ov-reset{background:none;border:none;padding:0;margin:0;font:inherit;color:inherit;text-align:left;cursor:pointer}
.ov-mono{font-family:var(--font-mono);font-size:12px}
.ov-page{padding:16px 16px 32px;max-width:760px;margin:0 auto;display:flex;flex-direction:column;gap:28px}
.ov-manager{display:flex;align-items:baseline;gap:10px;min-width:0;margin-bottom:8px}
.ov-manager-name{font-size:13px;font-weight:500;flex-shrink:0}
.ov-group{margin:0;font-weight:500;color:var(--text-faint)}
.ov-group[data-accent="true"]{color:var(--status-pending)}
.ov-glyph{width:12px;flex-shrink:0}
.ov-name{color:var(--text-primary);font-weight:500;min-width:0;max-width:100%}
.ov-headline{color:var(--text-muted);flex:1;min-width:0}
.ov-row[data-loud="true"] .ov-name{font-weight:600}
.ov-row[data-loud="true"] .ov-headline{color:var(--text-primary)}
.ov-row[data-open="true"] .ov-cut{overflow-wrap:anywhere}
.ov-row[data-open="false"] .ov-cut{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ov-tag[data-owner]{color:var(--text-faint)}
.ov-tag[data-owner="you"]{color:var(--status-pending)}
.ov-details{margin:2px 0 8px 24px;display:flex;flex-direction:column;gap:2px}
.ov-details dt{color:var(--text-faint);width:64px;flex-shrink:0}
.ov-fold{color:var(--text-faint);display:flex;gap:8px;width:100%;padding:3px 4px}
.ov-plan{display:flex;align-items:baseline;gap:8px;width:100%;padding:5px 4px;font-size:13px}
.ov-row{border-radius:4px}
.ov-row:hover,.ov-row:focus-within{background:var(--bg-hover)}
.ov-age{opacity:0}
.ov-row:hover .ov-age,.ov-row:focus-within .ov-age,.ov-row[data-open="true"] .ov-age{opacity:1}
.ov-toggle{display:flex;align-items:baseline;gap:8px;width:100%;min-width:0;padding:5px 4px;font-size:13px;line-height:1.4}
.ov-action[data-warn]{color:var(--status-pending)}
.ov-action{flex-shrink:0;min-height:36px;padding:4px 8px;font-size:12px;color:var(--accent)}
@media (max-width:767px),(pointer:coarse){.ov-line{flex-wrap:wrap}.ov-action{min-height:44px;min-width:44px}.ov-toggle{flex-wrap:wrap;padding-block:13px;padding-inline-start:24px}.ov-glyph{margin-inline-start:-20px}.ov-headline{flex-basis:7em}.ov-toggle + .ov-action{margin-inline-start:16px}.ov-row:not([data-open="true"]) .ov-age{display:none}}
`;

function GroupLabel({ children, accent = false }: { children: ReactNode; accent?: boolean }) {
  return <h3 className="ov-mono ov-group" data-accent={accent}>{children}</h3>;
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: "flex", gap: 8, minWidth: 0 }}>
      <dt>{label}</dt>
      <dd style={{ margin: 0, color: "var(--text-secondary)", minWidth: 0, overflowWrap: "anywhere" }}>{children}</dd>
    </div>
  );
}

/** One open question of a child as its row shows it. */
interface RowQuestion { id: string; title: string; withManager: boolean; escalationNote?: string; prompt?: AttentionPrompt; /** Answered in the child's session, not in the side pane. */ inSession?: boolean }

interface RowContext {
  now: number;
  managerName: string;
  events: ReadonlyArray<SnapshotEvent>;
  questions: ReadonlyMap<string, RowQuestion[]>;
  onOpenAttention?: (eventId: string, opener: HTMLElement) => void;
  onOpenSession?: (sessionId: string) => void;
}

/** Open questions per child: the merged items the side pane can open and the prompts of the child's session, else the snapshot's. */
function questionsByChild(props: SessionOverviewProps): Map<string, RowQuestion[]> {
  const all: Array<[string, RowQuestion]> = props.childAttention
    ? [
        ...props.childAttention.items.map(({ eventId, entry: { session, notice } }): [string, RowQuestion] => [session.id, { id: eventId, title: notice.title, withManager: isWithParentNotice(notice), escalationNote: notice.escalationNote, prompt: notice.prompt }]),
        ...props.childAttention.sessionPrompts.map(({ sessionId, id, title, withManager }): [string, RowQuestion] => [sessionId, { id, title, withManager, inSession: true }]),
      ]
    : (props.snapshot?.attention ?? []).filter(item => !item.event.resolvedAt)
      .map(({ sessionId, event }) => [sessionId, { id: event.id, title: event.title, withManager: withManager(event), escalationNote: event.escalationNote, prompt: event.prompt }]);
  const questions = new Map<string, RowQuestion[]>();
  for (const [id, question] of all) questions.set(id, [...(questions.get(id) ?? []), question]);
  return questions;
}

function prRequirementBadge(entry: OverviewEntry): { label: string; color: string } | null {
  if (!entry.requireGreenPr) return null;
  if (entry.prState === "passed" || entry.prState === "merged") {
    return { label: "PR ✓", color: "var(--status-running)" };
  }
  if (entry.prState === "failed" || entry.prState === "closed") {
    return { label: "PR ✗", color: "var(--status-error)" };
  }
  return { label: "PR ◷", color: entry.prState === "in_progress" || entry.prUrl ? "var(--status-pending)" : "var(--text-faint)" };
}

function OverviewRow({ entry, owner, open, onToggle, context, onHandoff, agentPart }: {
  agentPart?: SessionOverviewProps["agentPart"];
  entry: OverviewEntry;
  owner?: AttentionOwner;
  open: boolean;
  onToggle: () => void;
  context: RowContext;
  onHandoff?: () => void;
}) {
  const { now, managerName } = context;
  const card = entry.card;
  const glyph = card ? cardStateStyle(card.state) : { icon: "○", color: "var(--text-faint)" };
  const glyphColor = entry.stale ? "var(--text-faint)" : glyph.color;
  const headline = card?.headline || card?.blockedOn?.text || "";
  const loud = owner !== undefined;
  const activity = activityText(entry, now);
  const questions = context.questions.get(entry.id) ?? [];
  const { onOpenAttention, onOpenSession } = context;
  const forUser = onOpenAttention && questions.find(question => !question.withManager && !question.inSession);
  // Its card can say that it waits for the person without a question that could be answered here. The map says "asks you" then too, so there is a way.
  const inSession = onOpenSession && (questions.some(question => !question.withManager && question.inSession) || (!!agentPart && owner === "you" && !forUser));
  const recent = context.events.filter(event => event.sessionId === entry.id).slice(-3).reverse();
  const prBadge = prRequirementBadge(entry);
  const stateLabel = card
    ? `${card.state === "blocked" && card.blockedOn ? `blocked on ${card.blockedOn.kind}` : cardStateLabel(card.state)}${card.progress && card.progress.total > 0 && card.state !== "done" ? ` ${card.progress.done}/${card.progress.total}` : ""} · updated ${relativeTime(card.updatedAt, now)}${entry.stale ? " · stale" : ""}`
    : null;

  return (
    <li className="ov-row" data-open={open} data-loud={loud} style={{ listStyle: "none" }}>
      <div className="ov-line" style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
      <button
        type="button"
        className="ov-reset ov-toggle"
        data-overview-row={entry.id}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); onToggle(); } }}
      >
        {agentPart ? <>
          <span className="ov-first">{agentPart(entry.id, "mark")}<span className="ov-name ov-cut">{entry.name}</span>{card && <span className="ov-age"><span>{relativeTime(card.updatedAt, now)}</span></span>}{agentPart(entry.id, "pr")}{agentPart(entry.id, "sign")}</span>
          <span className="ov-second" title={headline}>{agentPart(entry.id, "words")}{entry.block && <> <SessionBlockBadge block={entry.block} /></>}{headline && <span> {headline}</span>}</span>
        </> : <>
        <span aria-hidden className="ov-glyph" style={{ color: glyphColor }}>{glyph.icon}</span>
        <span className="ov-name ov-cut">{entry.name}</span>
        <span title={headline} className="ov-headline ov-cut">{headline}</span>
        {entry.block && <SessionBlockBadge block={entry.block} />}
        {prBadge && <span className="ov-mono ov-tag" style={{ color: prBadge.color, flexShrink: 0 }}>{prBadge.label}</span>}
        {card && <span className="ov-mono ov-age" style={{ color: "var(--text-faint)", flexShrink: 0 }}>{relativeTime(card.updatedAt, now)}</span>}
        {owner && <span className="ov-mono ov-tag" data-owner={owner} style={{ flexShrink: 0 }}>{owner === "you" ? "you" : managerName}</span>}
        </>}
      </button>
      {forUser && (
        <button type="button" data-first className="ov-reset ov-action" aria-label={`${forUser.prompt ? "Answer" : "View"} ${entry.name}`} onClick={event => onOpenAttention(forUser.id, event.currentTarget)}>
          {forUser.prompt ? "Answer" : "View"}
        </button>
      )}
      {inSession && (
        <button type="button" data-first className="ov-reset ov-action" aria-label={`Open session ${entry.name}`} onClick={() => onOpenSession(entry.id)}>
          Open session
        </button>
      )}
      {entry.block && onHandoff && (
        <button type="button" className="ov-reset ov-action" aria-label={`Hand off ${entry.name}`} onClick={onHandoff} data-warn>
          Hand off
        </button>
      )}
      </div>
      {open && (
        <dl className="ov-mono ov-details">
          {entry.block && <Detail label="blocked"><SessionBlockBadge block={entry.block} /></Detail>}
          {stateLabel && <Detail label="state">{stateLabel}</Detail>}
          {card?.state === "blocked" && card.blockedOn && <Detail label="blocked">{card.blockedOn.text}</Detail>}
          {questions.length > 0
            ? questions.map(question => {
                const label = `${question.title} · ${question.withManager ? `with ${managerName}` : "you"}${question.escalationNote ? ` · ${question.escalationNote}` : ""}${question.prompt?.questions[0]?.options.length ? ` · ${question.prompt.questions[0].options.map(option => option.label).join(" / ")}` : ""}`;
                return (
                  <Detail key={question.id} label="question">
                    {onOpenAttention && !question.inSession ? (
                      <button type="button" data-attention-open={question.id} onClick={event => onOpenAttention(question.id, event.currentTarget)} className="ov-reset ov-question" style={{ color: "var(--accent)", textDecoration: "underline", textUnderlineOffset: 2 }}>{label}</button>
                    ) : label}
                  </Detail>
                );
              })
            : entry.openAttention > 0 && <Detail label="question">{entry.openAttention} open</Detail>}
          {card?.next && <Detail label="next">{card.next}</Detail>}
          {activity && <Detail label="activity">{activity}</Detail>}
          {entry.prUrl && <Detail label="pr"><PullRequestLink url={entry.prUrl} badge />{entry.prState ? ` ${entry.prState === "cancelled" ? "checks cancelled" : entry.prState.replaceAll("_", " ")}` : ""}</Detail>}
          {entry.worktree && <Detail label="worktree"><span title={entry.worktree.path}>{entry.worktree.branch}</span>{entry.worktree.retained ? ` · retained: ${entry.worktree.retained.reason}` : ""}</Detail>}
          {entry.unreadMail > 0 && <Detail label="mail">{entry.unreadMail} unread</Detail>}
          {entry.previews.length > 0 && <Detail label="preview">{entry.previews.join(", ")}</Detail>}
          {entry.agent && <Detail label="agent">{entry.agent}</Detail>}
          {recent.length > 0 && (
            <Detail label="events">
              {recent.map(event => <div key={event.seq}>{clock(event.ts)} {firstSegment(event.summary)}</div>)}
            </Detail>
          )}
        </dl>
      )}
    </li>
  );
}

function OverviewFold({ label, peek, open, onToggle, children }: { label: string; peek?: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <section aria-label={label.split(" ")[0]}>
      <button type="button" data-overview-row="" aria-expanded={open} onClick={onToggle} className="ov-reset ov-mono ov-fold">
        <span aria-hidden>{open ? "▾" : "▸"}</span>
        <span>{label}</span>
        {peek && !open && <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{peek}</span>}
      </button>
      {open && <div style={{ marginTop: 4 }}>{children}</div>}
    </section>
  );
}

/** Only while its fold is open. What makes a page of Markdown loads after the first terminal. */
function Brief({ name, text }: { name: string; text: string }) {
  const { parts, failed, again } = useManagement();
  if (!parts) return <StillLoading failed={failed} again={again} />;
  return <iframe title={`Brief: ${name}`} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={parts.markdownPreviewDocument(text, `${name} brief`)}
    style={{ width: "100%", height: 360, border: "none", borderRadius: 8, background: "var(--bg-surface)" }} />;
}

const PLAN_MARKS = { ready: "→", waiting: "·", started: "▸", done: "✓", dropped: "✗" } as const;

const ROW_SELECTOR = "[data-overview-row]";
/** Elements that consume keys themselves: text entry plus the terminal's xterm region. */
const KEY_SINK_SELECTOR = "input,textarea,select,iframe,[contenteditable=''],[contenteditable='true'],.xterm,[role='textbox'],[role='listbox'],[role='grid'],[role='slider'],[role='combobox']";
/** While an overlay with its own keys is open the Overview stays out of the way. */
const OPEN_OVERLAY_SELECTOR = "[role='dialog'],[role='alertdialog'],[role='menu'],[aria-modal='true'],dialog[open]";

/** False when the element or an ancestor is removed from the DOM or display:none (mounted but hidden). */
function isDisplayed(element: HTMLElement): boolean {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hidden || node.ownerDocument.defaultView?.getComputedStyle(node).display === "none") return false;
  }
  return true;
}

/** j/ArrowDown focuses the next row (the first when none is focused yet); k/ArrowUp the previous. */
function moveRowFocus(rows: ReadonlyArray<HTMLElement>, target: HTMLElement | null, key: string): void {
  const index = target ? rows.indexOf(target) : -1;
  if (key === "j" || key === "ArrowDown") rows[Math.min(rows.length - 1, index + 1)]?.focus();
  else rows[Math.max(0, index - 1)]?.focus();
}

/** Manager view for a session with children: what needs the user first, then the children at work, then plan and brief. */
export function SessionOverview(props: SessionOverviewProps) {
  const { session, sessions, snapshot, now = Date.now() } = props;
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [allOpen, setAllOpen] = useState(false);
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(new Set());
  const [handoffEntry, setHandoffEntry] = useState<OverviewEntry | null>(null);
  const rootRef = useRef<HTMLElement>(null);

  useEffect(() => {
    // With no row focused yet (the document itself holds focus) the Overview's own handler never
    // fires, so listen globally. Only j/k: from outside the Overview the arrows must keep their
    // native behaviour (page scrolling). Never take keys from text entry, the terminal, or an open
    // dialog/menu, and do nothing while the Overview is mounted but hidden.
    function onDocumentKeyDown(event: globalThis.KeyboardEvent): void {
      const target = event.target as HTMLElement | null;
      const root = rootRef.current;
      if (event.metaKey || event.ctrlKey || event.altKey || !target || !root || !isDisplayed(root)) return;
      if (target.closest(KEY_SINK_SELECTOR) || root.ownerDocument.querySelector(OPEN_OVERLAY_SELECTOR)) return;
      if (root.contains(target)) return;
      if (event.key !== "j" && event.key !== "k") return;
      const rows = Array.from(root.querySelectorAll<HTMLElement>(ROW_SELECTOR));
      if (rows.length === 0) return;
      event.preventDefault();
      moveRowFocus(rows, target, event.key);
    }
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  }, []);

  const entries = buildEntries(childSessionsOf(session, sessions), props);
  if (entries.length === 0) return null;

  const owners = attentionOwners(entries);
  const groups = partitionChildren(entries, owners);
  const managerName = session.name || session.id;
  const plan = props.plan ?? snapshot?.board.plan ?? (session.plan?.items.length ? orderPlan(session.plan.items) : undefined);
  const context: RowContext = { now, managerName, events: snapshot?.events ?? [], questions: questionsByChild(props), onOpenAttention: props.childAttention?.onOpen, onOpenSession: props.childAttention?.onOpenSession };
  const brief = session.brief;

  const flip = (set: ReadonlySet<string>, key: string): Set<string> => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  };
  const isOpen = (id: string) => allOpen !== toggled.has(id);
  const toggleFold = (key: string) => setOpenFolds(current => flip(current, key));
  const rows = (list: OverviewEntry[]) => (
    <ul style={{ margin: 0, padding: 0 }}>
      {list.map(entry => <OverviewRow key={entry.id} entry={entry} owner={owners.get(entry.id)} open={isOpen(entry.id)} onToggle={() => setToggled(current => flip(current, entry.id))} context={context} agentPart={props.agentPart} onHandoff={props.onHandoff && entry.block ? () => setHandoffEntry(entry) : undefined} />)}
    </ul>
  );

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (event.metaKey || event.ctrlKey || event.altKey || target.closest(KEY_SINK_SELECTOR)) return;
    const focusable = Array.from(rootRef.current?.querySelectorAll<HTMLElement>(ROW_SELECTOR) ?? []);
    if (event.key === "j" || event.key === "ArrowDown" || event.key === "k" || event.key === "ArrowUp") {
      event.preventDefault();
      moveRowFocus(focusable, target, event.key);
    } else if (event.key === "d") {
      setAllOpen(current => !current);
      setToggled(new Set());
    } else if (event.key === "Escape") {
      setAllOpen(false);
      setToggled(new Set());
      setOpenFolds(new Set());
    }
  };

  const activePlan = plan?.items.filter(item => item.state === "todo" || item.state === "started").length ?? 0;
  const nextItem = plan?.items.find(item => plan.ready.includes(item.id));
  const childName = (id?: string) => entries.find(entry => entry.id === id)?.name ?? id;

  return (
    <section ref={rootRef} className="overview" aria-label={`Overview: ${managerName}`} onKeyDown={onKeyDown}
      style={{ flex: 1, minHeight: 0, overflowY: "auto", background: "var(--bg-base)", color: "var(--text-primary)" }}>
      {handoffEntry && props.onHandoff && (
        <HandoffDialog sessionName={handoffEntry.name} onClose={() => setHandoffEntry(null)} onSubmit={(input) => props.onHandoff!(handoffEntry.id, input)} />
      )}
      <style>{STYLE_SHEET}</style>
      <div className="ov-page">
        <div data-testid="manager-line" className="ov-manager">
          <span className="ov-manager-name">{managerName}</span>
          {props.agentPart ? <span className="ov-second">{props.agentPart(session.id, "mark")}{props.agentPart(session.id, "words")}{session.block && <> <SessionBlockBadge block={session.block} /></>}{session.card?.headline && <span> {session.card.headline}</span>}</span> : <SessionCardChip card={session.card} />}
        </div>

        {props.notice && <p role="status" className={`rounded-md border border-[var(--border-muted)] p-2 text-sm ${props.notice.warn ? "text-[var(--status-pending)]" : "text-[var(--text-primary)]"}`}>{props.notice.message}</p>}

        {groups.attention.length > 0 && (
          <section aria-label="Needs attention" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <GroupLabel accent>needs attention · {groups.attention.length}</GroupLabel>
            {rows(groups.attention)}
          </section>
        )}

        {groups.active.length > 0 && (
          <section aria-label="Active" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <GroupLabel>active · {groups.active.length}</GroupLabel>
            {rows(groups.active)}
          </section>
        )}

        {(!!plan?.items.length || brief?.text) && <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {plan && plan.items.length > 0 && (
            <OverviewFold label={`planned · ${activePlan}`} peek={nextItem ? `next: ${nextItem.title}` : undefined} open={openFolds.has("planned")} onToggle={() => toggleFold("planned")}>
              <ol style={{ margin: 0, padding: 0 }}>
                {plan.items.map((item) => {
                  const mark = item.state === "todo" ? (plan.ready.includes(item.id) ? PLAN_MARKS.ready : PLAN_MARKS.waiting) : PLAN_MARKS[item.state];
                  const key = `plan:${item.id}`;
                  const open = allOpen !== toggled.has(key);
                  const dim = item.state === "done" || item.state === "dropped";
                  const after = item.after.map(id => plan.items.find(other => other.id === id)?.title ?? id);
                  return (
                    <li key={item.id} className="ov-row ov-item" data-open={open} style={{ listStyle: "none" }}>
                      <button type="button" data-overview-row="" aria-expanded={open} onClick={() => setToggled(current => flip(current, key))}
                        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); setToggled(current => flip(current, key)); } }} className="ov-reset ov-plan">
                        <span aria-hidden className="ov-mono" style={{ color: "var(--text-faint)", width: 12, flexShrink: 0 }}>{mark}</span>
                        <span className="ov-mono" style={{ color: "var(--text-faint)", flexShrink: 0 }}>{item.id}</span>
                        <span style={{ color: dim ? "var(--text-faint)" : "var(--text-muted)", flex: 1, minWidth: 0, ...(open ? {} : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) }}>{item.title}</span>
                      </button>
                      {open && (
                        <dl className="ov-mono ov-details">
                          <Detail label="after">{after.length > 0 ? `after ${after.join(", ")}${plan.ready.includes(item.id) ? " · ready to start" : ""}` : item.state === "todo" ? "ready to start" : item.state}</Detail>
                          {item.sessionId && <Detail label="session">→ {childName(item.sessionId)}</Detail>}
                          {item.note && <Detail label="note">{item.note}</Detail>}
                        </dl>
                      )}
                    </li>
                  );
                })}
              </ol>
            </OverviewFold>
          )}

          {brief?.text && (
            <OverviewFold label="brief" peek={`updated ${relativeTime(brief.updatedAt, now)}`} open={openFolds.has("brief")} onToggle={() => toggleFold("brief")}>
              <Brief name={managerName} text={brief.text} />
            </OverviewFold>
          )}
        </div>}
      </div>
    </section>
  );
}
