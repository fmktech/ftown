"use client";

import type { BegunReplies } from "@/lib/begun-replies";
import { useOwnId } from "@/lib/own-id";
import { nameComputer } from '@/lib/computer-name';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import type { MessageClient } from '@/lib/message-client';
import type { BridgeRpc } from '@/hooks/useBridgeRpc';
import type { Session } from '@/types';
import { useSessionPreview, type SessionPreviewAuthoritySubscriber } from '@/hooks/useSessionPreview';
import { usePreviewScroll } from '@/hooks/usePreviewScroll';
import { usePreviewConversation } from '@/hooks/usePreviewConversation';
import { PreviewConversation } from './PreviewConversation';
import { useManagement } from '@/hooks/useManagement';
import type { OverviewAway } from '@/lib/overview-away';
import { StillLoading } from './Later';
import { TabMark, TabWords } from './TabMark';
import type { SessionActivity } from '@/hooks/useAllSessionEvents';
import type { AttentionAnswerEntry } from '../../../bridge/src/attention-prompt-protocol';
import type { AttentionAnswerSubmitResult } from './AttentionAnswerForm';
import { InboxItemBody, inboxItemKey, useKeptDrafts, type DescribeClosed, type InboxEntry } from './SessionInbox';
import { SessionOverview, childSessionsOf, type OpenAttentionCount, type SessionOverviewProps } from './SessionOverview';
import { childSessionPrompts, mergeChildAttentionItems, type ChildAttentionItem } from './child-attention';
import { useSessionBoard } from "@/hooks/useSessionBoard";
import { clampPreviewRatio, isPreviewDescriptor, previewDocument, previewRatioBounds, previewSize } from '@/lib/session-preview';
import { previewScrollOwnerKey } from '@/lib/preview-scroll-protocol';

/** One slot of the workspace view switcher. "overview" only exists for sessions with children. */
export type WorkspaceTab = 'terminal' | 'overview' | 'preview' | 'review';

