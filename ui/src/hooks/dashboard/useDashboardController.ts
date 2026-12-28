import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MessageClient } from "@/lib/message-client";
import type { SecurityCommand, SecurityCommandResults } from "@security/protocol";
import type { WorkspaceComputer } from "@/lib/pq/workspace-dashboard";
import type { WorkspaceSnapshot } from "../../../../bridge/src/workspace/pq/ledger-core";
import { ConnectionStatus } from "@/hooks/useCentrifugo";
import { CreateSessionOptions, useSessions } from "@/hooks/useSessions";
import { Session, ShellType } from "@/types";
import { SessionDefaults } from "@/components/NewSessionModal";
import { TerminalTransportApi } from "@/lib/direct-transport/contract";
import { attentionLinkTarget, parseAttentionDeepLink } from "@/components/child-attention";
import { followVisibleArea } from "@/lib/visible-area";
import { isPreviewDescriptor } from "@/lib/session-preview";
import { isWithParent } from "@/components/SessionInbox";
import { reviewIdentityFor, useSideState } from "@/hooks/dashboard/useSide";
import { useOpenAgent } from "@/hooks/dashboard/useOpenAgent";
import { sessionLineage } from "@/lib/session-lineage";
import { supportsNestedSessionsAndProjectMoves, useBridgeUpdates } from "@/hooks/useBridgeUpdates";
import { type HomeProject, useProjectDirectory } from "@/hooks/useProjectDirectory";
import { type ProjectBoardControls, useProjectGroups } from "@/hooks/dashboard/useProjectGroups";
import { type SessionActivity, useAllSessionEvents } from "@/hooks/useAllSessionEvents";
import { acts } from "@/lib/person";
import { keptMark, type MapView } from "@/hooks/dashboard/useMapView";
import { useAttentionActions } from "@/hooks/dashboard/useAttentionActions";
import { useBridgeRpc } from "@/hooks/useBridgeRpc";
import { useComputerList, useComputers, useOfflineComputers, useReachability } from "@/hooks/dashboard/useComputers";
import { useHookInstall } from "@/hooks/dashboard/useHookInstall";
import { useHostReadings } from "@/hooks/dashboard/useHostReadings";
import { usePersistentState } from "@/lib/use-persistent-state";
import { usePreviewDismissal } from "@/hooks/usePreviewDismissal";
import { useSessionClipboard } from "@/hooks/useSessionClipboard";

export interface DashboardProps {
  client: MessageClient | null;
  connectionStatus: ConnectionStatus;
  connectionError: string | null;
  userId: string;
  token: string;
  centrifugoUrl: string;
  /** One HybridTerminalTransport per live Centrifugo connection; consumed by
   *  useTerminal once the terminal component is wired to it. */
  transport: TerminalTransportApi | null;
  onDisconnect: () => void;
  localMode?: boolean;
  workspaceComputers?: readonly WorkspaceComputer[];
  onConnectWorkspaceBridge?: (bridgeId: string) => void;
  /** Dials a lost computer sooner than it would be. */
  onHurryComputer?: (bridgeId: string) => void;
  /** Verified signed roster and this installation's endpoint id, for the workspace Security map. */
  workspaceRoster?: WorkspaceSnapshot;
  workspaceEndpointId?: string;
  workspaceDeviceActions?: ReactNode;
  /** A line below the header. */
  notice?: ReactNode;
  /**
   * Set only by the account (passkey ledger) dashboard: the signed-in accountId. Solo (userId "solo") and local ("local") leave it
   * unset, so their Security panel keeps the invitation flow.
   */
  accountId?: string | null;
}
/** ISO timestamp at which each session's activity became idle; cleared when it is not idle or leaves the activity map. */
export function trackIdleSince(previous: Record<string, string>, activity: ReadonlyMap<string, Pick<SessionActivity, "activity">>): Record<string, string> {
  const next: Record<string, string> = {};
  let changed = false;
  for (const id of Object.keys(previous)) {
    const current = activity.get(id);
    if (current?.activity === "idle") next[id] = previous[id];
    else changed = true;
  }
  for (const [id, current] of activity) {
    if (current.activity !== "idle") continue;
    if (next[id] === undefined) { next[id] = new Date().toISOString(); changed = true; }
    else if (next[id] !== previous[id]) changed = true;
  }
  return changed ? next : previous;
}

