import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { MobileControlBarHandle } from "@/components/MobileControlBar";
import { inboxItemKey, isWithParent, useKeptDrafts, type InboxEntry } from "@/components/SessionInbox";
import { childSessionsOf } from "@/components/SessionOverview";
import type { TerminalHandle } from "@/components/Terminal";
import type { usePreviewDismissal } from "@/hooks/usePreviewDismissal";
import { parsePullRequestUrl } from "@/lib/pull-request-url";
import { isPreviewDescriptor } from "@/lib/session-preview";
import { getSessionRelaunchLabel } from "@/lib/session-relaunch";
import { useTerminalKeys } from "@/hooks/useTerminalKeys";
import { childrenWant, type OverviewAway, type OverviewOffer } from "@/lib/overview-away";
import type { Session } from "@/types";

export type SideTab = "sessions" | "terminal" | "overview" | "preview" | "review";

export function reviewIdentityFor(session: Session | null | undefined): string {
  return session && parsePullRequestUrl(session.pullRequestUrl) ? JSON.stringify([session.bridgeId, session.id, session.pullRequestUrl, session.pullRequestReviewGeneration]) : "";
}

/** What one open agent keeps: its phone tab, the opened child item and its terminal. */
export function useSideState() {
  /** Child attention item opened in the manager's side pane; mirrored to `?attention=` URL state. `front` is false while the owner looks at the manager's own item or a file. */
  const [openAttention, setOpenAttention] = useState<{ id: string; front: boolean } | null>(null);
  const openAttentionId = openAttention?.id ?? null;
  const [{ state: openAttentionPane, itemId: paneItemId }, setPane] = useState<{ state: "shown" | "behind" | null; itemId: string | null }>({ state: null, itemId: null });
  const setOpenAttentionPane = useCallback((state: "shown" | "behind" | null, itemId: string | null) => setPane({ state, itemId }), []);
  const [mobileTab, setMobileTab] = useState<SideTab>("sessions");
  const terminalRef = useRef<TerminalHandle>(null);
  const mobileControlRef = useRef<MobileControlBarHandle>(null);
  /** The field that had the keyboard last in here. */
  const keyboardAt = useRef<HTMLElement | null>(null);
  /** The terminal and what stands beside it. */
  const workspaceFocusRef = useRef<HTMLDivElement>(null);

  const scheduleTerminalRenderAdjustment = useCallback(() => {
    const refit = () => terminalRef.current?.refit();
    const frame = window.requestAnimationFrame(refit);
    const timers = [
      window.setTimeout(refit, 80),
      window.setTimeout(refit, 250),
    ];

    return () => {
      window.cancelAnimationFrame(frame);
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, []);

  return { openAttention, setOpenAttention, openAttentionId, openAttentionPane, paneItemId, setOpenAttentionPane, mobileTab, setMobileTab, terminalRef, mobileControlRef, workspaceFocusRef, keyboardAt, scheduleTerminalRenderAdjustment };
}

/** What stands beside the terminal of one open agent: the waiting item, the preview, the review and, on a phone, which of them is on screen. */
export function useSide({ side, sessionId, session, sessions, inbox, inboxRef, inboxOpen, isDesktop, describeClosed, previewDismissal, askedBelow = false, overviewClosed = false, setOverviewClosed }: {
  side: ReturnType<typeof useSideState>;
  /** Known before `session`: a new agent is chosen before it is in the list. */
  sessionId: string | null; session: Session | null; sessions: Session[]; inbox: InboxEntry[]; inboxRef: RefObject<InboxEntry[]>;
  inboxOpen: boolean; isDesktop: boolean; describeClosed: (entry: InboxEntry) => InboxEntry | null;
  /** One for the page: it writes all closed previews at once. */
  previewDismissal: ReturnType<typeof usePreviewDismissal>;
  /** What waits is shown below the terminal, not in the pane beside it. */
  askedBelow?: boolean;
  /** The person closed the Overview beside the terminal, on this device and for all managers. */
  overviewClosed?: boolean; setOverviewClosed?: (closed: boolean) => void;
}) {
  const { openAttentionPane, setOpenAttention, setMobileTab, terminalRef, workspaceFocusRef, scheduleTerminalRenderAdjustment } = side;
  const { isDismissed, setPreviewDismissed } = previewDismissal;
  const selectedWaitingEntry = session && !askedBelow ? inbox.find(e => e.session.id === session.id && !isWithParent(e.notice)) ?? null : null;
  // The pane shows one item: a closed one with typed text stays in it before the next item takes the place.
  const { kept: keptWaiting, onDraft: onWaitingDraft } = useKeptDrafts(selectedWaitingEntry ? [selectedWaitingEntry] : [], describeClosed);
  const paneEntry = keptWaiting.find(entry => entry.session.id === session?.id && entry.session.bridgeId === session.bridgeId) ?? selectedWaitingEntry;
  // A preview is shown unless the owner closed this exact revision; a new or changed preview shows again.
  const selectedPreviewKey = session ? `${session.bridgeId}:${session.id}` : "";
  const selectedPreviewDescriptor = session?.preview && isPreviewDescriptor(session.preview) ? session.preview : null;
  const previewOpen = !!selectedPreviewDescriptor && !isDismissed(selectedPreviewKey, selectedPreviewDescriptor);
  const reviewIdentity = reviewIdentityFor(session);
  const [reviewChoice, setReviewChoice] = useState<{ identity: string; activation: number }>({ identity: "", activation: 0 });
  const reviewOpen = !!reviewIdentity && reviewChoice.identity === reviewIdentity;
  const setOpenAttentionFront = useCallback((front: boolean) => setOpenAttention(current => current && current.front !== front ? { ...current, front } : current), []);
  const openReview = useCallback(() => { if (!reviewIdentity) return; if (openAttentionPane === null) setOpenAttentionFront(false); setReviewChoice(previous => ({ identity: reviewIdentity, activation: previous.activation + 1 })); setMobileTab("review"); }, [reviewIdentity, openAttentionPane, setOpenAttentionFront]);
  // The waiting item of the selected session is shown in the side pane unless the owner hid exactly that item.
  // The marker carries the item key, so a new item is shown again, also when it waits behind a closed one with typed text; selecting a session clears it.
  const [attentionHidden, setAttentionHidden] = useState<string | null>(null);
  const [sessionActivation, setSessionActivation] = useState(0);
  const attentionMarker = session && paneEntry ? `${session.bridgeId}:${session.id}|${inboxItemKey(paneEntry)}${paneEntry.closed && selectedWaitingEntry ? `|${inboxItemKey(selectedWaitingEntry)}` : ""}` : null;
  const attentionShown = attentionMarker !== null && !inboxOpen && attentionHidden !== attentionMarker;
  // The phone's preview tab is the one side-pane tab: it exists for an open preview, a shown item or an opened child item. When the view behind
  // the selected tab goes away, SessionWorkspace asks for the fallback tab through onMobileTab; nothing here second-guesses it.
  const sidePaneOpen = previewOpen || attentionShown || openAttentionPane !== null;
  // The Overview tab exists while the selected session manages children; it shows the same manager view the desktop does.
  const selectedHasChildren = useMemo(() => !!session && childSessionsOf(session, sessions).length > 0, [session, sessions]);
  const moveFocusAfterHideRef = useRef(false);
  /** Counts how often the person asked for the waiting item. Only that brings it in front of a terminal; one that arrives by itself never does. */
  const [attentionActivation, setAttentionActivation] = useState(0);
  const showAttention = useCallback(() => { setAttentionHidden(null); setAttentionActivation(count => count + 1); setMobileTab(current => current === "sessions" ? current : "preview"); }, [setMobileTab]);
  const hideAttention = useCallback((moveFocus: boolean) => {
    if (!attentionMarker) return;
    moveFocusAfterHideRef.current = moveFocus;
    setAttentionHidden(attentionMarker);
  }, [attentionMarker]);
  // After Close or Escape focus goes to the terminal when it is on screen beside a desktop pane. Otherwise (a phone, or a
  // compact pane that fell back to the preview) it goes to the tab that is now selected: focusing a hidden terminal does
  // nothing, and on a phone it would raise the keyboard. The tab may only be selected one render later, so this waits for it.
  useEffect(() => {
    if (!moveFocusAfterHideRef.current) return;
    // On a phone the tabs stand above the workspace.
    const own = isDesktop ? workspaceFocusRef.current : document;
    const terminalPanel = own?.querySelector<HTMLElement>(".session-terminal-pane");
    if (isDesktop && terminalPanel && !terminalPanel.hidden) { moveFocusAfterHideRef.current = false; terminalRef.current?.focus(); return; }
    const tab = own?.querySelector<HTMLElement>(`[role="tablist"][aria-label="${isDesktop ? "Session view" : "Workspace navigation"}"] [role="tab"][aria-selected="true"]`);
    if (tab) { moveFocusAfterHideRef.current = false; tab.focus(); }
  });
  const closeReview = useCallback(() => {
    setReviewChoice(previous => ({ ...previous, identity: "" }));
    requestAnimationFrame(() => {
      // The button of this side. On today's page it may also stand outside of it.
      const seen = (root: ParentNode | null, name: string) => Array.from(root?.querySelectorAll<HTMLButtonElement>(`[aria-label="${name}"]`) ?? []).find(element => element.getClientRects().length && (root !== document || !element.closest("[data-side]")));
      (seen(workspaceFocusRef.current, "Review pull request") ?? seen(workspaceFocusRef.current, "Pull request") ?? seen(workspaceFocusRef.current, "PR review") ?? seen(document, "Review pull request"))?.focus();
    });
  }, [workspaceFocusRef]);
  useEffect(() => { setReviewChoice(previous => previous.identity && previous.identity !== reviewIdentity ? { ...previous, identity: "" } : previous); }, [reviewIdentity]);
  // A preview that arrives changes no tab: its tab has a mark until somebody looks at it.
  const previewMark = selectedPreviewDescriptor ? `${selectedPreviewKey}|${selectedPreviewDescriptor.id}` : "";
  const [previewSeen, setPreviewSeen] = useState("");
  const previewNew = previewOpen && previewSeen !== previewMark;
  const onPreviewSeen = useCallback(() => setPreviewSeen(previewMark), [previewMark]);
  const [previewActivation, setPreviewActivation] = useState(0);
  /** For an agent that is only about to stand here. */
  const showPreviewOf = useCallback((agent: Session) => {
    if (agent.preview && isPreviewDescriptor(agent.preview)) setPreviewDismissed(`${agent.bridgeId}:${agent.id}`, agent.preview, false);
    setMobileTab("preview"); setPreviewActivation(count => count + 1);
  }, [setPreviewDismissed, setMobileTab]);
  const setPreviewOpen = useCallback((open: boolean) => {
    if (!selectedPreviewDescriptor) return;
    setPreviewDismissed(selectedPreviewKey, selectedPreviewDescriptor, !open);
    if (open) { setMobileTab(current => current === "sessions" ? current : "preview"); setPreviewActivation(count => count + 1); }
  }, [selectedPreviewDescriptor, selectedPreviewKey, setPreviewDismissed]);
  const refitTerminal = useCallback(() => { terminalRef.current?.refit(); }, []);
  const sessionRelaunchLabel = session && !session.loopId
    ? getSessionRelaunchLabel(session.status)
    : null;

  useEffect(() => {
    if (!sessionId) return undefined;
    return scheduleTerminalRenderAdjustment();
  }, [sessionId, scheduleTerminalRenderAdjustment]);

  const [copySheetText, setCopySheetText] = useState<string | null>(null);
  useEffect(() => { setCopySheetText(null); }, [sessionId]);
  const handleMobilePaste = useCallback((text: string) => terminalRef.current?.paste(text), []);
  const hostPasteAvailable = session?.shellType === "claude" || session?.shellType === "zai";
  const handleHostPaste = useCallback(() => terminalRef.current?.sendInput("\x16"), []);
  const handleMobileSelectText = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
    setCopySheetText(terminalRef.current?.getText({ maxLines: 2000 }) ?? "");
  }, []);
  const handleCopySheetClose = useCallback(() => setCopySheetText(null), []);

  // On a phone with the map, lines and tabs come and go only while the terminal does not have the keyboard: its size stays while somebody types.
  const { typing, release } = useTerminalKeys(workspaceFocusRef, askedBelow && !isDesktop);

  const clearHiddenAttention = useCallback(() => { setSessionActivation(count => count + 1); setAttentionHidden(null); }, []);
  /** Opens the side for another agent, or for none. */
  const enter = useCallback((id: string | null) => {
    setOpenAttention(null);
    clearHiddenAttention();
    if (id) {
      const session = sessions.find(item => item.id === id);
      const key = session ? `${session.bridgeId}:${session.id}` : "";
      // Entering a session lands on its side pane when there is something in it: the waiting item first, else an open preview.
      const waiting = !askedBelow && inboxRef.current.some(entry => entry.session.id === id && !isWithParent(entry.notice));
      const previewShown = !!session?.preview && isPreviewDescriptor(session.preview) && !isDismissed(key, session.preview);
      setMobileTab(waiting || previewShown ? "preview" : "terminal");
    }
  }, [sessions, isDismissed, inboxRef, askedBelow, setOpenAttention, setMobileTab, clearHiddenAttention]);
  const startReview = useCallback((identity: string) => {
    setReviewChoice(previous => ({ identity, activation: previous.activation + 1 }));
    setMobileTab("review");
  }, [setMobileTab]);
  const focusAfterMove = useCallback(() => { moveFocusAfterHideRef.current = true; }, []);
  /** Set while the closed Overview could stand beside the terminal: the header then offers it. */
  const [overviewAway, setOverviewAway] = useState<OverviewAway | null>(null), [overviewActivation, setOverviewActivation] = useState(0);
  const closeOverview = useCallback(() => { setOverviewClosed?.(true); focusAfterMove(); }, [setOverviewClosed, focusAfterMove]);
  const overviewOffer: OverviewOffer | null = overviewAway && session && {
    ...overviewAway, ...childrenWant(session, sessions, inbox), onOpen: () => { setOverviewClosed?.(false); setOverviewActivation(count => count + 1); } };

  return { selectedWaitingEntry, paneEntry, onWaitingDraft, selectedPreviewDescriptor, previewOpen, setPreviewOpen, previewActivation, showPreviewOf, reviewIdentity, reviewOpen, reviewActivation: reviewChoice.activation, setOpenAttentionFront, openReview, closeReview, startReview,
    sessionActivation, attentionMarker, attentionShown, showAttention, hideAttention, clearHiddenAttention, enter, sidePaneOpen, selectedHasChildren, focusAfterMove, overviewClosed, closeOverview, overviewOffer, overviewActivation, setOverviewAway, attentionActivation, previewNew, onPreviewSeen, typing, releaseTyping: release, refitTerminal, sessionRelaunchLabel,
    copySheetText, handleMobilePaste, hostPasteAvailable, handleHostPaste, handleMobileSelectText, handleCopySheetClose };
}
