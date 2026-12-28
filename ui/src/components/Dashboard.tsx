"use client";

import { computerName, nameComputer } from "@/lib/computer-name";
import { projectLabeler } from "@/lib/session-project";
import { BridgeBadge } from "./BridgeBadge";
import { usePeerRoutes } from "@/hooks/usePeerRoutes";
import { useBridgeIdentities } from "@/hooks/useBridgeIdentities";
import { InstructionsDialog } from "./InstructionsDialog";
import { SkillsPage } from "./SkillsPage";
import { ProjectBoardPanel } from "./ProjectBoardPanel";
import { useProjectDirectory, type HomeProject } from "@/hooks/useProjectDirectory";
import { BridgesDialog } from "./BridgesDialog";
import { parseResources, type HostResources } from "@/lib/host-resources";
import { useState, useCallback, useMemo, useEffect, useRef, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { WorkspaceSnapshot } from "../../../bridge/src/workspace/pq/ledger-core";
import type { MessageClient } from "@/lib/message-client";
import type { WorkspaceComputer } from "@/lib/pq/workspace-dashboard";
import { isPreviewDescriptor } from "@/lib/session-preview";
import { ConnectionStatus } from "@/hooks/useCentrifugo";
import { TerminalTransportApi } from "@/lib/direct-transport/contract";
import { Session, ShellType } from "@/types";
import { CreateSessionOptions, useSessions } from "@/hooks/useSessions";
import { useBridgeRpc } from "@/hooks/useBridgeRpc";
import { useSessionClipboard } from "@/hooks/useSessionClipboard";
import { CopyModeSetting } from "./TerminalClipboardNotices";
import { CopyStartDetails } from "./StartGuard";
import { useBridges } from "@/hooks/useBridges";
import { deriveOfflineBridges, offlineLabel, offlineNotice, reachableBridgeIds } from "@/lib/session-reachability";
import { sessionLineage } from "@/lib/session-lineage";
import { supportsNestedSessionsAndProjectMoves, useBridgeUpdates } from "@/hooks/useBridgeUpdates";
import { BridgeUpdatesDialog } from "./BridgeUpdatesDialog";
import { ModelRoutingDialog } from "./ModelRoutingDialog";
import { AppUpdateNotice } from "./AppUpdateNotice";
import { useAllSessionEvents, type SessionActivity } from "@/hooks/useAllSessionEvents";
import type { SecurityCommand, SecurityCommandResults } from "@security/protocol";
import { SecurityPanel } from "./SecurityPanel";
import type { SecurityBridge } from "@/lib/security-presentation";
import { SecurityLockIcon } from "./SecurityLockIcon";
import { MissingLists } from "./MissingLists";
import { SessionList, SessionAccountBadge } from "./SessionList";
import type { AttentionAnswerEntry } from "../../../bridge/src/attention-prompt-protocol";
import type { AttentionAnswerSubmitResult } from "./AttentionAnswerForm";
import { queueSessionReply } from "@/lib/session-reply";
import { WorkspaceNotifications } from "./WorkspaceNotifications";
import { SessionInboxPage, SessionInboxTrigger, inboxEntries, replyBlockedReason, useKeptDrafts, inboxItemKey, inboxSections, isWithParent, waitingInboxCount, noticeKey, attentionAnswerSubmitResult, type InboxEntry } from "./SessionInbox";
import { attentionLinkTarget, parseAttentionDeepLink } from "./child-attention";
import { PullRequestStatusProvider } from "./PullRequestStatusProvider";
import { SessionWorkspace } from "./SessionWorkspace";
import { childSessionsOf } from "./SessionOverview";
import { parsePullRequestUrl } from "@/lib/pull-request-url";
import { usePreviewDismissal } from "@/hooks/usePreviewDismissal";
import { Terminal, TerminalHandle } from "./Terminal";
import { followVisibleArea } from "@/lib/visible-area";
import { MobileControlBar, MobileControlBarHandle } from "./MobileControlBar";
import { TerminalCopySheet } from "./TerminalCopySheet";
import { NewSessionModal, SessionDefaults } from "./NewSessionModal";
import { CloudConnectionNotice } from "./CloudConnectionNotice";
import { HeaderTooltip } from "./HeaderTooltip";
import { SessionBarMenu, SessionHeaderActions, type SessionHeaderActionsProps } from "./SessionHeaderActions";
import { sessionRowStatus } from "./SessionRowStatus";
import { SessionConfirmDialog } from "./SessionConfirmDialog";
import { SessionJump } from "./SessionJump";
import { buildBridgeCommand, buildBridgeStartCommand } from "@/lib/bridge-command";
import { StatusDot } from "@/lib/StatusDot";
import { usePersistentState } from "@/lib/use-persistent-state";
import { getSessionRelaunchLabel } from "@/lib/session-relaunch";
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  SIDEBAR_KEYBOARD_STEP,
  clampSidebarWidth,
  sidebarWidthFromDrag,
} from "@/lib/sidebar-width";

function NavigationIcon({ kind }: { kind: "bridge" | "local" | "p2p" | "cloud" | "menu" | "switch" }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {kind === "bridge" || kind === "local" ? <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8M12 17v4" />{kind === "local" && <path d="M7 10h10" />}</>
      : kind === "p2p" ? <><circle cx="5" cy="7" r="3" /><circle cx="19" cy="7" r="3" /><circle cx="12" cy="19" r="3" /><path d="m7 10 3 6m7-6-3 6M8 7h8" /></>
      : kind === "cloud" ? <path d="M7 18a5 5 0 0 1-1-10 6 6 0 0 1 11-2 5 5 0 1 1 1 12H7Z" />
      : kind === "menu" ? <path d="M4 6h16M4 12h16M4 18h16" /> : <path d="M4 7h16m-4-4 4 4-4 4M20 17H4m4-4-4 4 4 4" />}
  </svg>;
}

interface DashboardProps {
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

/** Only validated same-machine paths identify the browser's current computer. */
export function deriveCurrentComputerIds({ localMode, connectionStatus, localBridgeId, sessions, transport, bridges }: {
  localMode: boolean; connectionStatus: ConnectionStatus; localBridgeId?: string;
  sessions: readonly Pick<Session, "id" | "bridgeId">[]; transport: Pick<TerminalTransportApi, "getMode"> | null;
  bridges: readonly SecurityBridge[];
}): ReadonlySet<string> {
  const current = new Set<string>();
  if (connectionStatus !== "connected") return current;
  const ready = new Set(bridges.filter(bridge => bridge.security.status === "ready").map(bridge => bridge.bridgeId));
  if (localMode && localBridgeId && ready.has(localBridgeId)) current.add(localBridgeId);
  for (const session of sessions) if (ready.has(session.bridgeId) && transport?.getMode(session.id) === "local") current.add(session.bridgeId);
  return current;
}

async function writeToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }
}

