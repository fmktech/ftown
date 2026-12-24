import type { Session } from "@/types";
import { isWithParentNotice, type ManualInputNotice } from "@/lib/hook-events";
import type { InboxEntry } from "./SessionInbox";
import type { OverviewSnapshot } from "./SessionOverview";

/** One open attention item of a manager's child; the side pane opens it. */
export interface ChildAttentionItem { entry: InboxEntry; eventId: string }

/** An open prompt of a child that only its own session can answer: a permission prompt, an elicitation, an untracked question. */
export interface ChildSessionPrompt { sessionId: string; id: string; title: string; withManager: boolean }

const DURABLE_TYPES = new Set(["agent_needs_input", "ask_user"]);

/**
 * Open items of one manager's children: the live inbox entries of its children first
 * (they answer through the slot-guarded inbox path), then any other open items
 * from the board snapshot. Resolved items and other sessions' items are dropped.
 * Newest first; event id breaks ties so the order is deterministic.
 */
export function mergeChildAttentionItems(input: {
  childIds: ReadonlySet<string>;
  liveEntries: ReadonlyArray<InboxEntry>;
  snapshotAttention?: OverviewSnapshot["attention"];
  sessionsById: ReadonlyMap<string, Session>;
  /** Items resolved in the side pane that the board snapshot or the live entries still list. */
  excludeIds?: ReadonlySet<string>;
}): ChildAttentionItem[] {
  const items: ChildAttentionItem[] = [];
  const seen = new Set<string>();
  for (const entry of input.liveEntries) {
    const eventId = entry.notice.attentionId;
    if (!eventId || !input.childIds.has(entry.session.id) || seen.has(eventId) || input.excludeIds?.has(eventId)) continue;
    seen.add(eventId);
    items.push({ entry, eventId });
  }
  for (const { sessionId, event } of input.snapshotAttention ?? []) {
    if (!input.childIds.has(sessionId) || event.resolvedAt || seen.has(event.id) || input.excludeIds?.has(event.id)) continue;
    if (event.type !== undefined && !DURABLE_TYPES.has(event.type)) continue;
    const session = input.sessionsById.get(sessionId);
    if (!session) continue;
    seen.add(event.id);
    const routedParent = event.route === "parent" && event.routedTo ? input.sessionsById.get(event.routedTo) : undefined;
    const parentName = event.route === "parent" && event.routedTo
      ? routedParent?.name || routedParent?.prompt?.slice(0, 36) || event.routedTo
      : undefined;
    const receivedAt = event.createdAt ? Date.parse(event.createdAt) : 0;
    const notice: ManualInputNotice = {
      type: event.type === "ask_user" ? "ask_user" : "agent_needs_input",
      title: event.title,
      message: event.message ?? "",
      receivedAt: Number.isFinite(receivedAt) ? receivedAt : 0,
      attentionId: event.id,
      ...(event.sequence !== undefined ? { attentionSequence: event.sequence } : {}),
      ...(event.prompt ? { prompt: event.prompt } : {}),
      ...(event.route === "parent" || event.route === "human" ? { route: event.route } : {}),
      ...(event.routedTo ? { routedTo: event.routedTo } : {}),
      ...(event.escalatedAt ? { escalatedAt: event.escalatedAt } : {}),
      ...(event.escalationNote ? { escalationNote: event.escalationNote } : {}),
      ...(event.answeredBy ? { answeredBy: event.answeredBy } : {}),
    };
    items.push({
      entry: {
        session,
        notice,
        bridgeName: session.bridgeId,
        ...(parentName ? { parentName } : {}),
        ...(session.status !== "running" ? { replyDisabledReason: "This session is not running." } : {}),
      },
      eventId: event.id,
    });
  }
  return items.sort((a, b) => b.entry.notice.receivedAt - a.entry.notice.receivedAt || a.eventId.localeCompare(b.eventId));
}

/**
 * What `mergeChildAttentionItems` leaves out although the child waits on it: board items the side pane cannot
 * answer, and live notices without an id. A live notice the board already lists is counted once.
 */
export function childSessionPrompts(input: {
  childIds: ReadonlySet<string>;
  liveEntries: ReadonlyArray<InboxEntry>;
  snapshotAttention?: OverviewSnapshot["attention"];
}): ChildSessionPrompt[] {
  const open = (input.snapshotAttention ?? []).filter(({ sessionId, event }) => input.childIds.has(sessionId) && !event.resolvedAt);
  const prompts: ChildSessionPrompt[] = open
    .filter(({ event }) => event.type !== undefined && !DURABLE_TYPES.has(event.type))
    .map(({ sessionId, event }) => ({ sessionId, id: event.id, title: event.title, withManager: event.route === "parent" && !event.escalatedAt }));
  for (const { session, notice } of input.liveEntries) {
    if (notice.attentionId || !input.childIds.has(session.id)) continue;
    if (open.some(({ sessionId, event }) => sessionId === session.id && event.type === notice.type)) continue;
    prompts.push({ sessionId: session.id, id: `live:${session.id}`, title: notice.title, withManager: isWithParentNotice(notice) });
  }
  return prompts;
}

/** URL state for a deep link: `?session=<session>&attention=<eventId>`; either part may be absent. */
export function parseAttentionDeepLink(search: string): { sessionId: string | null; attentionId: string | null } {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const clean = (value: string | null): string | null => (value && /^[A-Za-z0-9_-]{1,200}$/.test(value) ? value : null);
  return { sessionId: clean(params.get("session")), attentionId: clean(params.get("attention")) };
}

/**
 * Where a deep-linked item opens: in its parent's side pane when it has a
 * parent, otherwise in its own session's side pane.
 */
export function resolveAttentionTarget(input: {
  attentionId: string;
  entries: ReadonlyArray<InboxEntry>;
  sessions: ReadonlyArray<Session>;
}): { selectSessionId: string; entry: InboxEntry; viaParent: boolean } | null {
  const entry = input.entries.find(candidate => candidate.notice.attentionId === input.attentionId);
  if (!entry) return null;
  const parentId = entry.session.parentSessionId;
  const viaParent = !!parentId && parentId !== entry.session.id && input.sessions.some(session => session.id === parentId);
  return { selectSessionId: viaParent ? parentId! : entry.session.id, entry, viaParent };
}

/**
 * Session to select for a deep link. Prefers the live inbox entry (its parent
 * when it has one). Otherwise uses the session hint: a child's parent, the
 * hinted coordinator, or the hinted session itself.
 */
export function attentionLinkTarget(input: {
  attentionId: string;
  sessionHint: string | null;
  entries: ReadonlyArray<InboxEntry>;
  sessions: ReadonlyArray<Session>;
}): { selectSessionId: string; viaParent: boolean } | null {
  const resolved = resolveAttentionTarget(input);
  if (resolved) return { selectSessionId: resolved.selectSessionId, viaParent: resolved.viaParent };
  if (!input.sessionHint) return null;
  const hinted = input.sessions.find(session => session.id === input.sessionHint);
  if (!hinted) return null;
  const parentId = hinted.parentSessionId;
  if (parentId && parentId !== hinted.id && input.sessions.some(session => session.id === parentId)) {
    return { selectSessionId: parentId, viaParent: true };
  }
  if (input.sessions.some(session => session.parentSessionId === hinted.id && session.id !== hinted.id)) {
    return { selectSessionId: hinted.id, viaParent: true };
  }
  return { selectSessionId: hinted.id, viaParent: false };
}