interface Props {
  session: Session | null; client: MessageClient | null; userId: string; readable: boolean;
  /** This browser's store for text that was begun. */
  keptText?: BegunReplies;
  /** Set while the session's computer is offline; replaces the generic "Reconnect" preview message. */
  offlineNotice?: string | null;
  /** Whether the workspace is on screen (the inbox and mobile session list hide it). */
  visible?: boolean;
  onUsageVisibilityChange?: (sessionId: string | null) => void;
  /** Counts how often the person asked for the preview. */
  previewActivation?: number;
  /** Counts how often the person asked for the waiting item. */
  attentionActivation?: number;
  /** The person closed the Overview beside the terminal. In a narrow window it is a tab like the others, and stays. */
  overviewClosed?: boolean;
  /** With the map: mark, words and signs of an agent, for the Overview. */
  agentPart?: SessionOverviewProps["agentPart"];
  /** Counts how often the person asked for it. */
  overviewActivation?: number;
  onCloseOverview?: () => void;
  /** Tells that a closed Overview could stand here, and what it would say now. */
  onOverviewAway?: (away: OverviewAway | null) => void;
  /** The keyboard goes to the terminal, once what was in front of it is gone. */
  onFocusTerminal?: () => void;
  /** The preview has not been looked at: its tab gets a mark. */
  previewNew?: boolean;
  onPreviewSeen?: () => void;
  /** Beside another terminal: always the narrow form, and only the person changes what is seen in it. */
  half?: boolean;
  sendCommand: BridgeRpc['sendCommand']; subscribeAuthority?: SessionPreviewAuthoritySubscriber; securityGeneration: number; open: boolean; onClose: () => void;
  isDesktop: boolean; mobileTab: 'sessions' | WorkspaceTab; onMobileTab: (tab: WorkspaceTab) => void;
  reviewOpen?: boolean; reviewActivation?: number; onCloseReview?: () => void;
  /** Bumped every time the owner selects the session, including the one already open. */
  sessionActivation?: number;
  attention?: {
    entry: InboxEntry;
    shown: boolean;
    /** Says whether the shown item holds typed text; the owner then keeps it when it closes. */
    onDraft?(entry: InboxEntry, typed: boolean): void;
    onShow(): void;
    /** Hide this item. Close and Escape ask the owner of the layout to move focus on (the terminal, or the tab left selected when the terminal is not on screen); choosing another view keeps focus where it is. */
    onHide(moveFocus: boolean): void;
    onDismiss(entry: InboxEntry): Promise<void>;
    onReply(entry: InboxEntry, message: string): Promise<void>;
    onAnswer(entry: InboxEntry, answers: AttentionAnswerEntry[]): Promise<AttentionAnswerSubmitResult>;
  };
  /** Name of the session's computer, for messages. */
  computerName?: string;
  onRefit: () => void; children: ReactNode; sessions?: Session[]; activity?: SessionActivity;
  /** Live activity per session id (the dashboard's map), shown in the overview's children table. */
  activityBySession?: ReadonlyMap<string, SessionActivity>;
  /** Open attention items per session id; withParent counts items still waiting with the parent. */
  openAttentionBySession?: ReadonlyMap<string, OpenAttentionCount>;
  /** ISO timestamp at which each session's activity became idle, tracked by the dashboard. */
  idleSince?: Readonly<Record<string, string>>;
  onHandoff?: (sessionId: string, input: { shellType?: string; model?: string; name?: string }) => Promise<void>;
  /** Live inbox entries (all sessions); a manager's Overview and side pane take its children's items from them. */
  attentionEntries?: ReadonlyArray<InboxEntry>;
  /** What is known now of a child's item that closed while text was typed for it. */
  describeClosed?: DescribeClosed;
  /** The child item opened in the side pane (from the Overview, a deep link or a notification); it may not have loaded yet. */
  openAttentionId?: string | null;
  /** False while the owner looks at the session's own item or a file instead; the opened child item stays in the pane's selector. */
  openAttentionFront?: boolean;
  onOpenAttentionChange?: (id: string | null) => void;
  onOpenAttentionFront?: (front: boolean) => void;
  /** Reports what the pane does with the opened child item, for the phone's tab bar: shown, behind another view, or not there. */
  onOpenAttentionPane?: (state: 'shown' | 'behind' | null, eventId: string | null) => void;
  onDismissAttention?: (entry: InboxEntry) => Promise<void>;
  onReplyAttention?: (entry: InboxEntry, message: string) => Promise<void>;
  onAnswerAttention?: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult>;
  onOpenSessionById?: (id: string) => void;
}
type PreviewErrorReason = 'missing' | 'too_large' | 'invalid_utf8' | 'invalid_file' | 'unavailable';
function previewErrorMessage(reason: PreviewErrorReason, fileName: string): string {
  switch (reason) {
    case 'missing': return `${fileName} is missing`;
    case 'too_large': return `${fileName} is larger than the computer that runs this session allows for a preview`;
    case 'invalid_utf8': return `${fileName} is not valid UTF-8`;
    case 'invalid_file':
    case 'unavailable': return `${fileName} is unavailable`;
  }
}
/** Selector value of the opened child item; preview file names never start with a slash. */
const CHILD_ITEM_OPTION = '//child-item';
function childItemName({ entry: { session } }: ChildAttentionItem): string {
  return session.name || session.prompt?.slice(0, 36) || session.id;
}
/** Nothing on screen holds focus: the document has it, or it is left in the Overview of this workspace being covered. In the one of another workspace somebody stands. */
function focusIsIdle(workspace: HTMLElement | null): boolean {
  const active = document.activeElement;
  return !active || active === document.body || (!!workspace?.contains(active) && !!active.closest('[id$="session-overview-panel"]'));
}
export function SessionWorkspace({ session, computerName, client, userId, readable, keptText, offlineNotice, visible = true, onUsageVisibilityChange, sendCommand, subscribeAuthority, securityGeneration, open, onClose, isDesktop, mobileTab, onMobileTab, onRefit, children, sessions = [], activity, activityBySession, openAttentionBySession, idleSince, reviewOpen = false, reviewActivation = 0, onCloseReview = () => {}, sessionActivation = 0, attention, onHandoff, attentionEntries, describeClosed, openAttentionId = null, openAttentionFront = true, onOpenAttentionChange, onOpenAttentionFront, onOpenAttentionPane, onDismissAttention, onReplyAttention, onAnswerAttention, onOpenSessionById, half = false, previewActivation = 0, attentionActivation = 0, previewNew = false, onPreviewSeen, overviewClosed = false, overviewActivation = 0, onCloseOverview, onOverviewAway, onFocusTerminal, agentPart }: Props) {
  const own = useOwnId();
  const mainRef = useRef<HTMLDivElement>(null);
  const previousView = useRef<{ showPreview: boolean; view: WorkspaceTab | 'sessions' }>({ showPreview: false, view: 'terminal' });
  const [width, setWidth] = useState(0);
  const [ratio, setRatio] = useState(50);
  const [compactTab, setCompactTab] = useState<WorkspaceTab>('preview');
  const [auxTab, setAuxTab] = useState<WorkspaceTab>('preview');
  const [halfView, setHalfView] = useState<WorkspaceTab>('terminal'), [wasHalf, setWasHalf] = useState(half);
  const [conversationOpen, setConversationOpen] = useState(false);
  /** The person chose what is in front since this agent stands here. */
  const [chosen, setChosen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ id: number; startX: number; startRatio: number; cursor: string; select: string } | null>(null);

  const descriptor = session?.preview && isPreviewDescriptor(session.preview) ? session.preview : null;
  const files = descriptor?.files ?? [];
  const fileNames = files.map(f => f.fileName);
  const sessionKey = session ? `${session.bridgeId}:${session.id}` : '';

  // Per-session selection stored internally (persisted while Dashboard is open because SessionWorkspace stays mounted and sessionKey changes).
  const [internalSelections, setInternalSelections] = useState<Record<string, string>>({});
  const previousRecordByKey = useRef<Record<string, { id: string | null; names: string[] }>>({});
  const descriptorId = descriptor?.id ?? null;

  const storedSelection = sessionKey ? internalSelections[sessionKey] : undefined;
  let effectiveFileName: string | undefined;
  if (files.length > 0) {
    const prev = sessionKey ? previousRecordByKey.current[sessionKey] : undefined;
    const prevNames = prev?.names;
    const hasPrevNonEmpty = !!prevNames && prevNames.length > 0;
    const kept = hasPrevNonEmpty ? prevNames.some(n => fileNames.includes(n)) : false;
    const newNames = hasPrevNonEmpty ? fileNames.filter(n => !prevNames.includes(n)) : [];
    const isAdd = hasPrevNonEmpty && kept && newNames.length > 0;
    if (isAdd) {
      effectiveFileName = newNames[newNames.length - 1];
    } else if (storedSelection && fileNames.includes(storedSelection)) {
      effectiveFileName = storedSelection;
    } else {
      effectiveFileName = fileNames[0];
    }
  }

  const selectedFile = files.find(f => f.fileName === effectiveFileName) ?? files[0];

  const target = descriptor && selectedFile ? { bridgeId: session!.bridgeId, sessionId: session!.id, preview: descriptor, file: selectedFile } : null;

  const handleSelectFile = useCallback((fileName: string) => {
    setInternalSelections(prev => ({ ...prev, [sessionKey]: fileName }));
  }, [sessionKey]);

  // Keep previous set tracking and sync storage when the effective selection is derived from a set change (new file added, selected removed, or initial fallback).
  useEffect(() => {
    if (!sessionKey) return;
    const prev = previousRecordByKey.current[sessionKey];
    const namesChanged = !prev || prev.id !== descriptorId || prev.names.length !== fileNames.length || prev.names.some((n, i) => n !== fileNames[i]);
    if (namesChanged) {
      previousRecordByKey.current = { ...previousRecordByKey.current, [sessionKey]: { id: descriptorId, names: [...fileNames] } };
    }
    if (effectiveFileName === undefined) return;
    if (internalSelections[sessionKey] !== effectiveFileName) {
      setInternalSelections(prevSel => prevSel[sessionKey] === effectiveFileName ? prevSel : { ...prevSel, [sessionKey]: effectiveFileName });
    }
    // Include fileNames identity via joined string to detect order changes; effectiveFileName captures derived choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, effectiveFileName, descriptorId, fileNames.join('|'), internalSelections[sessionKey]]);

  // Two terminals or one: what has the keyboard stays in front, else the terminal. While drawing, or the field would be hidden for a moment.
  if (wasHalf !== half) {
    setWasHalf(half);
    const { view: before } = previousView.current, inUse = before !== 'sessions' && mainRef.current?.querySelector('.session-aux-pane')?.contains(document.activeElement) ? before : 'terminal';
    setHalfView(inUse);
    if (!half && inUse !== 'terminal') setAuxTab(inUse);
  }
  const compact = !isDesktop || half || width < 640;
  const showPreview = !!target && open;
  // Manager sessions (≥1 child) open on the Overview instead of the terminal; the terminal stays one click away.
  const childSessions = useMemo(() => session ? childSessionsOf(session, sessions) : [], [session, sessions]);
  const hasChildSessions = childSessions.length > 0;
  /** Closed by the person: the terminal has its room, and what is opened stands beside it as with an agent that manages nobody. */
  const overviewAway = overviewClosed && hasChildSessions && !compact;
  // Where a slot-less view lands: manager sessions return to their Overview, others to the terminal.
  // On a phone the tab belongs to Dashboard, whose fallback rule stays terminal.
  const fallbackView: WorkspaceTab = half ? 'terminal' : compact && !isDesktop ? (reviewOpen ? 'review' : 'terminal') : hasChildSessions && !overviewAway ? 'overview' : 'terminal';
  const rawView = compact ? (!isDesktop ? mobileTab : half ? halfView : compactTab) : auxTab;
  const viewWith = (slot: boolean): WorkspaceTab | 'sessions' => rawView === 'preview' && !slot ? (reviewOpen ? 'review' : fallbackView) : rawView === 'review' && !reviewOpen ? (slot ? 'preview' : fallbackView) : rawView;
  // What the slot holds apart from an opened child item, whose data comes from the board read below.
  const ownSlotOpen = showPreview || !!attention?.shown;
  const childWanted = !!openAttentionId && openAttentionFront;
  const boardOnScreen = viewWith(ownSlotOpen) === 'overview' || (rawView === 'preview' && childWanted);
  // Dashboard data for the board v3 Overview: one get_session_board snapshot of
  // this manager's tree, fetched only while the Overview or an opened child item is on screen.
  const boardTreeChangeKey = useMemo(() => JSON.stringify((session ? [session, ...childSessions] : [])
    .filter(item => item.bridgeId === session?.bridgeId)
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(item => [item.bridgeId, item.id, item.parentSessionId, item.name, item.status, item.updatedAt,
      item.card?.updatedAt, item.brief?.updatedAt, item.plan?.seq, item.preview, item.model, item.shellType,
      item.pullRequestUrl, item.pullRequestReviewGeneration, item.requireGreenPr, item.block?.transitionKey])), [session, childSessions]);
  const { snapshot: boardSnapshot, refreshIfUnsupported: refreshLegacyBoard } = useSessionBoard(sendCommand, session?.bridgeId ?? null, session?.id ?? null, visible && readable && boardOnScreen, client, userId, boardTreeChangeKey);
  const sessionsById = useMemo(() => new Map(sessions.map(item => [item.id, item])), [sessions]);
  const childIds = useMemo(() => new Set(childSessions.map(item => item.id)), [childSessions]);
  // Items resolved in the pane stay hidden until the board snapshot and the live entries have dropped them.
  const [resolvedAttentionIds, setResolvedAttentionIds] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!boardSnapshot || resolvedAttentionIds.size === 0) return;
    const open = new Set<string | undefined>([...boardSnapshot.attention.map(item => item.event.id), ...(attentionEntries ?? []).map(entry => entry.notice.attentionId)]);
    setResolvedAttentionIds(current => {
      const next = new Set([...current].filter(id => open.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [boardSnapshot, attentionEntries, resolvedAttentionIds]);
  const markAttentionResolved = useCallback((entry: InboxEntry) => {
    refreshLegacyBoard();
    const eventId = entry.notice.attentionId;
    if (!eventId) return;
    setResolvedAttentionIds(current => new Set(current).add(eventId));
  }, [refreshLegacyBoard]);
  const childAttentionItems = useMemo(() => mergeChildAttentionItems({ childIds, liveEntries: attentionEntries ?? [], snapshotAttention: boardSnapshot?.attention, sessionsById, excludeIds: resolvedAttentionIds }), [childIds, attentionEntries, boardSnapshot, sessionsById, resolvedAttentionIds]);
  const sessionPrompts = useMemo(() => childSessionPrompts({ childIds, liveEntries: attentionEntries ?? [], snapshotAttention: boardSnapshot?.attention }), [childIds, attentionEntries, boardSnapshot]);
  // The "preview" tab is one slot with one item in front: the opened child item, else the session's own waiting item while
  // attention.shown, else the selected preview file. The selector reaches the others. A child item the owner left behind
  // never fills the slot by itself: when nothing else is in it the tab stays on offer, and choosing it is the way back.
  // A child item that closed with typed text stays in the pane, also when another item or view was opened meanwhile: it is then the way back.
  const { kept: keptChildren, onDraft: onChildDraft } = useKeptDrafts(childAttentionItems.map(item => item.entry), describeClosed);
  const keptChildItems = keptChildren.flatMap(entry => entry.notice.attentionId && childIds.has(entry.session.id) ? [{ entry, eventId: entry.notice.attentionId }] : []);
  const paneChildItems = [...childAttentionItems, ...keptChildItems];
  const childItem = (openAttentionId ? paneChildItems.find(item => item.eventId === openAttentionId) : undefined) ?? (openAttentionId ? null : keptChildItems[0] ?? null);
  const childShown = !!childItem && childWanted;
  const ownShown = !!attention?.shown && !childShown;
  const attentionShown = ownShown || childShown;
  const slotOpen = showPreview || attentionShown;
  const slotOffered = slotOpen || !!childItem;
  // A closed Overview is never what was chosen, whoever chose it and where: beside the terminal stands what there is, and a window that gets narrow shows the terminal.
  // Here alone, and while drawing: nothing below ever sees the closed one in front.
  if (overviewAway && (auxTab === 'overview' || compactTab === 'overview')) {
    if (auxTab === 'overview') setAuxTab('preview');
    if (compactTab === 'overview') setCompactTab('preview');
    setChosen(false);
  }
  const view = viewWith(slotOpen);
  const childVisible = childShown && view === 'preview';
  const attentionVisible = attentionShown && view === 'preview';
  /** The opened child item as of the previous commit. */
  const lastChildPane = useRef<{ sessionKey: string; openId: string | null; activation: number; present: boolean; shown: boolean; visible: boolean; childId: string | null }>({ sessionKey: '', openId: null, activation: 0, present: false, shown: false, visible: false, childId: null });
  const previewDisappeared = previousView.current.showPreview && !showPreview && previousView.current.view === 'preview';
  const activeExpanded = expanded && rawView === view && view !== 'terminal' && view !== 'overview' && !attentionVisible && !previewDisappeared;
  const previewVisible = showPreview && !attentionShown && view === 'preview';
  useEffect(() => { if (visible && previewVisible) onPreviewSeen?.(); }, [visible, previewVisible, onPreviewSeen]);
  const terminalUsageVisible = !activeExpanded && !(compact && view === 'overview')
    && (!(slotOpen || reviewOpen) || !compact || view === 'terminal');
  useEffect(() => {
    onUsageVisibilityChange?.(visible && readable && terminalUsageVisible ? session?.id ?? null : null);
  }, [visible, readable, terminalUsageVisible, session?.id, onUsageVisibilityChange]);
  useEffect(() => () => { onUsageVisibilityChange?.(null); }, [onUsageVisibilityChange]);
  // The outcome of an answered child item. Its pane closes with it, so the Overview shows it, for 6 seconds once on screen.
  const [childNotice, setChildNotice] = useState<{ sessionKey: string; message: string; warn: boolean } | null>(null);
  // With the Overview closed the terminal's header says it, as long.
  const overviewVisible = visible && (view === 'overview' || overviewAway);
  useEffect(() => {
    if (!childNotice || !overviewVisible) return;
    const timer = setTimeout(() => setChildNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [childNotice, overviewVisible]);
  const awaySaid = childNotice?.sessionKey === sessionKey ? childNotice : null;
  useEffect(() => { onOverviewAway?.(overviewAway ? { said: awaySaid && { message: awaySaid.message, warn: awaySaid.warn } } : null); }, [overviewAway, awaySaid, onOverviewAway]);
  /** The items the person has answered, sent or dismissed here: only when one of these closes, the keyboard goes on to the terminal. An answer can arrive when another item is already in front. */
  const ownDone = useRef(new Set<string>()), doneHere = ({ notice: { attentionId } }: InboxEntry) => { if (attentionId) ownDone.current.add(attentionId); };
  const childActions = onOpenAttentionChange && onDismissAttention && onReplyAttention && onAnswerAttention && onOpenSessionById
    ? {
        onOpenSession: onOpenSessionById,
        onDismiss: async (entry: InboxEntry) => { await onDismissAttention(entry); doneHere(entry); markAttentionResolved(entry); },
        onReply: async (entry: InboxEntry, message: string) => { await onReplyAttention(entry, message); doneHere(entry); markAttentionResolved(entry); },
        onAnswer: async (entry: InboxEntry, answers: AttentionAnswerEntry[]) => {
          const result = await onAnswerAttention(entry, answers);
          if (result.ok) { doneHere(entry); markAttentionResolved(entry); setChildNotice({ sessionKey, message: result.message, warn: result.message.startsWith('Answer saved, but') }); }
          return result;
        },
      }
    : undefined;
  // Every child item opened during this visit keeps its body mounted, hidden, while the item is open: a half-typed answer
  // survives closing the pane, looking at another item, and coming back.
  const [visitedChildItems, setVisitedChildItems] = useState<ReadonlySet<string>>(new Set());
  const childItemId = childItem?.eventId;
  useEffect(() => { if (childItemId) setVisitedChildItems(current => current.has(childItemId) ? current : new Set(current).add(childItemId)); }, [childItemId]);
  const mountedChildItems = childActions
    ? paneChildItems.filter(item => item === childItem || visitedChildItems.has(item.eventId)).sort((a, b) => a.eventId.localeCompare(b.eventId))
    : [];
  const { state, refresh, load, putAway, getHardEpoch } = useSessionPreview({ client, userId, target, visible: previewVisible, readable, securityGeneration, sendCommand, subscribeAuthority });
  const owner = target ? previewScrollOwnerKey({ userId, bridgeId: target.bridgeId, sessionId: target.sessionId, previewId: target.preview.id, fileId: target.file.id }) : '';

  const onSwitchFile = useCallback((fileName: string) => {
    const match = files.find(f => f.fileName === fileName);
    if (!match) return;
    handleSelectFile(fileName);
  }, [files, handleSelectFile]);

  const scroll = usePreviewScroll(state.kind === 'ready' && !attentionShown ? state : null, owner, getHardEpoch, onSwitchFile);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const focusLinkPrompt = useCallback((node: HTMLDivElement | null) => {
    if (node) {
      previouslyFocused.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (document.activeElement !== node) node.focus();
    } else {
      const previous = previouslyFocused.current;
      previouslyFocused.current = null;
      if (previous && previous.isConnected) previous.focus();
    }
  }, []);
  const conversation = usePreviewConversation({ client, userId, kept: keptText, session, sessions: sessions.length ? sessions : session ? [session] : [], enabled: activeExpanded && conversationOpen && open, readable, sendCommand, subscribeAuthority });
  useEffect(() => {
    const node = mainRef.current; if (!node) return;
    const observer = new ResizeObserver(entries => setWidth(entries[0]?.contentRect.width ?? 0));
    observer.observe(node); return () => observer.disconnect();
  }, []);
  useEffect(() => { setChosen(false); setHalfView('terminal'); setCompactTab('preview'); setAuxTab('preview'); setExpanded(false); setConversationOpen(false); }, [session?.bridgeId, session?.id]);
  const previewId = descriptor?.id;
  const previousPreviewId = useRef(previewId);
  useEffect(() => {
    const previous = previousPreviewId.current;
    previousPreviewId.current = previewId;
    if (previous === previewId) return;
    if (rawView === 'preview') setExpanded(false);
    // Beside the terminal it comes to the front. In a narrow window it would cover the terminal, so there only its tab changes.
    if (previewId && !reviewOpen) { setAuxTab('preview'); setConversationOpen(false); }
  }, [previewId, rawView, reviewOpen]);
  useEffect(() => { if (reviewOpen && reviewActivation) { setChosen(true); setHalfView('review'); setCompactTab('review'); setAuxTab('review'); } }, [reviewOpen, reviewActivation]);
  useEffect(() => { if (previewActivation || attentionActivation) { setChosen(true); setHalfView('preview'); setCompactTab('preview'); setAuxTab('preview'); } }, [previewActivation, attentionActivation]);
  // From wide to narrow by itself: the terminal was seen and typed in, so it stays, unless the person chose something else or has the keyboard there. While drawing would be too late for a field: it must never be hidden.
  const wasNarrow = useRef(true);
  useLayoutEffect(() => {
    const before = wasNarrow.current;
    wasNarrow.current = compact;
    if (before || !compact || half || chosen || mainRef.current?.querySelector('.session-aux-pane')?.contains(document.activeElement)) return;
    setCompactTab('terminal');
    if (!isDesktop && mobileTab === 'preview') onMobileTab('terminal');
  });
  useEffect(() => {
    // Behind the Inbox page nothing is in front: what was there comes back with the workspace.
    if (visible || !isDesktop) setCompactTab(current => current === 'preview' && !slotOpen ? (reviewOpen ? 'review' : fallbackView) : current === 'review' && !reviewOpen ? (slotOpen ? 'preview' : fallbackView) : current);
    setAuxTab(current => current === 'preview' && !slotOpen && reviewOpen ? 'review' : current === 'review' && !reviewOpen ? 'preview' : current);
    // The pane of a child item that was just resolved returns to the Overview instead (below).
    const childPane = lastChildPane.current;
    const childResolved = childPane.visible && !!openAttentionId && childPane.openId === openAttentionId;
    if (!isDesktop && mobileTab === 'preview' && !slotOpen) { if (!childResolved) onMobileTab(reviewOpen ? 'review' : 'terminal'); }
    else if (!isDesktop && mobileTab === 'review' && !reviewOpen) onMobileTab(slotOpen ? 'preview' : 'terminal');
    else if (!isDesktop && mobileTab === 'overview' && !hasChildSessions) onMobileTab('terminal');
  }, [visible, slotOpen, reviewOpen, isDesktop, mobileTab, hasChildSessions, fallbackView, onMobileTab, openAttentionId]);
  // A newly shown item (session entered, item arrived, item re-shown) brings the slot forward beside the terminal without moving focus.
  // Where the slot would cover the terminal it stays behind, and its tab has a mark: only the person brings it there.
  // Keyed by the item, so a new item is brought forward even when the previous one was still shown behind another tab.
  // The mobile tab belongs to Dashboard, which applies its own rule; the desktop tabs set here are used once the window widens.
  const shownKey = attention?.shown ? `${sessionKey}|${inboxItemKey(attention.entry)}` : null;
  const previousShownKey = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousShownKey.current;
    previousShownKey.current = shownKey;
    if (!shownKey || shownKey === previous) return;
    // An opened child item keeps the pane while it is on screen; one left behind another tab gives way to the new item.
    const childPane = lastChildPane.current;
    if (childPane.present && !childPane.visible && childPane.sessionKey === sessionKey && childPane.openId === openAttentionId) onOpenAttentionFront?.(false);
    if (!reviewOpen) setAuxTab('preview');
  }, [shownKey, reviewOpen, sessionKey, openAttentionId, onOpenAttentionFront]);
  // Selecting the session again brings its shown item forward too, as entering it does.
  useEffect(() => {
    if (sessionActivation && isDesktop && ownShown && !reviewOpen) { setCompactTab('preview'); setAuxTab('preview'); }
    // Only a new selection triggers this; the item and layout are read as they are at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionActivation]);
  // The opened child item. Opening it (from the Overview, a deep link or a notification) brings the slot forward on every
  // layout; a link whose item has not loaded waits on the Overview; an item resolved while on screen returns there.
  const showSlot = () => { setHalfView('preview'); setCompactTab('preview'); setAuxTab('preview'); if (!isDesktop && mobileTab !== 'sessions') onMobileTab('preview'); };
  const showOverview = () => { setHalfView('overview'); setCompactTab('overview'); setAuxTab('overview'); if (!isDesktop && mobileTab !== 'sessions') onMobileTab('overview'); };
  const childOpener = useRef<HTMLElement | null>(null);
  const focusChildPane = useRef<'always' | 'if-idle' | null>(null);
  const focusOverviewRow = useRef<{ childId: string; eventId: string } | null>(null);
  const childPaneSessionId = childItem?.entry.session.id ?? null;
  useEffect(() => {
    const previous = lastChildPane.current;
    lastChildPane.current = { sessionKey, openId: openAttentionId, activation: sessionActivation, present: !!childItem, shown: childShown, visible: childVisible, childId: childPaneSessionId };
    if (!openAttentionId) return;
    const sameOpening = previous.sessionKey === sessionKey && previous.openId === openAttentionId && previous.activation === sessionActivation;
    if (childShown) {
      if (sameOpening && previous.shown) return;
      focusChildPane.current ??= 'if-idle';
      showSlot();
    } else if (childItem) {
      return;
    } else if (sameOpening && previous.present) {
      onOpenAttentionChange?.(null);
      if (!previous.visible) return;
      const own = ownDone.current.delete(openAttentionId);
      if (overviewAway) { if (own && focusIsIdle(mainRef.current)) onFocusTerminal?.(); }
      else if (focusIsIdle(mainRef.current) && previous.childId) focusOverviewRow.current = { childId: previous.childId, eventId: openAttentionId };
      showOverview();
    } else if (!sameOpening && hasChildSessions) showOverview();
  });
  // Focus follows the owner into the pane and back to the row that opened it, once the view it moves to is on screen.
  useEffect(() => {
    if (childVisible && focusChildPane.current) {
      const always = focusChildPane.current === 'always';
      focusChildPane.current = null;
      if (always || focusIsIdle(mainRef.current)) mainRef.current?.querySelector<HTMLElement>('[data-child-item]:not([hidden])')?.focus();
    }
    if (view === 'overview' && focusOverviewRow.current) {
      const { childId, eventId } = focusOverviewRow.current;
      const opener = childOpener.current;
      focusOverviewRow.current = null;
      childOpener.current = null;
      const panel = mainRef.current?.querySelector<HTMLElement>('[id$="session-overview-panel"]');
      const row = (attribute: string, value: string) => Array.from(panel?.querySelectorAll<HTMLElement>(`[${attribute}]`) ?? []).find(element => element.getAttribute(attribute) === value);
      const target = (opener && panel?.contains(opener) ? opener : null) ?? row('data-attention-open', eventId) ?? row('data-overview-row', childId)
        ?? panel?.querySelector<HTMLElement>('[data-overview-row]') ?? panel;
      target?.focus();
    }
  });
  const openChildItem = (eventId: string, opener: HTMLElement) => {
    childOpener.current = opener;
    focusChildPane.current = 'always';
    onOpenAttentionChange?.(eventId);
    showSlot();
  };
  const closeChildItem = () => {
    if (overviewAway) onFocusTerminal?.();
    else if (childItem) focusOverviewRow.current = { childId: childItem.entry.session.id, eventId: childItem.eventId };
    onOpenAttentionChange?.(null);
    showOverview();
  };
  // Opened by hand: in front, with the keyboard.
  const focusOverview = useRef(false);
  useEffect(() => { if (overviewActivation) { focusOverview.current = true; setChosen(true); setCompactTab('overview'); setAuxTab('overview'); } }, [overviewActivation]);
  useEffect(() => {
    if (!focusOverview.current || view !== 'overview') return;
    focusOverview.current = false;
    mainRef.current?.querySelector<HTMLElement>('[id$="session-overview-panel"]')?.focus();
  });
  const childPaneState = childShown ? 'shown' : childItem ? 'behind' : null;
  const childPaneItemId = childItem?.eventId ?? null;
  useEffect(() => { onOpenAttentionPane?.(childPaneState, childPaneItemId); }, [childPaneState, childPaneItemId, onOpenAttentionPane]);
  useEffect(() => {
    if (expanded && (previewDisappeared || rawView !== view || view === 'terminal' || view === 'overview' || attentionVisible)) setExpanded(false);
    previousView.current = { showPreview, view };
  }, [expanded, previewDisappeared, rawView, view, showPreview, attentionVisible]);
  useEffect(() => { if (!open && !reviewOpen) { setExpanded(false); setConversationOpen(false); } }, [open, reviewOpen]);
  useEffect(() => {
    // While the overview overlay covers the terminal (compact layouts) the terminal must not be refitted
    // (it is out of sight); returning to it re-runs this effect and refits it. On a desktop the overview
    // sits beside the terminal in its own column, so the terminal stays fitted and the effect re-runs.
    if (compact && view === 'overview') return;
    onRefit();
  }, [open, reviewOpen, compact, view, activeExpanded, width, onRefit]);
  const finish = () => {
    const current = drag.current; if (!current) return;
    document.body.style.cursor = current.cursor; document.body.style.userSelect = current.select;
    drag.current = null; setDragging(false); onRefit();
  };
  useEffect(() => () => {
    if (drag.current) { document.body.style.cursor = drag.current.cursor; document.body.style.userSelect = drag.current.select; }
  }, []);
  const setSplit = (next: number) => { setRatio(clampPreviewRatio(next, width)); onRefit(); };
  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, startX: event.clientX, startRatio: clampPreviewRatio(ratio, width), cursor: document.body.style.cursor, select: document.body.style.userSelect };
    document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none'; setDragging(true);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => { const d = drag.current; if (d?.id === event.pointerId) setSplit(d.startRatio + (event.clientX - d.startX) / (width - 8) * 100); };
  const [min, max] = previewRatioBounds(width);
  const actualRatio = clampPreviewRatio(ratio, width);
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = event.key === 'ArrowLeft' ? actualRatio - 2 : event.key === 'ArrowRight' ? actualRatio + 2 : event.key === 'Home' ? min : event.key === 'End' ? max : null;
    if (next !== null) { event.preventDefault(); setSplit(next); }
  };
  const hasAux = slotOpen || reviewOpen;
  // Manager sessions get a workspace column on the desktop even without a side-pane slot: it hosts the
  // view switcher (Overview/Terminal) and the Overview panel itself, so the terminal stays mounted beside it.
  const switcherColumn = !compact && hasChildSessions && !overviewAway;
  // The switcher's slots: manager sessions switch between Overview and Terminal, the side-pane slots follow.
  const tabs: WorkspaceTab[] = [
    ...(hasChildSessions && !overviewAway ? (['overview', 'terminal'] as const) : compact ? (['terminal'] as const) : []),
    ...(slotOffered ? (['preview'] as const) : []),
    ...(reviewOpen ? (['review'] as const) : []),
  ];
  // The desktop aux column never lists Terminal: the terminal is already the centre pane.
  const auxTabs = tabs.filter(tab => tab !== 'terminal');
  const tabLabel = (tab: WorkspaceTab) => tab === 'terminal' ? 'Terminal' : tab === 'overview' ? 'Overview' : tab === 'preview' ? (attentionShown || !showPreview ? 'Waiting' : 'Preview') : 'PR review';
  /** Only in a narrow window: beside the terminal nothing is covered. */
  const tabMark: { count?: number; words: string } | null = !slotOffered || view === 'preview' ? null : attentionShown || !showPreview ? { count: 1, words: '1 waiting' } : previewNew ? { words: 'New preview' } : null;
  const choose = (tab: WorkspaceTab) => {
    // While the item of a link still loads, choosing another view means it is only offered there; the Overview waits for it.
    if (openAttentionId && !childItem) onOpenAttentionFront?.(tab !== 'terminal' && tab !== 'review');
    else if (tab === 'preview' && !slotOpen) selectChildItem();
    setChosen(true); setAuxTab(tab); setCompactTab(tab); setHalfView(tab); if (compact && !isDesktop && (tab === 'preview' || tab === 'review')) onMobileTab(tab);
  };
  const tabKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); const index = Math.max(0, tabs.indexOf(view as WorkspaceTab));
      const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[tabs.length - 1] : tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      choose(next); (event.currentTarget.querySelector(`[data-preview-tab="${next}"]`) as HTMLButtonElement | null)?.focus();
    }
  };
  const fileTabKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      if (buttons.length === 0) return;
      const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
      let nextIndex: number;
      if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = buttons.length - 1;
      else if (event.key === 'ArrowRight') nextIndex = (Math.max(0, currentIndex) + 1) % buttons.length;
      else nextIndex = (Math.max(0, currentIndex) - 1 + buttons.length) % buttons.length;
      buttons[nextIndex]?.focus();
      buttons[nextIndex]?.click();
    }
  };
  // One selector for the slot on every layout: the session's own waiting item first, then the opened child item, then the
  // open preview's files. Leaving the own item for a file is a hide of that item, so the next item (a different key) is shown again.
  const slotFiles = showPreview ? files : [];
  const selectFileEntry = (fileName: string) => { if (childItem) onOpenAttentionFront?.(false); if (attention?.shown) attention.onHide(false); handleSelectFile(fileName); };
  const selectOwnItem = () => { if (childItem) onOpenAttentionFront?.(false); attention?.onShow(); };
  const selectChildItem = () => { if (childItem && !openAttentionId) onOpenAttentionChange?.(childItem.eventId); else onOpenAttentionFront?.(true); };
  const entryCount = slotFiles.length + (attention ? 1 : 0) + (childItem ? 1 : 0);
  const selectorName = attention || childItem ? 'Side pane view' : 'Preview file';
  const attentionLabel = <><span aria-hidden="true" className="session-attention-dot" />Waiting for you</>;
  const childName = childItem ? childItemName(childItem) : '';
  const childLabel = <><span aria-hidden="true" className="session-attention-dot" />{childName}</>;
  const viewSelector = (
    entryCount < 2 ? (
      childItem ? <span className="session-preview-filename" title={childName}>{childLabel}</span>
      : attention && slotFiles.length === 0 ? <span className="session-preview-filename">{attentionLabel}</span>
      : selectedFile ? <span className="session-preview-filename" title={selectedFile.fileName}>{selectedFile.fileName}</span> : null
    ) : entryCount <= 5 ? (
      <div role="tablist" aria-label={selectorName} className="session-preview-file-tablist" onKeyDown={fileTabKeys}>
        {attention && <button key="attention" role="tab" aria-selected={ownShown} title="Waiting for you" tabIndex={ownShown ? 0 : -1} onClick={selectOwnItem} className={`session-preview-file-tab ${ownShown ? 'is-selected' : ''}`}>{attentionLabel}</button>}
        {childItem && <button key="child-attention" role="tab" aria-selected={childShown} title={childName} tabIndex={childShown ? 0 : -1} onClick={selectChildItem} className={`session-preview-file-tab ${childShown ? 'is-selected' : ''}`}>{childLabel}</button>}
        {slotFiles.map(file => (
          <button
            key={file.id}
            role="tab"
            aria-selected={!attentionShown && file.fileName === effectiveFileName}
            title={file.fileName}
            tabIndex={!attentionShown && file.fileName === effectiveFileName ? 0 : -1}
            onClick={() => selectFileEntry(file.fileName)}
            className={`session-preview-file-tab ${!attentionShown && file.fileName === effectiveFileName ? 'is-selected' : ''}`}
          >
            {file.fileName}
          </button>
        ))}
      </div>
    ) : (
      <select
        aria-label={selectorName}
        className="session-preview-file-select"
        value={childShown ? CHILD_ITEM_OPTION : ownShown ? '' : effectiveFileName ?? ''}
        onChange={e => { if (e.target.value === '') selectOwnItem(); else if (e.target.value === CHILD_ITEM_OPTION) selectChildItem(); else selectFileEntry(e.target.value); }}
      >
        {attention && <option value="">Waiting for you</option>}
        {childItem && <option value={CHILD_ITEM_OPTION}>{childName}</option>}
        {slotFiles.map(file => <option key={file.id} value={file.fileName}>{file.fileName}</option>)}
      </select>
    )
  );
  const closeOverview = onCloseOverview && view === 'overview' && <button type="button" className="btn-ghost session-preview-icon" aria-label="Close Overview" title="Close Overview" onClick={onCloseOverview}>
    <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 5l14 14M19 5 5 19" /></svg>
  </button>;
  const overviewMounted = !!session && (view === 'overview' || (hasChildSessions && !!childItem));
  const overview = session && <SessionOverview agentPart={agentPart} session={session} sessions={sessions} activityBySession={activityBySession} openAttentionBySession={openAttentionBySession} snapshot={boardSnapshot ?? undefined} idleSince={idleSince} onHandoff={onHandoff} childAttention={childActions ? { items: childAttentionItems, sessionPrompts, onOpen: openChildItem, onOpenSession: childActions.onOpenSession } : undefined} notice={childNotice?.sessionKey === sessionKey ? childNotice : null} />;
  const tabbed = compact || reviewOpen;
  const terminalVisible = !activeExpanded && (!hasAux || !compact || view === 'terminal' || view === 'overview');
  const reviewVisible = reviewOpen && view === 'review';
  // Both load after the first terminal: the review, and what makes a page of Markdown.
  const markdown = previewVisible && selectedFile?.kind === 'markdown';
  const later = useManagement(!!reviewOpen || markdown), noMarkdown = markdown && !later.parts, PullRequestReview = later.parts?.PullRequestReview;
  return <div ref={mainRef} className="session-workspace" onKeyDown={event => {
    if (activeExpanded && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); setExpanded(false); }
  }}>
    {(hasAux || hasChildSessions) && compact && isDesktop && !activeExpanded && <div role="tablist" aria-label="Session view" onKeyDown={tabKeys} className="session-preview-tabs">
      {tabs.map(tab => { const mark = tab === 'preview' ? tabMark : null; return <button key={tab} id={own(`compact-${tab}-tab`)} aria-describedby={mark ? own('compact-tab-mark') : undefined} data-preview-tab={tab} role="tab" aria-selected={view === tab} aria-controls={own(`session-${tab}-panel`)} tabIndex={view === tab ? 0 : -1} onClick={() => choose(tab)} className={`mobile-tab ${view === tab ? 'mobile-tab-active' : ''}`}>{tabLabel(tab)}{mark && <TabMark count={mark.count} />}</button>; })}
      {tabMark && <TabWords id={own('compact-tab-mark')} words={tabMark.words} />}
    </div>}
    <div className="session-workspace-panes">
      <div id={own("session-terminal-panel")} role={compact && (hasAux || hasChildSessions) ? 'tabpanel' : undefined} aria-label="Terminal" hidden={!terminalVisible} className="session-terminal-pane" style={{ position: 'relative', ...((hasAux || switcherColumn) && !compact && !activeExpanded ? { flex: `0 0 calc((100% - 8px) * ${actualRatio / 100})` } : {}) }}>
        {children}
        {/* Compact layouts cover the still-mounted terminal with the Overview; on a desktop the Overview has its own column beside it.
            Behind an opened child item the Overview stays mounted, so its open rows are as they were when the pane closes. */}
        {compact && overviewMounted && <div id={own("session-overview-panel")} role="tabpanel" aria-label="Overview" tabIndex={-1} style={{ position: 'absolute', inset: 0, zIndex: 5, display: view === 'overview' ? 'flex' : 'none', background: 'var(--bg-base)' }}>
          {overview}
        </div>}
      </div>
      {(hasAux || switcherColumn) && !compact && !activeExpanded && <div role="separator" aria-label="Resize terminal and preview" aria-orientation="vertical" aria-valuemin={Number(min.toFixed(1))} aria-valuemax={Number(max.toFixed(1))} aria-valuenow={Number(actualRatio.toFixed(1))} tabIndex={0} className="session-preview-separator" onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} onKeyDown={keyDown} onDoubleClick={() => setSplit(50)} />}
      {(hasAux || attention || mountedChildItems.length > 0 || switcherColumn) && <div className="session-aux-pane" hidden={(!hasAux && !switcherColumn) || (compact && (view === 'terminal' || view === 'overview'))}>
      {!compact && auxTabs.length > 1 && <div className="session-aux-head"><div role="tablist" aria-label="Auxiliary view" onKeyDown={tabKeys} className="session-preview-tabs">{auxTabs.map(tab => <button key={tab} data-preview-tab={tab} role="tab" aria-selected={view === tab} aria-controls={own(`session-${tab}-panel`)} tabIndex={view === tab ? 0 : -1} onClick={() => choose(tab)} className={`mobile-tab ${view === tab ? 'mobile-tab-active' : ''}`}>{tabLabel(tab)}</button>)}</div>{closeOverview}</div>}
      {!compact && auxTabs.length === 1 && auxTabs[0] === 'overview' && <div className="session-aux-head"><div className="session-preview-tabs session-aux-name">Overview</div>{closeOverview}</div>}
      {(slotOpen || attention || mountedChildItems.length > 0) && <section id={own("session-preview-panel")} role={!slotOpen ? undefined : tabbed ? 'tabpanel' : attentionShown ? undefined : 'region'} aria-label={!slotOpen ? undefined : attentionShown ? (tabbed ? 'Waiting' : undefined) : 'Session preview'} hidden={!slotOpen || view !== 'preview'} className="session-preview-pane">
        <div className="session-preview-toolbar">
          {viewSelector}
          {attentionShown ? <button type="button" className="btn-ghost session-preview-icon" aria-label="Close waiting" title="Close waiting" onClick={() => childShown ? closeChildItem() : attention?.onHide(true)}>
            <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 5l14 14M19 5 5 19" /></svg>
          </button> : <>
          <span className="session-preview-auto" role="img" aria-label="Auto-refresh enabled" title="Auto-refresh enabled" />
          <button type="button" className="btn-ghost session-preview-icon" aria-label={activeExpanded ? "Collapse preview" : "Expand preview"} title={activeExpanded ? "Collapse preview" : "Expand preview"} onClick={() => setExpanded(value => !value)}>
            <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              {activeExpanded ? <path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5M9 9 4 4m11 5 5-5M9 15l-5 5m11-5 5 5" /> : <path d="M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5M4 4l5 5m11-5-5 5M4 20l5-5m11 5-5-5" />}
            </svg>
          </button>
          <button type="button" className="btn-ghost session-preview-icon" aria-label="Refresh preview" title="Refresh preview" onClick={refresh}>
            <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M20 7v5h-5" /><path d="M20 12a8 8 0 1 0-2.3 5.7" /></svg>
          </button>
          <button type="button" className="btn-ghost session-preview-icon" aria-label="Close preview" title="Close preview" onClick={onClose}>
            <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 5l14 14M19 5 5 19" /></svg>
          </button>
          </>}
        </div>
        {showPreview && !attentionShown && state.kind === 'ready' && state.newer !== undefined && <div className="session-preview-toolbar" role="status">
          <span className="session-preview-filename">New version, {previewSize(state.newer)}.</span>
          <button type="button" className="btn-ghost" style={{ minWidth: 44, minHeight: 44 }} onClick={load}>Load</button>
          <button type="button" className="btn-ghost session-preview-icon" aria-label="Keep this version" title="Keep this version" onClick={putAway}>
            <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 5l14 14M19 5 5 19" /></svg>
          </button>
        </div>}
        {/* The item body stays mounted, hidden, while its item exists, so a reply draft or half-filled answer survives a peek at a file. It is keyed by the item: nothing typed for one item can reach another. */}
        {attention && <div key={inboxItemKey(attention.entry)} hidden={!ownShown} role={ownShown ? 'region' : undefined} aria-label={ownShown ? 'Waiting for you' : undefined} className="session-preview-content attention-pane p-3" style={{ overflowY: 'auto' }} onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); attention.onHide(true); } }}>
          <div className="min-w-0 space-y-2">
            <InboxItemBody entry={attention.entry} onOpenSession={() => {}} onDismiss={attention.onDismiss} onReply={attention.onReply} onAnswer={attention.onAnswer} onDraft={attention.onDraft} hideOpenSession />
          </div>
        </div>}
        {childActions && mountedChildItems.map(item => {
          const shown = childShown && item === childItem;
          return <div key={inboxItemKey(item.entry)} data-child-item={item.eventId} tabIndex={-1} hidden={!shown} role={shown ? 'region' : undefined} aria-label={shown ? `Request from ${childItemName(item)}` : undefined} className="session-preview-content attention-pane p-3" style={{ overflowY: 'auto', outline: 'none' }} onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); closeChildItem(); } }}>
            <div className="min-w-0 space-y-2">
              <InboxItemBody entry={item.entry} {...childActions} onDraft={onChildDraft} initiallyExpanded />
            </div>
          </div>;
        })}
        {showPreview && !attentionShown && <div className="session-preview-content">
          {state.kind === 'ready' && scroll.display && noMarkdown ? <div className="session-preview-message"><StillLoading failed={later.failed} again={later.again} /></div> : state.kind === 'ready' && scroll.display ? (() => {
            const docId = scroll.display.documentId;
            const html = scroll.display.html;
            const bundledPage = selectedFile?.bundled ? selectedFile.fileName : undefined;
            const srcDoc = selectedFile?.kind === 'markdown' && later.parts
              ? later.parts.markdownPreviewDocument(html, selectedFile.fileName, docId, fileNames, bundledPage)
              : previewDocument(html, docId, fileNames, bundledPage);
            return <><iframe ref={scroll.iframeRef} key={scroll.display.key} title={`Preview: ${selectedFile?.fileName ?? ''}`} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={srcDoc} />{state.updating && <span className="session-preview-updating">Updating preview…</span>}</>;
          })() : state.kind === 'large' ? <div className="session-preview-message" role="status"><span>This page is {previewSize(state.bytes)}.</span><button type="button" className="btn-ghost" onClick={load}>Load</button></div>
          : <div className="session-preview-message" role="status"><span>{state.kind === 'loading' || state.kind === 'ready' ? 'Loading preview…' : state.kind === 'offline' ? offlineNotice || 'Reconnect to load preview' : state.kind === 'unregistered' ? 'No preview registered' : state.kind === 'unavailable' ? nameComputer(previewErrorMessage(state.reason, selectedFile?.fileName ?? ''), computerName) : selectedFile ? nameComputer(previewErrorMessage('unavailable', selectedFile.fileName), computerName) : 'Preview unavailable'}</span>{state.kind !== 'loading' && state.kind !== 'ready' && state.kind !== 'unregistered' && <button type="button" className="btn-ghost" onClick={refresh}>Retry</button>}</div>}
          {scroll.linkPrompt && <div ref={focusLinkPrompt} tabIndex={-1} className="session-preview-link-prompt" role="dialog" aria-label="Open external link" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); scroll.dismissLink(); } }}><div className="session-preview-link-scroll" tabIndex={0} role="group" aria-label="Destination URL"><span className="session-preview-link-host" title={scroll.linkPrompt}>{scroll.linkPrompt}</span></div><div className="session-preview-link-actions"><span>Open in a new tab?</span><button type="button" className="btn-ghost" onClick={scroll.confirmLink}>Open</button><button type="button" className="btn-ghost" onClick={scroll.dismissLink}>Cancel</button></div></div>}
          {activeExpanded && session && <PreviewConversation session={session} activity={activity} open={conversationOpen} onOpen={() => setConversationOpen(true)} onClose={() => setConversationOpen(false)} conversation={conversation.error ? { ...conversation, error: nameComputer(conversation.error, computerName) } : conversation} />}
          {dragging && <div className="session-preview-drag-shield" />}
        </div>}
      </section>}
      {switcherColumn && overviewMounted && <div id={own("session-overview-panel")} role="tabpanel" aria-label="Overview" tabIndex={-1} style={{ flex: 1, minHeight: 0, display: view === 'overview' ? 'flex' : 'none' }}>
        {overview}
      </div>}
      {reviewOpen && !PullRequestReview && <section id={own("session-review-panel")} role="tabpanel" aria-label="PR review" hidden={!reviewVisible} className="session-review-pane"><div className="session-preview-message"><StillLoading failed={later.failed} again={later.again} close={onCloseReview} /></div></section>}
      {reviewOpen && PullRequestReview && <PullRequestReview session={session} computerName={computerName} client={client} userId={userId} visible={reviewVisible} readable={readable} securityGeneration={securityGeneration} sendCommand={sendCommand} subscribeAuthority={subscribeAuthority} onClose={onCloseReview} expanded={activeExpanded} onExpand={() => setExpanded(value => !value)} />}
      </div>}
    </div>
  </div>;
}