function reviewIdentityFor(session: Session | null | undefined): string {
  return session && parsePullRequestUrl(session.pullRequestUrl) ? JSON.stringify([session.bridgeId, session.id, session.pullRequestUrl, session.pullRequestReviewGeneration]) : "";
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

export function Dashboard({ client, connectionStatus, connectionError, userId, token, centrifugoUrl, transport, onDisconnect, workspaceComputers, onConnectWorkspaceBridge, onHurryComputer, workspaceRoster, workspaceEndpointId, workspaceDeviceActions, notice, localMode = false, accountId = null }: DashboardProps) {
  const connectCommand = buildBridgeCommand({ apiUrl: typeof window !== "undefined" ? window.location.origin : "" });
  const startCommand = buildBridgeStartCommand({ apiUrl: typeof window !== "undefined" ? window.location.origin : "" });
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [usageViewSessionId, setUsageViewSessionId] = useState<string | null>(null);
  const [selectedBoard, setOpenBoard] = useState<HomeProject | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  /** Child attention item opened in the manager's side pane; mirrored to `?attention=` URL state. `front` is false while the owner looks at the manager's own item or a file. */
  const [openAttention, setOpenAttention] = useState<{ id: string; front: boolean } | null>(null);
  const openAttentionId = openAttention?.id ?? null;
  const [{ state: openAttentionPane, itemId: paneItemId }, setPane] = useState<{ state: "shown" | "behind" | null; itemId: string | null }>({ state: null, itemId: null });
  const setOpenAttentionPane = useCallback((state: "shown" | "behind" | null, itemId: string | null) => setPane({ state, itemId }), []);
  /** Deep-linked attention id (plus its session hint) waiting to be opened. Read once so a later URL write cannot drop it. */
  const [pendingAttention, setPendingAttention] = useState<{ attentionId: string; sessionHint: string | null } | null>(() => {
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
  const [copiedCommand, setCopiedCommand] = useState<"setup" | "start" | null>(null);
  const [mobileTab, setMobileTab] = useState<"sessions" | "terminal" | "overview" | "preview" | "review">("sessions");
  const [sidebarCollapsed, setSidebarCollapsed] = usePersistentState<boolean>("ftown:sidebarCollapsed", false);
  const [storedSidebarWidth, setStoredSidebarWidth] = usePersistentState<number>("ftown:sidebarWidth", DEFAULT_SIDEBAR_WIDTH);
  const sidebarWidth = clampSidebarWidth(storedSidebarWidth);
  const [sessionOrder, setSessionOrder] = usePersistentState<string[]>("ftown:sessionOrder", []);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [showNavigation, setShowNavigation] = useState(false);
  const [showSecurity, setShowSecurity] = useState(false);
  const [showSkills, setShowSkills] = useState(false);
  const [instructionBridge, setInstructionBridge] = useState<string | null>(null);
  const [updateBridgeId, setUpdateBridgeId] = useState<string | null>(null);
  const [modelRoutingBridgeId, setModelRoutingBridgeId] = useState<string | null>(null);
  const [securityBridgeId, setSecurityBridgeId] = useState<string | undefined>(undefined);
  const [securityGeneration, setSecurityGeneration] = useState(0);
  const [localityGeneration, setLocalityGeneration] = useState(0);
  const [directlyReachableBridgeIds, setDirectlyReachableBridgeIds] = useState<Set<string>>(
    () => new Set()
  );
  const [directCommandBridgeIds, setDirectCommandBridgeIds] = useState<ReadonlySet<string>>(() => new Set());
  const terminalRef = useRef<TerminalHandle>(null);
  const inboxTriggerRef = useRef<HTMLButtonElement>(null);
  const workspaceFocusRef = useRef<HTMLDivElement>(null);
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
  const copiedResetRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copiedResetRef.current) clearTimeout(copiedResetRef.current);
  }, []);
  const copyCommand = async (kind: "setup" | "start", text: string) => {
    await writeToClipboard(text);
    setCopiedCommand(kind);
    if (copiedResetRef.current) clearTimeout(copiedResetRef.current);
    copiedResetRef.current = setTimeout(() => setCopiedCommand(null), 2000);
  };
  const copiedStyle = (kind: "setup" | "start"): CSSProperties =>
    copiedCommand === kind ? { color: "var(--accent)", borderColor: "var(--accent-dim)" } : {};
  const mobileControlRef = useRef<MobileControlBarHandle>(null);
  const [copySheetText, setCopySheetText] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const navigationRef = useRef<HTMLElement>(null);
  const navigationButtonRef = useRef<HTMLButtonElement>(null);
  const sidebarResizeRef = useRef<{
    pointerId: number;
    startClientX: number;
    startWidth: number;
    previousCursor: string;
    previousUserSelect: string;
  } | null>(null);
  const sidebarRefitFrameRef = useRef<number | null>(null);

  useEffect(() => {
    if (!transport) {
      setDirectlyReachableBridgeIds(new Set());
      setDirectCommandBridgeIds(new Set());
      return;
    }

    const unsubscribe = transport.onBridgeReachabilityChange((bridgeId, reachable) => {
      setLocalityGeneration(value => value + 1);
      setDirectlyReachableBridgeIds((current) => {
        const next = new Set(current);
        if (reachable) next.add(bridgeId);
        else next.delete(bridgeId);
        return next;
      });
    });
    setDirectlyReachableBridgeIds(new Set(transport.getDirectlyReachableBridgeIds()));
    const unsubscribeMode = transport.onModeChange(() => setLocalityGeneration(value => value + 1));
    const unsubscribeCommands = transport.onDirectCommandBridgesChange(ids => setDirectCommandBridgeIds(new Set(ids)));
    return () => { unsubscribe(); unsubscribeMode(); unsubscribeCommands(); };
  }, [transport]);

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
  const { bridges, presenceLoaded, lastSeen: bridgeLastSeen } = useBridges(client, userId, transport);
  const securityRuntime = client?.securityRuntime;
  useEffect(() => securityRuntime?.onChange(() => setSecurityGeneration(value => value + 1)), [securityRuntime]);
  const { routes: peerRoutes, lastSeen: peerLastSeen } = usePeerRoutes(client, directCommandBridgeIds, securityGeneration, refreshSessions);
  const workspaceById = useMemo(() => workspaceComputers && new Map(workspaceComputers.map(b => [b.bridgeId, b])), [workspaceComputers]);
  const readyBridges = useMemo(() => {
    if (workspaceById) return bridges.filter(b => workspaceById.get(b.bridgeId)?.online && securityRuntime?.state(b.bridgeId).status === "ready");
    const ready = bridges.filter(({ bridgeId, directOnly }) => {
      const status = securityRuntime?.state(bridgeId).status;
      if (!accountId && connectionStatus === "connected" && !directOnly && status === "ready") return true;
      return (directCommandBridgeIds.has(bridgeId) || peerRoutes.has(bridgeId)) && !!securityRuntime?.bridge(bridgeId) &&
        (status === "ready" || status === "connecting" || status === "offline");
    });
    const present = new Set(ready.map(bridge => bridge.bridgeId));
    for (const [bridgeId, route] of peerRoutes) if (!present.has(bridgeId)) {
      ready.push({ bridgeId, clientId: bridgeId, hostname: route.label, connectedAt: "", directOnly: true });
    }
    return ready;
  }, [workspaceById, accountId, bridges, securityRuntime, securityGeneration, connectionStatus, directCommandBridgeIds, peerRoutes]);
  const commandReadyIds = useMemo(() => new Set(readyBridges.map(bridge => bridge.bridgeId)), [readyBridges]);
  const directOnlyCommandIds = useMemo(() => new Set(readyBridges.filter(bridge =>
    accountId || connectionStatus !== "connected" || bridge.directOnly || peerRoutes.has(bridge.bridgeId)).map(bridge => bridge.bridgeId)
  ), [accountId, readyBridges, connectionStatus, peerRoutes]);
  const [resourcesByBridge, setResourcesByBridge] = useState(new Map<string, HostResources>());
  const statsCommand = useRef(rpc.sendCommand);
  statsCommand.current = rpc.sendCommand;
  // A new connection to a computer: what was asked over the old one may never be answered.
  const connections = useMemo(() => new Map(workspaceComputers?.map(computer => [computer.bridgeId, computer.terminalGeneration])), [workspaceComputers]);
  const statsTargets = JSON.stringify(showNewSession || showBridges ? readyBridges.map(b => b.bridgeId).sort().map(id => [id, connections.get(id) ?? 0]) : []);
  const statsPollers = useRef(new Map<string, { connection: number; stop: () => void }>());
  useEffect(() => {
    const pollers = statsPollers.current;
    return () => {
      for (const { stop } of pollers.values()) stop();
      pollers.clear();
    };
  }, [client, userId]);
  useEffect(() => {
    const pollers = statsPollers.current;
    const targets = new Map<string, number>(JSON.parse(statsTargets));
    const retained = new Set([...pollers.keys()].filter(id => targets.has(id)));
    for (const [id, { connection, stop }] of pollers) if (targets.get(id) !== connection) { stop(); pollers.delete(id); }
    setResourcesByBridge(previous => new Map([...previous].filter(([id]) => retained.has(id))));
    for (const [bridgeId, connection] of targets) {
      if (pollers.has(bridgeId)) continue;
      let active = true;
      let pending = false;
      let missed = 0;
      const refresh = async () => {
        // An old reading would keep calling a computer busy.
        if (++missed > 3) setResourcesByBridge(previous => { if (!previous.has(bridgeId)) return previous; const next = new Map(previous); next.delete(bridgeId); return next; });
        if (pending) return;
        pending = true;
        try {
          const reply = await statsCommand.current({ type: "get_host_resources", requestId: crypto.randomUUID(), payload: { bridgeId } });
          const data = reply.data as { bridgeId?: string; hostResources?: unknown } | undefined;
          if (active && reply.success && data?.bridgeId === bridgeId) {
            const sample = parseResources(data.hostResources);
            if (!sample) return;
            missed = 0;
            setResourcesByBridge(previous => new Map(previous).set(bridgeId, sample));
          }
        } catch { /* Retry on the next sampling interval. */ }
        finally { pending = false; }
      };
      const timer = window.setInterval(refresh, 15_000);
      pollers.set(bridgeId, { connection, stop: () => { active = false; window.clearInterval(timer); } });
      void refresh();
    }
  }, [statsTargets, client, userId]);
  const updateIds = [...commandReadyIds];
  const projectDirectory = useProjectDirectory(accountId ?? userId, updateIds, rpc.sendCommand, selectedBoard, connections);
  const openBoard = selectedBoard && (projectDirectory.projects.find(p => p.id === selectedBoard.id) ?? selectedBoard);
  useEffect(() => {
    if (openBoard && (openBoard.homeRevision ?? 0) > (selectedBoard?.homeRevision ?? 0)) setOpenBoard(openBoard);
  }, [openBoard, selectedBoard]);
  const ticketProject = launchTicket && (projectDirectory.projects.find(project => project.id === launchTicket.project.id) ?? launchTicket.project);
  const updates = useBridgeUpdates(rpc.sendCommand, updateIds);
  const upgradedBridges = new Set(updateIds.filter(id => supportsNestedSessionsAndProjectMoves(updates.get(id).status?.currentVersion)));

  const hasBridges = readyBridges.length > 0;
  // Until the computers are known and one has listed its sessions, an empty list does not mean that there are none.
  const connecting = hasBridges ? listing === "waiting" : workspaceComputers
    ? workspaceComputers.some(computer => computer.connecting || computer.path === "Reconnecting")
    : connectionStatus === "connecting" || (connectionStatus === "connected" && !presenceLoaded) || bridges.some(bridge => securityRuntime?.state(bridge.bridgeId).status === "connecting");
  const computerCount = workspaceComputers?.length ?? bridges.length;
  const onlineComputers = workspaceComputers ? workspaceComputers.filter(computer => computer.online).length : computerCount;
  const securityBridges = useMemo(() => {
    if (workspaceComputers) return workspaceComputers.map(({ bridgeId, label }) => ({ bridgeId, label,
      security: securityRuntime?.state(bridgeId) ?? { bridgeId, status: "offline" as const, endpoint: null } }));
    const known = new Map(bridges.map(bridge => [bridge.bridgeId, { bridgeId: bridge.bridgeId, label: bridge.hostname,
      security: securityRuntime?.state(bridge.bridgeId) ?? { bridgeId: bridge.bridgeId, status: "unpaired" as const, endpoint: null } }]));
    for (const state of securityRuntime?.snapshot() ?? []) if (!known.has(state.bridgeId)) known.set(state.bridgeId, { bridgeId: state.bridgeId, label: peerRoutes.get(state.bridgeId)?.label || state.bridgeId, security: state });
    return [...known.values()];
  }, [workspaceComputers, bridges, securityRuntime, securityGeneration, peerRoutes]);
  const bridgeIdentities = useBridgeIdentities(accountId ?? userId, securityBridges, rawSessions);
  const currentComputerIds = useMemo(() => workspaceComputers ? new Set<string>() : deriveCurrentComputerIds({ localMode, connectionStatus,
    localBridgeId: client?.sessionSnapshotBridgeId, sessions: rawSessions, transport, bridges: securityBridges }),
  [localMode, workspaceComputers, connectionStatus, client, rawSessions, transport, securityBridges, localityGeneration]);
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
  const installedHookBridges = useRef(new Set<string>());

  useEffect(() => {
    for (const bridge of readyBridges) {
      if (installedHookBridges.current.has(bridge.bridgeId)) continue;
      installedHookBridges.current.add(bridge.bridgeId);

      const script = `
NOTIFY="$HOME/.ftown/notify.sh"
if [ ! -x "$NOTIFY" ]; then
  echo "ftown notify.sh missing (run ftown setup on this machine to install hooks)"
  exit 0
fi
python3 << 'PY'
import json, os

notify = os.path.expanduser("~/.ftown/notify.sh")

def is_ftown_notify(cmd):
    return isinstance(cmd, str) and cmd.endswith("notify.sh") and (
        ".ftown/" in cmd or "/ftown/bridge/hooks/" in cmd or cmd.endswith("/hooks/notify.sh")
    )

# Claude ~/.claude/settings.json
claude_path = os.path.expanduser("~/.claude/settings.json")
claude = {}
try:
    with open(claude_path) as f:
        claude = json.load(f)
except FileNotFoundError:
    pass
hooks = claude.setdefault("hooks", {})
entry = {"matcher": "", "hooks": [{"type": "command", "command": notify, "async": True}]}
for ev in ["UserPromptSubmit", "Stop", "PreToolUse", "PostToolUse", "Notification"]:
    hooks[ev] = [entry]
os.makedirs(os.path.dirname(claude_path), exist_ok=True)
with open(claude_path, "w") as f:
    json.dump(claude, f, indent=2)

# Cursor ~/.cursor/hooks.json
cursor_path = os.path.expanduser("~/.cursor/hooks.json")
cursor = {"version": 1, "hooks": {}}
try:
    with open(cursor_path) as f:
        cursor = json.load(f)
except FileNotFoundError:
    pass
cursor.setdefault("version", 1)
ch = cursor.setdefault("hooks", {})
for ev in [
    "sessionStart", "preToolUse", "postToolUse", "beforeShellExecution",
    "afterShellExecution", "afterFileEdit", "stop", "beforeSubmitPrompt",
]:
    ch[ev] = [{"command": notify}]
os.makedirs(os.path.dirname(cursor_path), exist_ok=True)
with open(cursor_path, "w") as f:
    json.dump(cursor, f, indent=2)

print("ftown hooks point at", notify)
PY`;
      bridgeExec(script, "~", bridge.bridgeId).catch(() => {});
    }
  }, [readyBridges, bridgeExec]);

  const activeBridgeIds = useMemo(() => new Set(bridges.map((b) => b.bridgeId)), [bridges]);
  // Reachability is display-only: a session's real status is untouched so it is right again the moment its computer returns.
  // Any path counts: relay presence (incl. directly attached bridges), a direct attachment, a gateway peer route, or the local workspace.
  const offlineBridges = useMemo(() => {
    const reachable = reachableBridgeIds(activeBridgeIds, directlyReachableBridgeIds, peerRoutes.keys(),
      (workspaceComputers ?? []).filter(computer => computer.online).map(computer => computer.bridgeId));
    const lastSeen = new Map(bridgeLastSeen);
    for (const [bridgeId, at] of peerLastSeen ?? []) if (at > (lastSeen.get(bridgeId) ?? 0)) lastSeen.set(bridgeId, at);
    return deriveOfflineBridges(rawSessions.map(session => session.bridgeId), { presenceLoaded, reachableBridgeIds: reachable }, lastSeen);
  }, [activeBridgeIds, directlyReachableBridgeIds, peerRoutes, workspaceComputers, bridgeLastSeen, peerLastSeen, rawSessions, presenceLoaded]);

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

  const [hiddenProjects, setHiddenProjects] = useState(new Set<string>());
  const projectOf = useMemo(() => projectLabeler(sessions, projectDirectory.projects), [sessions, projectDirectory.projects]);
  const projectSessions = useMemo(() => {
    const byId = new Map(sessions.map(session => [session.id, session]));
    return sessions.filter(session => {
      const root = sessionLineage(session, byId).chain.at(-1) ?? session;
      return !hiddenProjects.has(projectOf(root));
    });
  }, [sessions, hiddenProjects, projectOf]);
  const selectedSession = sessions.find((s) => s.id === selectedSessionId) ?? null;
  const selectedOfflineBridge = selectedSession ? offlineBridges.get(selectedSession.bridgeId) : undefined;
  const selectedOffline = !!selectedOfflineBridge;
  const selectedOfflineNotice = selectedSession && selectedOfflineBridge
    ? offlineNotice(bridgeIdentities.get(selectedSession.bridgeId)?.name || selectedSession.bridgeId, selectedOfflineBridge) : null;
  const selectedComputer = selectedSession ? workspaceById?.get(selectedSession.bridgeId) : undefined;
  const workspacePath = selectedComputer?.path;
  const lockedComputer = workspaceComputers?.find(computer => computer.needsUnlock);
  const openComputers = workspaceComputers?.filter(computer => computer.path);
  const boardComputer = openBoard && workspaceById?.get(openBoard.bridgeId);
  const workspaceStatus = openComputers && (openBoard ? `${bridgeIdentities.get(openBoard.bridgeId)?.name || boardComputer?.label || "Home computer"} · ${boardComputer?.path ?? "Not connected"}`
    : selectedSession ? workspacePath ?? "Not connected"
    : openComputers.length === 1 ? openComputers[0].path : "Workspace");
  useEffect(() => {
    if (selectedSessionId && !projectSessions.some(session => session.id === selectedSessionId)) setSelectedSessionId(null);
  }, [projectSessions, selectedSessionId]);
  const canReply = (bridgeId: string) => !!securityRuntime?.bridge(bridgeId)?.permissions.includes("control");
  const inbox = inboxEntries(projectSessions, sessionActivity, bridges, new Set(), new Set(), commandReadyIds, canReply, peerRoutes, bridgeIdentities);
  // Parent-routed non-escalated items wait "with parent": they never count toward needs-you counts or pushes.
  const waitingCount = waitingInboxCount(inbox);
  const openInboxFromNotification = useCallback(() => {
    setOpenBoard(null);
    setInboxOpen(true);
  }, []);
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
  const inboxGroups = inboxSections(inbox);
  const jumpIds = (inboxGroups.waiting.length ? inboxGroups.waiting : inboxGroups.finished).map(entry => entry.session.id);
  const selectedWaitingEntry = selectedSession ? inbox.find(e => e.session.id === selectedSession.id && !isWithParent(e.notice)) ?? null : null;
  /** An item with typed text after it closed, with what is known of its session now; null while it is still open. */
  const describeClosed = (entry: InboxEntry): InboxEntry | null => {
    const notice = sessionActivity.get(entry.session.id)?.attention;
    if (notice && inboxItemKey({ ...entry, notice }) === inboxItemKey(entry)) return null;
    const session = sessions.find(item => item.id === entry.session.id && item.bridgeId === entry.session.bridgeId);
    const newer = !!notice && (notice.attentionSequence ?? notice.receivedAt) > (entry.notice.attentionSequence ?? entry.notice.receivedAt);
    return { ...entry, session: session ?? entry.session, closed: newer ? "replaced" : "closed",
      replyDisabledReason: session ? replyBlockedReason(session, bridgeIdentities.get(session.bridgeId)?.name || entry.bridgeName, commandReadyIds, canReply) : "This session is not available any more." };
  };
  // The pane shows one item: a closed one with typed text stays in it before the next item takes the place.
  const { kept: keptWaiting, onDraft: onWaitingDraft } = useKeptDrafts(selectedWaitingEntry ? [selectedWaitingEntry] : [], describeClosed);
  const paneEntry = keptWaiting.find(entry => entry.session.id === selectedSession?.id && entry.session.bridgeId === selectedSession.bridgeId) ?? selectedWaitingEntry;
  // A preview is shown unless the owner closed this exact revision; a new or changed preview shows again.
  const { isDismissed, setPreviewDismissed } = usePreviewDismissal();
  const selectedPreviewKey = selectedSession ? `${selectedSession.bridgeId}:${selectedSession.id}` : "";
  const selectedPreviewDescriptor = selectedSession?.preview && isPreviewDescriptor(selectedSession.preview) ? selectedSession.preview : null;
  const previewOpen = !!selectedPreviewDescriptor && !isDismissed(selectedPreviewKey, selectedPreviewDescriptor);
  const reviewIdentity = reviewIdentityFor(selectedSession);
  const [reviewChoice, setReviewChoice] = useState<{ identity: string; activation: number }>({ identity: "", activation: 0 });
  const reviewOpen = !!reviewIdentity && reviewChoice.identity === reviewIdentity;
  const setOpenAttentionFront = useCallback((front: boolean) => setOpenAttention(current => current && current.front !== front ? { ...current, front } : current), []);
  const openReview = useCallback(() => { if (!reviewIdentity) return; if (openAttentionPane === null) setOpenAttentionFront(false); setReviewChoice(previous => ({ identity: reviewIdentity, activation: previous.activation + 1 })); setMobileTab("review"); }, [reviewIdentity, openAttentionPane, setOpenAttentionFront]);
  // The waiting item of the selected session is shown in the side pane unless the owner hid exactly that item.
  // The marker carries the item key, so a new item is shown again, also when it waits behind a closed one with typed text; selecting a session clears it.
  const [attentionHidden, setAttentionHidden] = useState<string | null>(null);
  const [sessionActivation, setSessionActivation] = useState(0);
  const attentionMarker = selectedSession && paneEntry ? `${selectedSession.bridgeId}:${selectedSession.id}|${inboxItemKey(paneEntry)}${paneEntry.closed && selectedWaitingEntry ? `|${inboxItemKey(selectedWaitingEntry)}` : ""}` : null;
  const attentionShown = attentionMarker !== null && !inboxOpen && attentionHidden !== attentionMarker;
  // The phone's preview tab is the one side-pane tab: it exists for an open preview, a shown item or an opened child item. When the view behind
  // the selected tab goes away, SessionWorkspace asks for the fallback tab through onMobileTab; nothing here second-guesses it.
  const sidePaneOpen = previewOpen || attentionShown || openAttentionPane !== null;
  // The Overview tab exists while the selected session manages children; it shows the same manager view the desktop does.
  const selectedHasChildren = useMemo(() => !!selectedSession && childSessionsOf(selectedSession, sessions).length > 0, [selectedSession, sessions]);
  const moveFocusAfterHideRef = useRef(false);
  const showAttention = useCallback(() => setAttentionHidden(null), []);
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
    const terminalPanel = document.getElementById("session-terminal-panel");
    if (isDesktop && terminalPanel && !terminalPanel.hidden) { moveFocusAfterHideRef.current = false; terminalRef.current?.focus(); return; }
    const tab = document.querySelector<HTMLElement>(`[role="tablist"][aria-label="${isDesktop ? "Session view" : "Workspace navigation"}"] [role="tab"][aria-selected="true"]`);
    if (tab) { moveFocusAfterHideRef.current = false; tab.focus(); }
  });
  const closeReview = useCallback(() => {
    setReviewChoice(previous => ({ ...previous, identity: "" }));
    requestAnimationFrame(() => { const opener = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Review pull request"]')).find(element => element.getClientRects().length); opener?.focus(); });
  }, []);
  useEffect(() => { setReviewChoice(previous => previous.identity && previous.identity !== reviewIdentity ? { ...previous, identity: "" } : previous); }, [reviewIdentity]);
  // Offer the first preview during a session visit. Once the user chooses a tab, publishing or
  // re-registering a preview should only update what's available in the tab bar.
  const canAutoSelectPreview = useRef(true);
  useEffect(() => { canAutoSelectPreview.current = true; }, [selectedPreviewKey]);
  useEffect(() => {
    if (isDesktop || !previewOpen || !canAutoSelectPreview.current) return;
    canAutoSelectPreview.current = false;
    setMobileTab(current => current === "terminal" || current === "overview" ? "preview" : current);
  }, [selectedPreviewKey, previewOpen, isDesktop]);
  const setPreviewOpen = useCallback((open: boolean) => {
    if (!selectedPreviewDescriptor) return;
    setPreviewDismissed(selectedPreviewKey, selectedPreviewDescriptor, !open);
    if (open) setMobileTab(current => current === "sessions" ? current : "preview");
  }, [selectedPreviewDescriptor, selectedPreviewKey, setPreviewDismissed]);
  const refitPreviewTerminal = useCallback(() => { terminalRef.current?.refit(); }, []);
  const sessionRelaunchLabel = selectedSession && !selectedSession.loopId
    ? getSessionRelaunchLabel(selectedSession.status)
    : null;

  useEffect(() => {
    if (!selectedSessionId) return undefined;
    return scheduleTerminalRenderAdjustment();
  }, [selectedSessionId, scheduleTerminalRenderAdjustment]);

  const handleReorderSessions = useCallback((orderedIds: string[]) => {
    setSessionOrder(orderedIds);
  }, [setSessionOrder]);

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
  const handleStopSession = useCallback(() => {
    if (selectedSessionId) requestStop(selectedSessionId);
  }, [selectedSessionId, requestStop]);

  const handleRelaunchSession = useCallback(() => {
    if (selectedSessionId) retrySession(selectedSessionId);
  }, [selectedSessionId, retrySession]);
  const selectedTransportMode = selectedSessionId ? transport?.getMode(selectedSessionId) ?? "connecting" : null;
  const sessionActionProps: SessionHeaderActionsProps | null = selectedSession && { hasPreview: Boolean(selectedPreviewDescriptor), previewOpen,
    running: selectedSession.status === "running", relaunchLabel: sessionRelaunchLabel ?? null,
    onPreview: () => { setPreviewOpen(true); setOpenAttentionFront(false); if (attentionShown) hideAttention(false); }, onStop: handleStopSession, onRelaunch: handleRelaunchSession, hasReview: !!reviewIdentity, onReview: openReview, hasWaiting: attentionMarker !== null && !inboxOpen && !attentionShown, onWaiting: () => { setOpenAttentionFront(false); showAttention(); }, offline: offlineBridges.has(selectedSession.bridgeId) };
  const sessionHeaderActions = selectedSession && sessionActionProps ? <><SessionAccountBadge account={selectedSession.account} /><SessionHeaderActions {...sessionActionProps} /></> : null;
  const phoneSessionBar = !isDesktop && selectedSession && sessionActionProps ? {
    // The name needs the room: only the dot here, the word stands behind the name.
    status: selectedOfflineBridge ? <StatusDot kind="disconnected" pulse={false} title={offlineLabel(selectedOfflineBridge)} />
      : sessionRowStatus(selectedSession, sessionActivity.get(selectedSession.id)).icon,
    menu: (details: string[]) => <SessionBarMenu key={selectedSession.id} {...sessionActionProps}
      details={selectedSession.account && selectedSession.account !== "default" ? [...details, `Account: ${selectedSession.account}`] : details} />,
  } : undefined;

  // Claude's Stop hook does not fire on user interrupt, so a lone ESC leaves the
  // dashboard stuck on "thinking"/"tool_use". Optimistically clear it locally.
  // Cursor reports interrupts via postToolUseFailure, so it needs no heuristic.
  const markInterruptIdle = useCallback((sessionId: string | null, shellType?: ShellType) => {
    if (sessionId && shellType !== "cursor") markSessionIdle(sessionId);
  }, [markSessionIdle]);

  const handleTerminalInterrupt = useCallback(() => {
    markInterruptIdle(selectedSessionId, selectedSession?.shellType);
  }, [selectedSessionId, selectedSession?.shellType, markInterruptIdle]);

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

  useEffect(() => { setCopySheetText(null); }, [selectedSessionId]);
  const handleMobilePaste = useCallback((text: string) => terminalRef.current?.paste(text), []);
  const hostPasteAvailable = selectedSession?.shellType === "claude" || selectedSession?.shellType === "zai";
  const handleHostPaste = useCallback(() => terminalRef.current?.sendInput("\x16"), []);
  const handleMobileSelectText = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
    setCopySheetText(terminalRef.current?.getText({ maxLines: 2000 }) ?? "");
  }, []);
  const handleCopySheetClose = useCallback(() => setCopySheetText(null), []);

  const handleSelectSession = useCallback((id: string | null) => {
    setOpenBoard(null);
    setSelectedSessionId(id);
    setOpenAttention(null);
    setSessionActivation(count => count + 1);
    setAttentionHidden(null);
    setInboxOpen(false);
    if (id) {
      const session = sessions.find(item => item.id === id);
      const key = session ? `${session.bridgeId}:${session.id}` : "";
      // Entering a session lands on its side pane when there is something in it: the waiting item first, else an open preview.
      const waiting = inboxRef.current.some(entry => entry.session.id === id && !isWithParent(entry.notice));
      const previewShown = !!session?.preview && isPreviewDescriptor(session.preview) && !isDismissed(key, session.preview);
      setMobileTab(waiting || previewShown ? "preview" : "terminal");
    }
  }, [sessions, isDismissed]);

  const handleHandoff = useCallback(async (sessionId: string, input: { shellType?: string; model?: string; name?: string }) => {
    const created = await handoffSession(sessionId, input);
    handleSelectSession(created.id);
    scheduleTerminalRenderAdjustment();
  }, [handoffSession, handleSelectSession, scheduleTerminalRenderAdjustment]);

  const handleReviewPullRequest = useCallback((id: string) => {
    const target = sessions.find(session => session.id === id);
    const identity = reviewIdentityFor(target);
    if (!identity) return;
    handleSelectSession(id);
    setReviewChoice(previous => ({ identity, activation: previous.activation + 1 }));
    setMobileTab("review");
    requestAnimationFrame(() => workspaceFocusRef.current?.focus());
  }, [sessions, handleSelectSession]);

  useEffect(() => {
    const base = document.title.replace(/^\((\d+)\)\s+/, "");
    document.title = waitingCount > 0 ? `(${waitingCount}) ${base}` : base;
    return () => { document.title = document.title.replace(/^\((\d+)\)\s+/, ""); };
  }, [waitingCount]);
  // A newly shown item (new item, re-shown item, Inbox page closed) moves a phone from the terminal or the
  // manager Overview to the side-pane tab. It never leaves the Workspace list or the PR review; entering a
  // session is handled by handleSelectSession.
  const shownAttention = attentionShown ? attentionMarker : null;
  const previousShownAttention = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousShownAttention.current;
    previousShownAttention.current = shownAttention;
    if (shownAttention && shownAttention !== previous && !isDesktop && (mobileTab === "terminal" || mobileTab === "overview")) setMobileTab("preview");
  }, [shownAttention, isDesktop, mobileTab]);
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
    await queueSessionReply(rpc.sendCommand, accountId ?? userId, { ...entry, session: current }, message);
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
    await queueSessionReply(rpc.sendCommand, accountId ?? userId, { ...entry, session: current }, message);
    await refreshSessionAttention(current.id);
  });

  const handleCreateSession = useCallback(
    async (prompt: string, options: CreateSessionOptions): Promise<void> => {
      if (ticketProject && options.projectName !== ticketProject.name) throw Error("Choose the ticket’s project to launch this worker.");
      const created = await createSession(prompt, options);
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
      handleSelectSession(created.id);
      scheduleTerminalRenderAdjustment();
    },
    [createSession, handleSelectSession, scheduleTerminalRenderAdjustment, launchTicket, ticketProject, rpc.sendCommand]
  );

  const handleOpenAttentionChange = useCallback((id: string | null) => {
    setOpenAttention(id ? { id, front: true } : null);
  }, []);

  useEffect(() => {
    if (!pendingAttention) return;
    const target = attentionLinkTarget({ attentionId: pendingAttention.attentionId, sessionHint: pendingAttention.sessionHint, entries: inbox, sessions });
    if (!target) return;
    setOpenBoard(null);
    setSelectedSessionId(target.selectSessionId);
    setSessionActivation(count => count + 1);
    setAttentionHidden(null);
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
  }, [pendingAttention, inbox, sessions]);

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
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      return;
    }
    if (!url.searchParams.has("attention")) return;
    url.searchParams.delete("attention");
    url.searchParams.delete("session");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, [openAttentionId, selectedSessionId, selectedHasChildren, pendingAttention]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const attentionInUrl = parseAttentionDeepLink(params.toString()).attentionId;
    // A session-only link (a notification that names no item) still opens that session, then leaves the URL clean.
    if (!attentionInUrl && !pendingAttention) {
      const sessionId = params.get("session");
      if (sessionId && /^[A-Za-z0-9_-]{1,200}$/.test(sessionId) && rawSessions.some(session => session.id === sessionId)) {
        handleSelectSession(sessionId);
        const url = new URL(window.location.href);
        url.searchParams.delete("session");
        window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      }
    }
    const onNotification = (event: MessageEvent) => {
      const data = event.data;
      if (!data || data.type !== "ftown-open-session" || typeof data.sessionId !== "string") return;
      if (!rawSessions.some(session => session.id === data.sessionId)) return;
      const attentionId = typeof data.attentionId === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(data.attentionId) ? data.attentionId : null;
      if (attentionId) { setPendingAttention({ attentionId, sessionHint: data.sessionId }); return; }
      handleSelectSession(data.sessionId);
    };
    navigator.serviceWorker?.addEventListener("message", onNotification);
    return () => navigator.serviceWorker?.removeEventListener("message", onNotification);
  }, [rawSessions, handleSelectSession, pendingAttention]);

  const handleMobileTabSwitch = useCallback((tab: "sessions" | "terminal" | "overview" | "preview" | "review") => {
    canAutoSelectPreview.current = false;
    setInboxOpen(false);
    // Tapped while the item of a link still loads: another view means it is only offered there. SessionWorkspace has the same rule for its tabs.
    if (openAttentionPane === null) setOpenAttentionFront(tab !== "terminal" && tab !== "review");
    setMobileTab(tab);
    if (tab === "terminal") {
      scheduleTerminalRenderAdjustment();
    }
  }, [scheduleTerminalRenderAdjustment, openAttentionPane, setOpenAttentionFront]);

  // A tab SessionWorkspace moves to because its view went away, or because a child item opened or closed. The owner tapped nothing, so the Inbox page stays open.
  const handleMobileTabFallback = useCallback((tab: "terminal" | "overview" | "preview" | "review") => {
    setMobileTab(tab);
    if (tab === "terminal") scheduleTerminalRenderAdjustment();
  }, [scheduleTerminalRenderAdjustment]);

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

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => !prev);
    setTimeout(() => terminalRef.current?.refit(), 250);
  }, [setSidebarCollapsed]);

  const scheduleSidebarRefit = useCallback(() => {
    if (sidebarRefitFrameRef.current !== null) return;
    sidebarRefitFrameRef.current = window.requestAnimationFrame(() => {
      sidebarRefitFrameRef.current = null;
      terminalRef.current?.refit();
    });
  }, []);

  const updateSidebarWidth = useCallback((width: number) => {
    setStoredSidebarWidth(clampSidebarWidth(width));
    scheduleSidebarRefit();
  }, [scheduleSidebarRefit, setStoredSidebarWidth]);

  const finishSidebarResize = useCallback((element?: HTMLDivElement, pointerId?: number) => {
    const active = sidebarResizeRef.current;
    if (!active) return;
    if (element && pointerId !== undefined && element.hasPointerCapture(pointerId)) {
      element.releasePointerCapture(pointerId);
    }
    document.body.style.cursor = active.previousCursor;
    document.body.style.userSelect = active.previousUserSelect;
    sidebarResizeRef.current = null;
    scheduleSidebarRefit();
  }, [scheduleSidebarRefit]);

  const handleSidebarResizeStart = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (sidebarCollapsed || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    sidebarResizeRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startWidth: sidebarWidth,
      previousCursor: document.body.style.cursor,
      previousUserSelect: document.body.style.userSelect,
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [sidebarCollapsed, sidebarWidth]);

  const handleSidebarResizeMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const active = sidebarResizeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    updateSidebarWidth(sidebarWidthFromDrag(active.startWidth, active.startClientX, event.clientX));
  }, [updateSidebarWidth]);

  const handleSidebarResizeKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    let nextWidth: number | null = null;
    if (event.key === "ArrowLeft") nextWidth = sidebarWidth - SIDEBAR_KEYBOARD_STEP;
    if (event.key === "ArrowRight") nextWidth = sidebarWidth + SIDEBAR_KEYBOARD_STEP;
    if (event.key === "Home") nextWidth = MIN_SIDEBAR_WIDTH;
    if (event.key === "End") nextWidth = MAX_SIDEBAR_WIDTH;
    if (nextWidth === null) return;
    event.preventDefault();
    updateSidebarWidth(nextWidth);
  }, [sidebarWidth, updateSidebarWidth]);

  useEffect(() => () => {
    if (sidebarRefitFrameRef.current !== null) {
      window.cancelAnimationFrame(sidebarRefitFrameRef.current);
    }
    const active = sidebarResizeRef.current;
    if (active) {
      document.body.style.cursor = active.previousCursor;
      document.body.style.userSelect = active.previousUserSelect;
    }
  }, []);

  return (
    <PullRequestStatusProvider send={rpc.sendCommand} sessions={projectSessions} readyBridgeIds={readyBridges.map(b => b.bridgeId)} connected={connectionStatus === "connected" || commandReadyIds.size > 0}>
    <div
      ref={rootRef}
      className="h-dvh flex flex-col"
      style={{ background: "var(--bg-void)" }}
    >
      {boardLinkError && <div role="alert" className="flex justify-between p-2 text-sm">{boardLinkError}
        <button className="btn-ghost" onClick={() => setBoardLinkError("")}>Dismiss</button></div>}
      {/* ── Top Chrome ── */}
      <header
        className="page-header shrink-0 flex items-center justify-between"
        style={{
          position: "relative", zIndex: 40,
          height: "calc(44px + env(safe-area-inset-top))",
          paddingTop: "env(safe-area-inset-top)",
          paddingLeft: "max(var(--header-side), env(safe-area-inset-left))",
          paddingRight: "max(var(--header-side), env(safe-area-inset-right))",
          borderBottom: "1px solid var(--border-muted)",
          background: "linear-gradient(180deg, var(--bg-surface) 0%, var(--bg-base) 100%)",
        }}
      >
        {/* Left cluster */}
        <div className="flex shrink-0 items-center gap-3 max-[399px]:gap-2">
          {/* Wordmark */}
          <div className="flex items-center gap-1.5" style={{ userSelect: "none" }}>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="20" height="20">
              <defs>
                <linearGradient id="ng" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#33ffaa" />
                  <stop offset="100%" stopColor="#00ff88" />
                </linearGradient>
              </defs>
              <rect x="4" y="4" width="56" height="56" rx="12" fill="#0a0a0d"/>
              <path d="M20 16 L20 48 M20 16 L40 16 M20 32 L34 32" stroke="#00ff88" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" fill="none"/>
              <circle cx="48" cy="16" r="4" fill="url(#ng)"/>
              <circle cx="48" cy="32" r="4" fill="url(#ng)"/>
              <circle cx="48" cy="48" r="4" fill="url(#ng)"/>
              <line x1="40" y1="16" x2="44" y2="16" stroke="#00ff88" strokeWidth="2" opacity="0.6"/>
              <line x1="34" y1="32" x2="44" y2="32" stroke="#00ff88" strokeWidth="2" opacity="0.6"/>
              <line x1="20" y1="48" x2="44" y2="48" stroke="#00ff88" strokeWidth="2" opacity="0.6"/>
            </svg>
            <span
              style={{
                fontSize: 12,
                fontWeight: 800,
                letterSpacing: "0.15em",
                color: "var(--accent)",
                textTransform: "uppercase",
                textShadow: "0 0 12px var(--accent-glow)",
              }}
            >
              ftown
            </span>
          </div>

          <span className="max-[399px]:hidden" style={{ width: 1, height: 16, background: "var(--border-muted)" }} />

          <HeaderTooltip label={hasBridges ? "Create a new session" : "No computers connected — start ftown on one first"} focusable={!hasBridges}>
          <button
            className="btn-accent header-new"
            aria-label="Create a new session"
            onClick={() => setShowNewSession(true)}
            disabled={!hasBridges}
            style={{ padding: "4px 8px", lineHeight: 1, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="8" y1="3" x2="8" y2="13" />
              <line x1="3" y1="8" x2="13" y2="8" />
            </svg>
          </button>
          </HeaderTooltip>

          <HeaderTooltip label="Reconnect and refresh this page" className="hidden md:inline-flex">
          <button
            type="button"
            className="btn-ghost inline-flex"
            onClick={() => window.location.reload()}
            aria-label="Reconnect and refresh"
            style={{ padding: "4px 8px", lineHeight: 1, alignItems: "center", justifyContent: "center" }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M1 1v5h5" />
              <path d="M3.51 10a5 5 0 1 0 .49-5.38L1 6" />
            </svg>
          </button>
          </HeaderTooltip>

          {!localMode && <button
            className="btn-ghost hidden md:inline-flex"
            onClick={() => setShowToken(!showToken)}
            style={showToken ? { color: "var(--accent)", borderColor: "var(--accent-dim)" } : {}}
          >
            Connect a computer
          </button>}

        </div>

        <div className="ml-auto flex min-w-0 items-center gap-1.5 md:gap-2">
          <div role="group" aria-label="Connection overview" className={`flex items-center gap-1.5 text-[var(--text-muted)] min-w-0`}>
            <HeaderTooltip label={workspaceComputers ? `Computers: ${onlineComputers} online · ${computerCount} total` : `Computers: ${computerCount} connected`} className="flex min-w-0 items-center">
              <button type="button" className="btn-ghost min-h-11 min-w-11" aria-label="Computers" aria-haspopup="dialog" onClick={() => setShowBridges(true)}><span role="img" aria-label={`${computerCount} computers; ${readyBridges.length} encrypted connections ready`} className="flex min-w-0 items-center gap-1 text-[11px]">
                <span className="hidden items-center gap-1 md:flex"><NavigationIcon kind="bridge" /><span>{computerCount}</span></span>
                <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap md:hidden"><StatusDot kind={onlineComputers > 0 ? "running" : "disconnected"} pulse={false} />
                  <span className="header-count"><span>{workspaceComputers ? `${onlineComputers} of ${computerCount}` : computerCount}</span><span className="max-[374px]:hidden">{" "}computer{computerCount === 1 ? "" : "s"}</span></span></span>
              </span></button>
            </HeaderTooltip>
            {workspaceStatus ? <span role="status" className="min-w-0 truncate text-[11px] max-md:sr-only">{workspaceStatus}</span> : <>
            <HeaderTooltip label={selectedTransportMode === "local" ? "Local: this computer" : localMode && connectionStatus === "connected" ? "Local: controller connected" : "Local: not in use"} focusable className={`${selectedTransportMode === "local" || localMode ? "flex" : "hidden md:flex"} items-center`}>
              <span role="img" aria-label={selectedTransportMode === "local" ? "Selected terminal: Local" : localMode && connectionStatus === "connected" ? "Local controller connected" : "No selected Local terminal"} style={{ color: selectedTransportMode === "local" || localMode && connectionStatus === "connected" ? "var(--status-running)" : "var(--text-faint)" }}><NavigationIcon kind="local" /></span>
            </HeaderTooltip>
            <HeaderTooltip label={selectedTransportMode === "direct" ? "Peer-to-peer: direct connection" : "Peer-to-peer: not in use"} focusable className={`${selectedTransportMode === "direct" ? "flex" : "hidden md:flex"} items-center`}>
              <span role="img" aria-label={selectedTransportMode === "direct" ? "Selected terminal: P2P" : "No selected P2P terminal"} style={{ color: selectedTransportMode === "direct" ? "var(--status-running)" : "var(--text-faint)" }}><NavigationIcon kind="p2p" /></span>
            </HeaderTooltip>
            {localMode ? <HeaderTooltip label="Cloud: not in use" focusable className="flex items-center text-[var(--text-faint)]"><span role="img" aria-label="Cloud not in use"><NavigationIcon kind="cloud" /></span></HeaderTooltip>
              : <div role="group" aria-label={`Cloud ${connectionStatus}`} className="[&>div>button]:min-h-11 [&>div>button]:min-w-11 [&>div>button]:justify-center md:[&>div>button]:min-h-8 md:[&>div>button]:min-w-8">
                <CloudConnectionNotice connectionStatus={connectionStatus} connectionError={connectionError} centrifugoUrl={centrifugoUrl} token={token} onRetry={() => window.location.reload()} directBridgeCount={directlyReachableBridgeIds.size}>
                  <span role="img" aria-label={`Cloud ${connectionStatus}${selectedTransportMode === "centrifugo" ? "; selected terminal: Cloud" : ""}`} style={{ color: connectionStatus === "connected" ? "var(--text-muted)" : "var(--status-pending)" }}><NavigationIcon kind="cloud" /></span>
                </CloudConnectionNotice>
              </div>}
            </>}
          </div>
          <HeaderTooltip label="Dashboard menu" className="flex shrink-0 md:hidden">
          <button ref={navigationButtonRef} type="button" className="btn-ghost flex min-h-11 min-w-11 items-center justify-center" aria-label={showNavigation ? "Close navigation menu" : "Open navigation menu"} aria-expanded={showNavigation} aria-controls="dashboard-navigation" onClick={() => setShowNavigation(value => !value)}><NavigationIcon kind="menu" /></button>
          </HeaderTooltip>
          <nav id="dashboard-navigation" ref={navigationRef} aria-label="Dashboard actions" hidden={!isDesktop && !showNavigation}
            className={`${isDesktop || showNavigation ? "flex" : "hidden"} absolute right-2 top-full z-50 mt-1 max-h-[calc(100dvh_-_60px)] w-[min(288px,calc(100vw_-_16px))] flex-col gap-2 overflow-y-auto rounded-md border border-[var(--border-muted)] bg-[var(--bg-surface)] p-3 shadow-xl md:static md:mt-0 md:w-auto md:max-h-none md:flex-row md:items-center md:overflow-visible md:rounded-none md:border-0 md:bg-transparent md:p-0 md:shadow-none`}>
            <button type="button" className="btn-ghost flex min-h-11 items-center gap-2 text-left md:hidden" aria-label="Reconnect and refresh" title="Reconnect and refresh (reload this page)" onClick={() => window.location.reload()}>
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M1 1v5h5" /><path d="M3.51 10a5 5 0 1 0 .49-5.38L1 6" /></svg>
              <span>Reconnect and refresh</span>
            </button>
            <HeaderTooltip label="Security: computer and browser access" className="flex"><button type="button" className="btn-ghost flex min-h-11 items-center gap-2 md:min-h-8 md:w-8 md:justify-center" style={{ padding: "4px 6px" }} aria-label="Open security" onClick={() => openSecurity()}><SecurityLockIcon state="unknown" /><span className="md:sr-only">Security</span></button></HeaderTooltip>
            {localMode && !workspaceComputers && process.env.NEXT_PUBLIC_SOLO !== "1" && <HeaderTooltip label="Open workspaces" className="flex">
              <a href="/workspace/connect" onClick={() => closeNavigation()} className="btn-ghost flex min-h-11 items-center gap-2 px-2 md:min-h-8 md:w-8 md:justify-center" aria-label="Open workspaces">
                <NavigationIcon kind="switch" /><span className="md:sr-only">Workspaces</span>
              </a>
            </HeaderTooltip>}
            <p className="text-xs text-[var(--text-muted)] md:hidden">{workspaceStatus ?? (localMode ? `This computer: ${connectionStatus}` : `Cloud: ${connectionStatus}`)} · Selected terminal: {workspacePath && selectedTransportMode === "local" ? "Workspace session" : selectedTransportMode === "local" ? "Local" : selectedTransportMode === "direct" ? "P2P" : selectedTransportMode === "centrifugo" ? "Solo hub" : selectedTransportMode === "unavailable" ? "no data connection" : "none / connecting"}{connectionError ? ` · ${connectionError}` : ""}</p>
            <CopyModeSetting clipboard={sessionClipboard} className="min-h-11 md:hidden" />
            <CopyStartDetails className="md:hidden" />
            <HeaderTooltip label="FTown on GitHub" className="hidden md:flex">          <a
            href="https://github.com/fmktech/ftown"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="View ftown on GitHub"
            style={{ color: "var(--text-faint)", display: "flex", alignItems: "center", transition: "color 0.15s" }}
            onMouseEnter={(e) => (e.currentTarget.style.color = "var(--text-primary)")}
            onMouseLeave={(e) => (e.currentTarget.style.color = "var(--text-faint)")}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z"/>
            </svg>
          </a></HeaderTooltip>
          {!isDesktop && workspaceComputers && onDisconnect && <button type="button" className="btn-ghost flex min-h-11 items-center gap-2 text-left" onClick={() => { closeNavigation(); onDisconnect(); }}>
            <NavigationIcon kind="switch" /><span>Return to computers</span>
          </button>}
          <div ref={userMenuRef} hidden={!isDesktop} style={{ position: "relative" }}>
            <HeaderTooltip label={`Account: ${userId}`}>
            <button
              aria-label={`Account: ${userId}`}
              onClick={() => setShowUserMenu((v) => !v)}
              style={{
                width: 24,
                height: 24,
                borderRadius: "50%",
                background: "#444",
                border: "1px solid var(--border-muted)",
                color: "#fff",
                fontSize: 10,
                fontFamily: "var(--font-mono)",
                fontWeight: 700,
                letterSpacing: "0.04em",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 0,
                lineHeight: 1,
                transition: "border-color 0.15s, color 0.15s",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = "var(--accent-dim)";
                e.currentTarget.style.color = "var(--text-primary)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = "var(--border-muted)";
                e.currentTarget.style.color = "var(--text-muted)";
              }}
            >
              {userId.charAt(0).toUpperCase()}
            </button>
            </HeaderTooltip>
            {showUserMenu && (
              <div
                style={{
                  position: "absolute",
                  top: "calc(100% + 6px)",
                  right: 0,
                  background: "var(--bg-elevated)",
                  border: "1px solid var(--border-muted)",
                  borderRadius: 6,
                  boxShadow: "0 4px 12px rgba(0,0,0,0.4)",
                  padding: "4px 0",
                  minWidth: 160,
                  zIndex: 100,
                  fontFamily: "var(--font-mono)",
                }}
              >
                <div
                  style={{
                    padding: "6px 12px",
                    fontSize: 11,
                    color: "var(--text-muted)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: 200,
                  }}
                >
                  {userId}
                </div>
                <div style={{ height: 1, background: "var(--border-muted)", margin: "2px 0" }} />
                <CopyModeSetting clipboard={sessionClipboard} className="px-3 py-1.5" />
                <button
                  onClick={() => {
                    setShowUserMenu(false);
                    onDisconnect?.();
                  }}
                  style={{
                    display: "block",
                    width: "100%",
                    textAlign: "left",
                    padding: "6px 12px",
                    fontSize: 11,
                    color: "var(--text-faint)",
                    background: "none",
                    border: "none",
                    cursor: "pointer",
                    fontFamily: "var(--font-mono)",
                    transition: "color 0.15s, background 0.15s",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.color = "var(--status-error)";
                    e.currentTarget.style.background = "rgba(255,255,255,0.03)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.color = "var(--text-faint)";
                    e.currentTarget.style.background = "none";
                  }}
                >
                  {workspaceComputers ? "Return to computers" : localMode ? "Forget this browser" : "Disconnect"}
                </button>
              </div>
            )}
          </div>

          </nav>
        </div>
      </header>

      {lockedComputer && onConnectWorkspaceBridge && <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 py-2">
        <p role="status" className="text-sm">{lockedComputer.label} requires a fresh passkey confirmation.</p>
        <button type="button" className="btn-accent min-h-11 shrink-0 px-4" disabled={lockedComputer.connecting}
          onClick={() => onConnectWorkspaceBridge(lockedComputer.bridgeId)}>Unlock with passkey</button>
      </div>}
      {notice}
      <AppUpdateNotice />

      {/* ── CLI Token bar ── */}
      {showToken && !localMode && (
        <div
          className="shrink-0 px-4 py-3 fade-in"
          style={{
            borderBottom: "1px solid var(--border-subtle)",
            background: "var(--bg-surface)",
          }}
        >
          <div className="mb-2" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            Connect a computer:
          </div>
          <div className="flex items-center justify-between mb-2">
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              1. First time on this computer — install and start
            </span>
            <button
              className="btn-ghost"
              aria-label="Copy setup command"
              onClick={() => copyCommand("setup", connectCommand)}
              style={copiedStyle("setup")}
            >
              {copiedCommand === "setup" ? "✓ Copied" : "Copy"}
            </button>
          </div>
          <code
            style={{
              display: "block",
              fontSize: 11,
              color: "var(--text-muted)",
              background: "var(--bg-void)",
              border: "1px solid var(--border-subtle)",
              borderRadius: 4,
              padding: "6px 10px",
              fontFamily: "var(--font-mono)",
              letterSpacing: "0.02em",
            }}
          >
            {connectCommand}
          </code>
          <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 6 }}>
            Setup copies ftown into ~/.ftown and adds the ftown command to your PATH.
          </div>
          <div className="flex items-center justify-between mb-2" style={{ marginTop: 12 }}>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              2. Every start after that
            </span>
            <button
              className="btn-ghost"
              aria-label="Copy start command"
              onClick={() => copyCommand("start", startCommand)}
              style={copiedStyle("start")}
            >
              {copiedCommand === "start" ? "✓ Copied" : "Copy"}
            </button>
          </div>
          <code
            style={{
              display: "block",
              fontSize: 11,
              color: "var(--text-muted)",
              background: "var(--bg-void)",
              border: "1px solid var(--border-subtle)",
              borderRadius: 4,
              padding: "6px 10px",
              fontFamily: "var(--font-mono)",
              letterSpacing: "0.02em",
            }}
          >
            {startCommand}
          </code>
          <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 6 }}>
            Use this instead of npx — the installed copy is what lets ftown install updates from this dashboard. Open a new terminal if ftown isn't found.
          </div>
          <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 6 }}>
            After the first start, approve the computer here:{" "}
            <a href="/pair" style={{ color: "var(--accent)" }}>
              Approve a device
            </a>
          </div>
        </div>
      )}

      {/* ── Mobile Tab Bar ── */}
      {!openBoard && <div
        className="flex md:hidden shrink-0" role="tablist" aria-label="Workspace navigation" onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
          const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (Math.max(0, index) + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
          event.preventDefault(); tabs[next]?.focus(); tabs[next]?.click();
        }}
        style={{
          borderBottom: "1px solid var(--border-muted)",
          background: "var(--bg-surface)",
        }}
      >
        <button
          className={`mobile-tab ${mobileTab === "sessions" ? "mobile-tab-active" : ""}`} role="tab" tabIndex={mobileTab === "sessions" ? 0 : -1} aria-selected={mobileTab === "sessions"}
          aria-describedby={waitingCount > 0 && mobileTab !== "sessions" ? "mobile-tab-inbox-waiting" : undefined}
          onClick={() => handleMobileTabSwitch("sessions")}
        >
          Workspace{waitingCount > 0 && mobileTab !== "sessions" ? <span aria-hidden="true" className="mobile-tab-inbox-badge">{waitingCount}</span> : null}
        </button>
        {waitingCount > 0 && mobileTab !== "sessions" ? <span id="mobile-tab-inbox-waiting" className="inbox-visually-hidden">{waitingCount} waiting</span> : null}
        {selectedHasChildren && <button
          className={`mobile-tab ${mobileTab === "overview" ? "mobile-tab-active" : ""}`}
          role="tab" tabIndex={mobileTab === "overview" ? 0 : -1} aria-selected={mobileTab === "overview"} aria-controls="session-overview-panel"
          onClick={() => handleMobileTabSwitch("overview")}
        >
          Overview
        </button>}
        <button
          className={`mobile-tab ${mobileTab === "terminal" ? "mobile-tab-active" : ""}`}
          role="tab" tabIndex={mobileTab === "terminal" ? 0 : -1} aria-selected={mobileTab === "terminal"} aria-controls="session-terminal-panel"
          onClick={() => handleMobileTabSwitch("terminal")}
        >
          Terminal
        </button>
        {sidePaneOpen && <button className={`mobile-tab ${mobileTab === "preview" ? "mobile-tab-active" : ""}`} role="tab" tabIndex={mobileTab === "preview" ? 0 : -1} aria-selected={mobileTab === "preview"} aria-controls="session-preview-panel" onClick={() => { if (!previewOpen && !attentionShown) { if (openAttentionId) setOpenAttentionFront(true); else if (paneItemId) setOpenAttention({ id: paneItemId, front: true }); } handleMobileTabSwitch("preview"); }}>{attentionShown || openAttentionPane === "shown" || !previewOpen ? "Waiting" : "Preview"}</button>}
        {reviewOpen && <button className={`mobile-tab ${mobileTab === "review" ? "mobile-tab-active" : ""}`} role="tab" tabIndex={mobileTab === "review" ? 0 : -1} aria-selected={mobileTab === "review"} aria-controls="session-review-panel" onClick={() => handleMobileTabSwitch("review")}>PR review</button>}
      </div>}

      {/* ── Main Layout ── */}
      <div className="flex-1 flex min-h-0">
        {/* Sidebar */}
        <aside
          id="dashboard-sidebar"
          aria-hidden={!isDesktop && (inboxOpen || !!openBoard)}
          className={`dashboard-sidebar shrink-0 flex-col ${mobileTab === "sessions" && !inboxOpen && !openBoard ? "flex" : "hidden"} md:flex`}
          style={{
            "--dashboard-sidebar-width": `${sidebarCollapsed ? 60 : sidebarWidth}px`,
            borderRight: "1px solid var(--border-subtle)",
            background: "var(--bg-surface)",
            overflow: "hidden",
            position: "relative",
            transition: sidebarResizeRef.current ? "none" : "width 0.2s ease",
          } as CSSProperties}
        >
          <SessionInboxTrigger count={waitingCount} collapsed={isDesktop && sidebarCollapsed} open={inboxOpen} onOpen={() => { setOpenBoard(null); setInboxOpen(true); }} buttonRef={inboxTriggerRef} />
          <div
            className="shrink-0 hidden md:flex items-center"
            style={{
              height: 36,
              borderBottom: "1px solid var(--border-subtle)",
              padding: sidebarCollapsed ? "0" : "0 16px",
              justifyContent: sidebarCollapsed ? "center" : "space-between",
            }}
          >
            {sidebarCollapsed ? (
              <button
                onClick={toggleSidebar}
                title="Expand sidebar"
                aria-label="Expand sidebar"
                aria-expanded={!sidebarCollapsed}
                aria-controls="dashboard-sidebar"
                style={{
                  background: "none",
                  border: "none",
                  cursor: "pointer",
                  color: "var(--text-muted)",
                  fontSize: 14,
                  padding: "2px 4px",
                  fontFamily: "var(--font-mono)",
                  lineHeight: 1,
                }}
                onMouseEnter={(e) => (e.currentTarget.style.color = "var(--text-primary)")}
                onMouseLeave={(e) => (e.currentTarget.style.color = "var(--text-muted)")}
              >
                »
              </button>
            ) : (
              <>
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    letterSpacing: "0.12em",
                    textTransform: "uppercase",
                    color: "var(--text-muted)",
                  }}
                >
                  Projects
                </span>
                <div className="flex items-center gap-2">
                  <span
                    style={{
                      fontSize: 10,
                      color: "var(--text-faint)",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {sessions.length}
                  </span>
                  <button
                    onClick={toggleSidebar}
                    title="Collapse sidebar"
                    aria-label="Collapse sidebar"
                    aria-expanded={!sidebarCollapsed}
                    aria-controls="dashboard-sidebar"
                    style={{
                      background: "none",
                      border: "none",
                      cursor: "pointer",
                      color: "var(--text-faint)",
                      fontSize: 14,
                      padding: "2px 4px",
                      fontFamily: "var(--font-mono)",
                      lineHeight: 1,
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.color = "var(--text-primary)")}
                    onMouseLeave={(e) => (e.currentTarget.style.color = "var(--text-faint)")}
                  >
                    «
                  </button>
                </div>
              </>
            )}
          </div>

          {!isDesktop && mobileTab === "sessions" && selectedSession && <section aria-label="Selected session header" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1">
            <span className="min-w-0 flex-1 truncate text-xs">{selectedSession.name || selectedSession.prompt?.slice(0, 48) || "Selected session"}</span><BridgeBadge full bridge={bridgeIdentities.get(selectedSession.bridgeId)} />{sessionHeaderActions}
          </section>}
          <div className="flex-1 overflow-y-auto">
            {!connecting && (["loading", "failed"] as const).map(state => {
              const computers = readyBridges.filter(bridge => missingLists.get(bridge.bridgeId) === state), names = computers.map(bridge => bridgeIdentities.get(bridge.bridgeId)?.name || bridge.hostname);
              return names.length > 0 && <MissingLists key={state} names={names} loading={state === "loading"} onRetry={() => { for (const bridge of computers) refreshSessions(bridge.bridgeId); }} />;
            })}
            <SessionList
              offlineBridges={offlineBridges} emptyText={connecting ? "Connecting…" : hasBridges && listing === "silent" ? "The computers did not answer. Reconnect to try again." : undefined}
              boards={{ projects: projectDirectory.projects, activeProjectId: openBoard?.id,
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
              }}
              upgradedBridges={upgradedBridges}
              bridgeIdentities={bridgeIdentities}
              projectBridges={projectBridges}
              projectComputers={securityBridges.filter(b => workspaceById?.has(b.bridgeId) || b.security.status !== "revoked").map(b => ({ id: b.bridgeId, label: b.label || b.bridgeId }))}
              onProjectBridgesChange={(project, ids) => setPlacements(previous => {
                const next = new Map(previous);
                if (ids === undefined) next.delete(project); else next.set(project, ids);
                return Array.from(next);
              })}
              projectStorageKey={`ftown:projects:${accountId ?? userId}`}
              onAddSession={hasBridges ? (projectName, parent) => {
                setSessionDefaults({ projectName, ...(parent && { parentSessionId: parent.id, parentBridgeId: parent.bridgeId, bridgeId: parent.bridgeId, shellType: parent.shellType }) });
                setShowNewSession(true);
              } : undefined}
              onHiddenProjectsChange={setHiddenProjects}
              sessions={sessions}
              selectedSessionId={openBoard ? null : selectedSessionId}
              onSelectSession={handleSelectSession}
              onReviewPullRequest={handleReviewPullRequest}
              onRenameSession={renameSession}
              onMoveSessionToProject={moveSessionToProject}
              onStopSession={requestStop}
              onRemoveSession={requestRemove}
              onCloneSession={handleCloneSession}
              onSetSessionParent={setSessionParent}
              onReorderSessions={handleReorderSessions}
              sessionActivity={sessionActivity}
              lastActivity={lastActivity}
              collapsed={isDesktop && sidebarCollapsed}
              onHandoff={handleHandoff}
              onDismissBlock={dismissSessionBlock}
            />
          </div>
          {!sidebarCollapsed && (
            <div
              role="separator"
              aria-label="Resize sidebar"
              aria-orientation="vertical"
              aria-valuemin={MIN_SIDEBAR_WIDTH}
              aria-valuemax={MAX_SIDEBAR_WIDTH}
              aria-valuenow={sidebarWidth}
              tabIndex={0}
              onPointerDown={handleSidebarResizeStart}
              onPointerMove={handleSidebarResizeMove}
              onPointerUp={(event) => finishSidebarResize(event.currentTarget, event.pointerId)}
              onPointerCancel={(event) => finishSidebarResize(event.currentTarget, event.pointerId)}
              onLostPointerCapture={() => finishSidebarResize()}
              onKeyDown={handleSidebarResizeKeyDown}
              onDoubleClick={() => updateSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
              className="sidebar-resize-handle hidden md:block"
              title="Drag to resize · double-click to reset"
            />
          )}
        </aside>

        {/* Terminal area */}
        <main aria-hidden={!isDesktop && mobileTab === "sessions" && !inboxOpen && !openBoard} className={`flex-1 flex-col min-h-0 min-w-0 ${mobileTab !== "sessions" || inboxOpen || openBoard ? "flex" : "hidden"} md:flex`}>
          {openBoard && <ProjectBoardPanel key={`${openBoard.id}:${openBoard.bridgeId}`} project={openBoard} onOpenUpdates={() => setUpdateBridgeId(openBoard.bridgeId)}
            unavailableMessage={connectionStatus !== "connected" ? "Dashboard disconnected" : activeBridgeIds.has(openBoard.bridgeId) ? (accountId ? "Home computer online · no data connection" : "Waiting for a secure connection to the home computer") : "Home computer offline"}
            online={updateIds.includes(openBoard.bridgeId)} connection={connections.get(openBoard.bridgeId)}
            bridgeNames={new Map(securityBridges.filter(b => workspaceById?.has(b.bridgeId) || b.security.status !== "revoked").map(b => [b.bridgeId, bridgeIdentities.get(b.bridgeId)?.name ?? (b.label || b.bridgeId)]))}
            onOpenSession={handleSelectSession}
            onLaunch={ticketId => {
              setLaunchTicket({ project: openBoard, ticketId });
              setSessionDefaults({ projectName: openBoard.name, source: `ticket:${ticketId}` });
              setShowNewSession(true);
            }}
            send={rpc.sendCommand} sessions={sessions} attentionIds={new Set(openAttentionBySession.keys())}
            cacheKey={`ftown:board:${accountId ?? userId}:${openBoard.bridgeId}:${openBoard.id}`} close={() => {
              const trigger = document.querySelector<HTMLButtonElement>('#dashboard-sidebar button[aria-pressed="true"][data-project-board]');
              setOpenBoard(null);
              if (!isDesktop) setMobileTab("sessions");
              requestAnimationFrame(() => trigger?.focus());
              scheduleTerminalRenderAdjustment();
            }} />}
          <SessionInboxPage entries={inbox} describeClosed={describeClosed} open={inboxOpen}
            notificationSettings={workspaceComputers && <WorkspaceNotifications key={userId} workspaceId={userId}
              entries={inbox} waitingCount={waitingCount} openInbox={openInboxFromNotification} />} onClose={() => { restoreInboxFocusRef.current = true; setInboxOpen(false); scheduleTerminalRenderAdjustment(); }}
            onOpenSession={id => { focusOpenedSessionRef.current = true; handleSelectSession(id); scheduleTerminalRenderAdjustment(); }} onDismiss={entry => clearSessionAttention(entry.session.id, entry.notice)} onReply={replyToInbox} onAnswer={answerInbox} />
          <div ref={workspaceFocusRef} role="region" aria-label={`Session workspace: ${selectedSession?.name || selectedSession?.prompt?.slice(0, 48) || "Session"}`} tabIndex={-1} className="relative min-h-0 min-w-0 flex-1 flex-col focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]" style={{ display: inboxOpen || openBoard ? "none" : "flex" }} aria-hidden={inboxOpen || !!openBoard}>
          <SessionWorkspace computerName={selectedSession ? bridgeIdentities.get(selectedSession.bridgeId)?.name : undefined} visible={!openBoard && !inboxOpen && (isDesktop || mobileTab !== "sessions")} onUsageVisibilityChange={setUsageViewSessionId} session={selectedSession} sessions={sessions} activity={selectedSessionId ? sessionActivity.get(selectedSessionId) : undefined} activityBySession={sessionActivity} openAttentionBySession={openAttentionBySession} idleSince={idleSince} client={client} userId={userId} readable={!!selectedSession && !selectedOffline && commandReadyIds.has(selectedSession.bridgeId)} offlineNotice={selectedOfflineNotice} securityGeneration={securityGeneration} sendCommand={rpc.sendCommand} open={previewOpen} onClose={() => setPreviewOpen(false)} isDesktop={isDesktop} mobileTab={mobileTab} onMobileTab={handleMobileTabFallback} sessionActivation={sessionActivation} onRefit={refitPreviewTerminal} reviewOpen={reviewOpen} reviewActivation={reviewChoice.activation} onCloseReview={closeReview} onHandoff={handleHandoff} attentionEntries={inbox} openAttentionId={openAttentionId} openAttentionFront={openAttention?.front ?? true} onOpenAttentionChange={handleOpenAttentionChange} onOpenAttentionFront={setOpenAttentionFront} onOpenAttentionPane={setOpenAttentionPane} onDismissAttention={dismissChildAttention} onReplyAttention={replyChildAttention} onAnswerAttention={answerChildAttention} onOpenSessionById={handleSelectSession} describeClosed={describeClosed} attention={paneEntry ? { entry: paneEntry, onDraft: onWaitingDraft, shown: attentionShown, onShow: showAttention, onHide: hideAttention, onDismiss: entry => clearSessionAttention(entry.session.id, entry.notice), onReply: replyToInbox, onAnswer: answerInbox } : undefined}>
          <Terminal
            key={selectedComputer?.bridgeId}
            connection={selectedComputer?.terminalGeneration}
            workspacePath={workspacePath}
            ref={terminalRef}
            transport={transport}
            sessionId={selectedSessionId}
            bridgeId={selectedSession?.bridgeId ?? null}
            isRunning={selectedSession?.status === "running" && !selectedOffline}
            offlineNotice={selectedOfflineNotice}
            waiting={selectedComputer?.waiting}
            onHurry={onHurryComputer && selectedComputer ? () => onHurryComputer(selectedComputer.bridgeId) : undefined}
            bridgeIdentity={selectedSession ? bridgeIdentities.get(selectedSession.bridgeId) : undefined}
            headerActions={sessionHeaderActions}
            phoneBar={phoneSessionBar}
            sessionName={selectedSession?.name ?? selectedSession?.prompt?.slice(0, 48) ?? null}
            pullRequestUrl={selectedSession?.pullRequestUrl}
            usage={selectedSessionId ? sessionActivity.get(selectedSessionId)?.usage : undefined}
            persistedUsage={selectedSession?.usage}
            onMobileTap={() => mobileControlRef.current?.focusInput()}
            shellType={selectedSession?.shellType}
            onInterrupt={handleTerminalInterrupt}
            clipboard={sessionClipboard}
          />
          {selectedSessionId && (
            <MobileControlBar ref={mobileControlRef} onSendInput={(data) => terminalRef.current?.sendInput(data)} onPaste={handleMobilePaste} onHostPaste={hostPasteAvailable ? handleHostPaste : undefined} onSelectText={handleMobileSelectText} />
          )}
          </SessionWorkspace>
          </div>
        </main>

      </div>

      {showBridges && <BridgesDialog computers={securityBridges.filter(b => workspaceById?.has(b.bridgeId) || b.security.status !== "revoked").map(b => {
        const workspaceComputer = workspaceById?.get(b.bridgeId);
        const gateway = peerRoutes.get(b.bridgeId)?.gateway;
        return {
          id: b.bridgeId, number: bridgeIdentities.get(b.bridgeId)?.number, label: workspaceComputer?.label || bridgeIdentities.get(b.bridgeId)?.name || b.label || b.bridgeId,
          connection: commandReadyIds.has(b.bridgeId) ? "ready" : b.security.status, update: updates.get(b.bridgeId),
          via: gateway && (bridgeIdentities.get(gateway)?.name || gateway), lastSeen: peerLastSeen?.get(b.bridgeId),
          workspaceComputer,
          online: workspaceComputer ? workspaceComputer.online || null : directlyReachableBridgeIds.has(b.bridgeId) || gateway ? true : connectionStatus === "connected" ? activeBridgeIds.has(b.bridgeId) : null,
          ready: commandReadyIds.has(b.bridgeId),
          noDataConnection: !!accountId && activeBridgeIds.has(b.bridgeId) && !directlyReachableBridgeIds.has(b.bridgeId) && !commandReadyIds.has(b.bridgeId),
        };
      })} resources={resourcesByBridge} close={() => setShowBridges(false)}
        sessions={projectSessions} activity={sessionActivity} openSession={id => { setShowBridges(false); handleSelectSession(id); }}
        connect={onConnectWorkspaceBridge}
        create={id => { setShowBridges(false); handleCreateSessionOnBridge(id); }}
        skills={() => setShowSkills(true)} instructions={setInstructionBridge} updates={setUpdateBridgeId} security={openSecurity}
        routing={setModelRoutingBridgeId} />}
      <SecurityPanel open={showSecurity} onClose={() => setShowSecurity(false)} bridges={securityBridges}
        currentEndpointId={securityRuntime?.identity.endpoint.id ?? null} currentComputerIds={currentComputerIds} execute={executeSecurity}
        initialBridgeId={securityBridgeId} workspaceDeviceActions={workspaceDeviceActions}
        workspaceAccess={workspaceRoster && workspaceComputers && workspaceEndpointId ? { roster: workspaceRoster, computers: workspaceComputers, currentEndpointId: workspaceEndpointId } : undefined} />
      {showSkills && <SkillsPage send={rpc.sendCommand} close={() => setShowSkills(false)}
        computers={securityBridges.filter(b => workspaceById?.has(b.bridgeId) || b.security.status !== "revoked").map(b => ({ id: b.bridgeId, ready: commandReadyIds.has(b.bridgeId), control: canReply(b.bridgeId),
          name: workspaceById?.get(b.bridgeId)?.label || bridgeIdentities.get(b.bridgeId)?.name || b.label || b.bridgeId, version: updates.get(b.bridgeId)?.status?.currentVersion }))} />}
      {instructionBridge && <InstructionsDialog bridgeId={instructionBridge} name={bridgeIdentities.get(instructionBridge)?.name || instructionBridge}
        send={rpc.sendCommand} close={() => setInstructionBridge(null)} />}
      {updateBridgeId && <BridgeUpdatesDialog open name={computerName(updateBridgeId, bridgeIdentities, bridges)}
        view={updates.get(updateBridgeId)} onClose={() => setUpdateBridgeId(null)} onCheck={() => void updates.check(updateBridgeId, true)} onUpdate={() => void updates.update(updateBridgeId)} />}
      {modelRoutingBridgeId && <ModelRoutingDialog open bridgeId={modelRoutingBridgeId} name={computerName(modelRoutingBridgeId, bridgeIdentities, bridges)}
        send={rpc.sendCommand} onClose={() => setModelRoutingBridgeId(null)} />}
      {confirming && confirmTarget && confirmOpen && <SessionConfirmDialog key={`${confirming.action}:${confirming.sessionId}`} action={confirming.action} sessionId={confirmTarget.id}
        name={confirmTarget.name || confirmTarget.prompt?.slice(0, 36) || "Session"} running={confirmLive}
        working={["thinking", "tool_use"].includes(sessionActivity.get(confirmTarget.id)?.activity ?? "")}
        offlineComputer={offlineBridges.has(confirmTarget.bridgeId) ? bridgeIdentities.get(confirmTarget.bridgeId)?.name || confirmTarget.bridgeId : undefined}
        onConfirm={() => (confirming.action === "stop" ? stopSession : handleRemoveSession)(confirmTarget.id)} onClose={() => setConfirming(null)} />}
      <SessionJump sessions={projectSessions} activity={sessionActivity} offlineBridges={offlineBridges} selectedSessionId={openBoard || inboxOpen ? null : selectedSessionId}
        waitingIds={jumpIds}
        projects={projectDirectory.projects} projectOf={projectOf} computerOf={session => bridgeIdentities.get(session.bridgeId)?.name || session.bridgeId}
        onSelect={id => { moveFocusAfterHideRef.current = true; handleSelectSession(id); scheduleTerminalRenderAdjustment(); }}
        onNewSession={hasBridges ? () => setShowNewSession(true) : undefined}
        onOpenInbox={() => { setOpenBoard(null); setInboxOpen(true); }}
        onOpenBoard={id => { setInboxOpen(false); setOpenBoard(projectDirectory.projects.find(project => project.id === id) ?? null); }} />
      <NewSessionModal
        isOpen={showNewSession}
        onClose={() => { setShowNewSession(false); setSessionDefaults(undefined); setLaunchTicket(null); }}
        onSubmit={handleCreateSession}
        bridges={readyBridges} upgradedBridges={upgradedBridges}
        hostedProjects={projectDirectory.projects.map(p => p.name)} createProjectBoard={projectDirectory.ensureForSession}
        projectBridges={projectBridges}
        resourcesByBridge={resourcesByBridge}
        sessions={sessions}
        defaults={sessionDefaults}
        sendCommand={rpc.sendCommand}
      />
      {/* Portals to document.body, but React events still bubble through this tree: keep it a direct child of the root, which has no handlers. */}
      <TerminalCopySheet open={copySheetText !== null} text={copySheetText ?? ""} onClose={handleCopySheetClose} />

    </div>
    </PullRequestStatusProvider>
  );
}