/**
 * Everything the page knows and can do, for every view of it: computers, sessions, what waits, the open agent and the dialogs.
 * The effects for the address and for links stay here, once and in their order.
 */
export function useDashboardController({ client, connectionStatus, connectionError, userId, token, centrifugoUrl, transport, onDisconnect, workspaceComputers, onConnectWorkspaceBridge, onHurryComputer, workspaceRoster, workspaceEndpointId, workspaceDeviceActions, notice, localMode = false, accountId = null }: DashboardProps, view?: MapView) {
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  /** For the agent that the address names. */
  const [started] = useState(acts), bring = view?.bring;
  const [usageViewSessionId, setUsageViewSessionId] = useState<string | null>(null);
  const [selectedBoard, setOpenBoard] = useState<HomeProject | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const side = useSideState();
  const { setOpenAttention, openAttentionId, openAttentionPane, mobileTab, setMobileTab, terminalRef, scheduleTerminalRenderAdjustment, workspaceFocusRef } = side;
  /** Deep-linked attention id (plus its session hint) waiting to be opened. Read once so a later URL write cannot drop it. */
  const [pendingAttention, setPendingAttention] = useState<{ attentionId: string; sessionHint: string | null; asked?: number } | null>(() => {
    if (typeof window === "undefined") return null;
    const link = parseAttentionDeepLink(window.location.search);
    return link.attentionId ? { attentionId: link.attentionId, sessionHint: link.sessionId } : null;
  });
  const [showBridges, setShowBridges] = useState(false);
  const [placements, setPlacements] = usePersistentState<Array<[string, string[]]>>(`ftown:projectBridges:${accountId ?? userId}`, []);
  const projectBridges = useMemo(() => new Map(placements), [placements]);
  const [showNewSession, setShowNewSession] = useState(false);
  const [launchTicket, setLaunchTicket] = useState<{ project: HomeProject; ticketId: string } | null>(null);
  const [boardLinkError, setBoardLinkError] = useState("");
  const [sessionDefaults, setSessionDefaults] = useState<SessionDefaults | undefined>(undefined);
  const [showToken, setShowToken] = useState(false);
  const [sessionOrder, setSessionOrder] = usePersistentState<string[]>("ftown:sessionOrder", []);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [showNavigation, setShowNavigation] = useState(false);
  const [showSecurity, setShowSecurity] = useState(false);
  const [showSkills, setShowSkills] = useState(false);
  const [instructionBridge, setInstructionBridge] = useState<string | null>(null);
  const [updateBridgeId, setUpdateBridgeId] = useState<string | null>(null);
  const [modelRoutingBridgeId, setModelRoutingBridgeId] = useState<string | null>(null);
  const [securityBridgeId, setSecurityBridgeId] = useState<string | undefined>(undefined);
  const inboxTriggerRef = useRef<HTMLButtonElement>(null);
  const focusOpenedSessionRef = useRef(false);
  const restoreInboxFocusRef = useRef(false);
  useEffect(() => {
    if (!inboxOpen && restoreInboxFocusRef.current) {
      restoreInboxFocusRef.current = false;
      inboxTriggerRef.current?.focus();
    } else if (!inboxOpen && focusOpenedSessionRef.current) {
      focusOpenedSessionRef.current = false;
      workspaceFocusRef.current?.focus();
    }
  }, [inboxOpen]);
  const rootRef = useRef<HTMLDivElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const navigationRef = useRef<HTMLElement>(null);
  const navigationButtonRef = useRef<HTMLButtonElement>(null);
  const reachability = useReachability(transport);
  const { directlyReachableBridgeIds } = reachability;

  // Resize layout when mobile keyboard opens/closes
  useEffect(() => {
    const seen = window.visualViewport, root = rootRef.current;
    return seen && root ? followVisibleArea(seen, root, () => terminalRef.current?.refit()) : undefined;
  }, []);

  const [isDesktop, setIsDesktop] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    setIsDesktop(mq.matches);
    const handler = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  useEffect(() => {
    if (!showUserMenu) return;
    const handler = (e: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setShowUserMenu(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showUserMenu]);

  // The bridge-RPC transport over `commands:rpc#{userId}` is created ONCE here;
  // session management consumes this shared transport.
  const rpc = useBridgeRpc(client, userId);
  const { bridgeExec } = rpc;
  const sessionClipboard = useSessionClipboard(rpc);
  const { sessions: rawSessions, listing, missingLists, refreshSessions, createSession, stopSession, retrySession, handoffSession, dismissSessionBlock, moveSessionToProject, renameSession, setSessionParent, removeSession } = useSessions(client, userId, rpc,
    !selectedBoard && !inboxOpen && selectedSessionId === usageViewSessionId && (isDesktop || mobileTab !== "sessions") ? usageViewSessionId : null);
  const computers = useComputers({ client, userId, accountId, transport, connectionStatus, workspaceComputers, refreshSessions, reachability });
  const { bridges, activeBridgeIds, securityRuntime, securityGeneration, peerRoutes, peerLastSeen, workspaceById, readyBridges, commandReadyIds, directOnlyCommandIds, connections } = computers;
  const resourcesByBridge = useHostReadings({ client, userId, sendCommand: rpc.sendCommand, wanted: showNewSession || showBridges, readyBridges, connections });
  const updateIds = [...commandReadyIds];
  const projectDirectory = useProjectDirectory(accountId ?? userId, updateIds, rpc.sendCommand, selectedBoard, connections);
  const openBoard = selectedBoard && (projectDirectory.projects.find(p => p.id === selectedBoard.id) ?? selectedBoard);
  useEffect(() => {
    if (openBoard && (openBoard.homeRevision ?? 0) > (selectedBoard?.homeRevision ?? 0)) setOpenBoard(openBoard);
  }, [openBoard, selectedBoard]);
  const ticketProject = launchTicket && (projectDirectory.projects.find(project => project.id === launchTicket.project.id) ?? launchTicket.project);
  const updates = useBridgeUpdates(rpc.sendCommand, updateIds);
  const upgradedBridges = new Set(updateIds.filter(id => supportsNestedSessionsAndProjectMoves(updates.get(id).status?.currentVersion)));

  const { hasBridges, connecting, computerCount, onlineComputers, securityBridges, bridgeIdentities, currentComputerIds } = useComputerList({
    client, accountId, userId, transport, connectionStatus, workspaceComputers, localMode, listing, rawSessions, computers, reachability });
  const executeSecurity = useCallback(<C extends SecurityCommand>(command: C): Promise<SecurityCommandResults[C["type"]]> => {
    if (!client?.executeSecurity) return Promise.reject({ code: "security_setup_required" });
    return client.executeSecurity(command);
  }, [client]);
  const closeNavigation = useCallback((restoreFocus = false) => { setShowNavigation(false); if (restoreFocus) navigationButtonRef.current?.focus(); }, []);
  const openSecurity = useCallback((bridgeId?: string) => { if (showNavigation) closeNavigation(true); setSecurityBridgeId(bridgeId); setShowSecurity(true); }, [showNavigation, closeNavigation]);
  useEffect(() => {
    if (!showNavigation) return;
    const outside = (event: globalThis.PointerEvent) => { if (!navigationRef.current?.contains(event.target as Node) && !navigationButtonRef.current?.contains(event.target as Node)) closeNavigation(true); };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); closeNavigation(true); } };
    document.addEventListener("pointerdown", outside, true); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", escape); };
  }, [showNavigation, closeNavigation]);
  useEffect(() => { if (isDesktop) setShowNavigation(false); }, [isDesktop]);

  const { sessionActivity, lastActivity, markSessionIdle, clearSessionAttention, answerSessionAttention, answerAttentionItem, dismissAttentionItem, refreshSessionAttention } = useAllSessionEvents(client, rawSessions, userId, rpc, directOnlyCommandIds);
  // When each session's activity became idle: stamped from the live activity map
  // (hook events and optimistic interrupts) and kept for the Overview's `idle <n>m`.
  const [idleSince, setIdleSince] = useState<Record<string, string>>({});
  useEffect(() => { setIdleSince(previous => trackIdleSince(previous, sessionActivity)); }, [sessionActivity]);
  useHookInstall(readyBridges, bridgeExec);

  const offlineBridges = useOfflineComputers({ rawSessions, workspaceComputers, computers, reachability });

  const sessions = useMemo(() => {
    const mapped = rawSessions;
    if (sessionOrder.length === 0) return mapped;
    const orderMap = new Map(sessionOrder.map((id, i) => [id, i]));
    return [...mapped].sort((a, b) => {
      const ai = orderMap.get(a.id) ?? Infinity;
      const bi = orderMap.get(b.id) ?? Infinity;
      return ai - bi;
    });
  }, [rawSessions, sessionOrder]);

  const boards: ProjectBoardControls = { projects: projectDirectory.projects, activeProjectId: openBoard?.id,
    homes: updateIds.map(id => ({ id, label: bridgeIdentities.get(id)?.name || id })),
    move: async (project, target) => {
      const next = await projectDirectory.move(project, target);
      setOpenBoard(current => current?.id === project.id ? next : current);
    },
    create: projectDirectory.create, open: project => { setInboxOpen(false); setOpenBoard(project); },
    change: async (project, name) => {
      await projectDirectory.mutate(project, name === null ? "delete_project" : "rename_project", name ?? undefined);
      setOpenBoard(current => current?.id === project.id ? (name ? { ...current, name } : null) : current);
    },
  };
  const changeProjectBridges = (project: string, ids: string[] | undefined) => setPlacements(previous => {
    const next = new Map(previous);
    if (ids === undefined) next.delete(project); else next.set(project, ids);
    return Array.from(next);
  });
  const projectGroups = useProjectGroups({ boards, sessions, onMoveSessionToProject: moveSessionToProject, projectBridges, onProjectBridgesChange: changeProjectBridges,
    projectStorageKey: `ftown:projects:${accountId ?? userId}`, offlineBridges });
  const { hiddenProjects, projectOf } = projectGroups;
  const projectSessions = useMemo(() => {
    const byId = new Map(sessions.map(session => [session.id, session]));
    return sessions.filter(session => {
      const root = sessionLineage(session, byId).chain.at(-1) ?? session;
      return !hiddenProjects.has(projectOf(root));
    });
  }, [sessions, hiddenProjects, projectOf]);
  const lockedComputer = workspaceComputers?.find(computer => computer.needsUnlock);
  const openComputers = workspaceComputers?.filter(computer => computer.path);
  const boardComputer = openBoard && workspaceById?.get(openBoard.bridgeId);
  useEffect(() => {
    if (selectedSessionId && !projectSessions.some(session => session.id === selectedSessionId)) setSelectedSessionId(null);
  }, [projectSessions, selectedSessionId]);
  const { canReply, inbox, inboxRef, waitingCount, openAttentionBySession, jumpIds, describeClosed, replyToInbox, answerInbox, answerChildAttention, dismissChildAttention, replyChildAttention } = useAttentionActions({
    account: accountId ?? userId, sendCommand: rpc.sendCommand, securityRuntime, commandReadyIds, bridges, peerRoutes, bridgeIdentities, sessions, projectSessions, sessionActivity,
    answerSessionAttention, answerAttentionItem, clearSessionAttention, dismissAttentionItem, refreshSessionAttention });
  const openInboxFromNotification = useCallback(() => {
    setOpenBoard(null);
    setInboxOpen(true);
  }, []);
  const previewDismissal = usePreviewDismissal();
  // Stopping a live session and removing any session ask first. A question whose session has ended or left the list goes away.
  const [confirming, setConfirming] = useState<{ action: "stop" | "remove"; sessionId: string } | null>(null);
  const confirmTarget = confirming && sessions.find(row => row.id === confirming.sessionId);
  const confirmLive = confirmTarget?.status === "running" || confirmTarget?.status === "pending";
  const confirmOpen = !!confirmTarget && (confirming.action === "remove" || confirmLive);
  useEffect(() => { if (confirming && !confirmOpen) setConfirming(null); }, [confirming, confirmOpen]);
  const requestStop = useCallback((sessionId: string) => {
    const status = sessions.find(row => row.id === sessionId)?.status;
    if (status === "running" || status === "pending") setConfirming({ action: "stop", sessionId }); else stopSession(sessionId);
  }, [sessions, stopSession]);
  const requestRemove = useCallback((sessionId: string) => setConfirming({ action: "remove", sessionId }), []);
  // Claude's Stop hook does not fire on user interrupt, so a lone ESC leaves the
  // dashboard stuck on "thinking"/"tool_use". Optimistically clear it locally.
  // Cursor reports interrupts via postToolUseFailure, so it needs no heuristic.
  const markInterruptIdle = useCallback((sessionId: string | null, shellType?: ShellType) => {
    if (sessionId && shellType !== "cursor") markSessionIdle(sessionId);
  }, [markSessionIdle]);
  const open = useOpenAgent({ side, selectedSessionId, sessions, inbox, inboxRef, inboxOpen, isDesktop, describeClosed, previewDismissal, askedBelow: !!view?.Face,
    offlineBridges, bridgeIdentities, workspaceById, transport, requestStop, retrySession, markInterruptIdle });
  const { selectedSession, workspacePath, selectedWaitingEntry, setOpenAttentionFront, startReview, clearHiddenAttention, enter, selectedHasChildren, userChoseTab } = open;
  const workspaceStatus = openComputers && (openBoard ? `${bridgeIdentities.get(openBoard.bridgeId)?.name || boardComputer?.label || "Home computer"} · ${boardComputer?.path ?? "Not connected"}`
    : selectedSession ? workspacePath ?? "Not connected"
    : openComputers.length === 1 ? openComputers[0].path : "Workspace");

  const handleReorderSessions = useCallback((orderedIds: string[]) => {
    setSessionOrder(orderedIds);
  }, [setSessionOrder]);

  const handleRemoveSession = useCallback((sessionId: string, onlyIfFinished?: boolean) => {
    // Only let removeSession drop the row optimistically when the owning bridge
    // is online; otherwise the remove_session command is dropped (no command
    // history) and the session genuinely persists, so the row must stay put.
    const ownerBridgeId = rawSessions.find((s) => s.id === sessionId)?.bridgeId;
    const ownerOnline = ownerBridgeId !== undefined && (commandReadyIds.has(ownerBridgeId) || (!accountId && activeBridgeIds.has(ownerBridgeId)));
    removeSession(sessionId, onlyIfFinished, ownerOnline);
    if (selectedSessionId === sessionId) {
      setSelectedSessionId(null);
    }
  }, [removeSession, selectedSessionId, rawSessions, activeBridgeIds, commandReadyIds, accountId]);

  const handleCreateSessionOnBridge = useCallback((bridgeId: string) => {
    setSessionDefaults({ bridgeId });
    setShowNewSession(true);
  }, []);

  const handleSelectSession = useCallback((id: string | null) => {
    setOpenBoard(null);
    setSelectedSessionId(id);
    setInboxOpen(false);
    enter(id);
    if (id) view?.opened(id);
  }, [enter, view?.opened]);

  const handleHandoff = useCallback(async (sessionId: string, input: { shellType?: string; model?: string; name?: string }) => {
    const asked = acts(), created = await handoffSession(sessionId, input);
    if (!bring || bring(created.id, asked)) handleSelectSession(created.id);
    scheduleTerminalRenderAdjustment();
  }, [handoffSession, bring, handleSelectSession, scheduleTerminalRenderAdjustment]);

  const handleReviewPullRequest = useCallback((id: string) => {
    const target = sessions.find(session => session.id === id);
    const identity = reviewIdentityFor(target);
    if (!identity) return;
    handleSelectSession(id);
    startReview(identity);
    requestAnimationFrame(() => workspaceFocusRef.current?.focus());
  }, [sessions, handleSelectSession, startReview]);

  const shownCount = view?.count ?? waitingCount;
  useEffect(() => {
    const base = document.title.replace(/^\((\d+)\)\s+/, "");
    document.title = shownCount > 0 ? `(${shownCount}) ${base}` : base;
    return () => { document.title = document.title.replace(/^\((\d+)\)\s+/, ""); };
  }, [shownCount]);

  const handleCreateSession = useCallback(
    async (prompt: string, options: CreateSessionOptions): Promise<void> => {
      if (ticketProject && options.projectName !== ticketProject.name) throw Error("Choose the ticket’s project to launch this worker.");
      const asked = acts(), created = await createSession(prompt, options);
      if (launchTicket && ticketProject) {
        try {
          const result = await rpc.sendCommand({ type: "mutate_project_board", requestId: crypto.randomUUID(), payload: {
            action: "update_ticket", bridgeId: ticketProject.bridgeId, projectId: ticketProject.id,
            ticketId: launchTicket.ticketId, addSessionId: created.id,
          } });
          if (!result.success) throw Error(result.error);
        } catch {
          setBoardLinkError("Worker created. Its ticket link could not be confirmed. Open the project board to check the linked sessions.");
        }
      }
      if (!bring || bring(created.id, asked)) handleSelectSession(created.id);
      scheduleTerminalRenderAdjustment();
    },
    [createSession, bring, handleSelectSession, scheduleTerminalRenderAdjustment, launchTicket, ticketProject, rpc.sendCommand]
  );

  useEffect(() => {
    if (!pendingAttention) return;
    const target = attentionLinkTarget({ attentionId: pendingAttention.attentionId, sessionHint: pendingAttention.sessionHint, entries: inbox, sessions });
    if (!target) return;
    if (view && !view.bring(target.selectSessionId, pendingAttention.asked ?? started)) { setPendingAttention(null); return; }
    setOpenBoard(null);
    setSelectedSessionId(target.selectSessionId);
    view?.opened(target.selectSessionId);
    clearHiddenAttention();
    setInboxOpen(false);
    // An item that is not loaded yet may belong to a child that is not listed yet either: keep waiting for it.
    const itemLoaded = inbox.some(entry => entry.notice.attentionId === pendingAttention.attentionId);
    setOpenAttention(target.viaParent || !itemLoaded ? { id: pendingAttention.attentionId, front: true } : null);
    if (!window.matchMedia("(min-width: 768px)").matches) {
      // The side pane takes over from the Overview as soon as the item is there.
      if (target.viaParent) setMobileTab("overview");
      else {
        const session = sessions.find(item => item.id === target.selectSessionId);
        const waiting = inbox.some(entry => entry.session.id === target.selectSessionId && !isWithParent(entry.notice));
        const previewShown = !!session?.preview && isPreviewDescriptor(session.preview);
        setMobileTab(waiting || previewShown ? "preview" : "terminal");
      }
    }
    setPendingAttention(null);
  }, [pendingAttention, inbox, sessions, view, started]);

  // The awaited item is the selected session's own: its own pane shows it.
  const ownAttentionId = selectedWaitingEntry?.notice.attentionId;
  useEffect(() => {
    if (openAttentionId && openAttentionId === ownAttentionId) setOpenAttention(null);
  }, [openAttentionId, ownAttentionId]);

  useEffect(() => {
    if (pendingAttention) return;
    const url = new URL(window.location.href);
    // Without children there is no pane for the item: it may be answered long ago, and a reload must not come back here for it.
    if (openAttentionId && selectedSessionId && selectedHasChildren) {
      if (url.searchParams.get("session") === selectedSessionId && url.searchParams.get("attention") === openAttentionId) return;
      url.searchParams.set("session", selectedSessionId);
      url.searchParams.set("attention", openAttentionId);
      window.history.replaceState(keptMark(), "", `${url.pathname}${url.search}${url.hash}`);
      return;
    }
    if (!url.searchParams.has("attention")) return;
    url.searchParams.delete("attention");
    url.searchParams.delete("session");
    window.history.replaceState(keptMark(), "", `${url.pathname}${url.search}${url.hash}`);
  }, [openAttentionId, selectedSessionId, selectedHasChildren, pendingAttention]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const attentionInUrl = parseAttentionDeepLink(params.toString()).attentionId;
    // A session-only link (a notification that names no item) still opens that session, then leaves the URL clean.
    if (!attentionInUrl && !pendingAttention) {
      const sessionId = params.get("session");
      if (sessionId && /^[A-Za-z0-9_-]{1,200}$/.test(sessionId) && rawSessions.some(session => session.id === sessionId)) {
        if (!view || view.bring(sessionId, started)) handleSelectSession(sessionId);
        const url = new URL(window.location.href);
        url.searchParams.delete("session");
        window.history.replaceState(keptMark(), "", `${url.pathname}${url.search}${url.hash}`);
      }
    }
    const onNotification = (event: MessageEvent) => {
      const data = event.data;
      if (!data || data.type !== "ftown-open-session" || typeof data.sessionId !== "string") return;
      if (!rawSessions.some(session => session.id === data.sessionId)) return;
      const attentionId = typeof data.attentionId === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(data.attentionId) ? data.attentionId : null;
      if (attentionId) { setPendingAttention({ attentionId, sessionHint: data.sessionId, asked: acts() }); return; }
      handleSelectSession(data.sessionId);
    };
    navigator.serviceWorker?.addEventListener("message", onNotification);
    return () => navigator.serviceWorker?.removeEventListener("message", onNotification);
  }, [rawSessions, handleSelectSession, pendingAttention, view, started]);

  const handleMobileTabSwitch = useCallback((tab: "sessions" | "terminal" | "overview" | "preview" | "review") => {
    if (tab === "sessions" && view?.Face) { view.toMap(); setInboxOpen(false); return; }
    userChoseTab();
    setInboxOpen(false);
    // Tapped while the item of a link still loads: another view means it is only offered there. SessionWorkspace has the same rule for its tabs.
    if (openAttentionPane === null) setOpenAttentionFront(tab !== "terminal" && tab !== "review");
    setMobileTab(tab);
    if (tab === "terminal") {
      scheduleTerminalRenderAdjustment();
    }
  }, [scheduleTerminalRenderAdjustment, openAttentionPane, setOpenAttentionFront, view]);

  const handleCloneSession = useCallback((session: Session) => {
    setSessionDefaults({
      source: `clone:${session.id}`,
      projectName: session.projectName,
      workingDir: session.workingDir,
      bridgeId: session.bridgeId,
      shellType: session.shellType,
      account: session.account,
      allowedAccounts: session.allowedAccounts,
    });
    setShowNewSession(true);
  }, []);

  return {
    ...open,
    accountId, activeBridgeIds, answerChildAttention, answerInbox, boardLinkError, boards, bridgeIdentities, bridges, canReply, centrifugoUrl,
    changeProjectBridges, clearSessionAttention, client, closeNavigation, commandReadyIds, computerCount, confirmLive, confirmOpen, confirmTarget, confirming,
    connecting, connectionError, connectionStatus, connections, currentComputerIds, describeClosed, directlyReachableBridgeIds, dismissChildAttention,
    dismissSessionBlock, executeSecurity, focusOpenedSessionRef, handleCloneSession, handleCreateSession, handleCreateSessionOnBridge, handleHandoff,
    handleMobileTabSwitch, handleRemoveSession, handleReorderSessions, handleReviewPullRequest, handleSelectSession, hasBridges, idleSince, inbox, inboxOpen,
    inboxTriggerRef, instructionBridge, isDesktop, jumpIds, lastActivity, listing, localMode, lockedComputer, missingLists, modelRoutingBridgeId,
    navigationButtonRef, navigationRef, notice, offlineBridges, onConnectWorkspaceBridge, onDisconnect, onHurryComputer, onlineComputers, openAttentionBySession,
    openBoard, openInboxFromNotification, openSecurity, peerLastSeen, peerRoutes, projectBridges, projectDirectory, projectGroups, projectOf, projectSessions,
    readyBridges, refreshSessions, renameSession, replyChildAttention, replyToInbox, requestRemove, requestStop, resourcesByBridge, restoreInboxFocusRef, rootRef,
    rpc, securityBridgeId, securityBridges, securityGeneration, securityRuntime, sessionActivity, sessionClipboard, sessionDefaults, sessions, setBoardLinkError,
    setConfirming, setInboxOpen, setInstructionBridge, setLaunchTicket, setModelRoutingBridgeId, setOpenBoard, setSessionDefaults, setSessionParent,
    setShowBridges, setShowNavigation, setShowNewSession, setShowSecurity, setShowSkills, setShowToken, setShowUserMenu, setUpdateBridgeId, setUsageViewSessionId,
    showBridges, showNavigation, showNewSession, showSecurity, showSkills, showToken, showUserMenu, stopSession, token, transport, updateBridgeId, updateIds,
    updates, upgradedBridges, userId, userMenuRef, waitingCount, workspaceById, workspaceComputers, workspaceDeviceActions, workspaceEndpointId, workspaceRoster,
    workspaceStatus,
  };
}
export type DashboardController = ReturnType<typeof useDashboardController>;
