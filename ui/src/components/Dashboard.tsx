"use client";

import { AppUpdateNotice } from "./AppUpdateNotice";
import { AttentionDraftsProvider } from "./AttentionDrafts";
import { ConnectComputerBar } from "./ConnectComputerBar";
import { DashboardDialogs } from "./DashboardDialogs";
import { OpenBoard } from "./OpenBoard";
import { PhoneTabs } from "./PhoneTabs";
import { PullRequestStatusProvider } from "./PullRequestStatusProvider";
import { type InboxEntry, SessionInboxPage } from "./SessionInbox";
import { SessionStage } from "./SessionStage";
import { OwnIds } from "@/lib/own-id";
import { TerminalCopySheet } from "./TerminalCopySheet";
import { TodayHeader } from "./TodayHeader";
import { TodaySidebar } from "./TodaySidebar";
import { WorkspaceNotifications } from "./WorkspaceNotifications";
import { type DashboardProps, useDashboardController } from "@/hooks/dashboard/useDashboardController";
import { useMapView } from "@/hooks/dashboard/useMapView";
import { useLook } from "@/lib/look";
import { KeptWorktreesNotice } from "./KeptWorktreesNotice";
import { MapNotice } from "./MapNotice";

export { deriveCurrentComputerIds } from "@/hooks/dashboard/useComputers";
export { trackIdleSince } from "@/hooks/dashboard/useDashboardController";

/** One page: what it knows and does is in the controller, this is where its parts stand. */
export function Dashboard(props: DashboardProps) {
  const view = useMapView(props.accountId ?? props.userId);
  const c = useDashboardController(props, view);
  const {
    accountId, actionError, activeBridgeIds, answerInbox, boardLinkError, bridgeIdentities, clearActionError, clearSessionAttention, commandReadyIds, connectionStatus, connections, copySheetText,
    describeClosed, focusOpenedSessionRef, handleCopySheetClose, handleSelectSession, inbox, inboxOpen, isDesktop, lockedComputer, mobileTab, notice,
    onConnectWorkspaceBridge, openAttentionBySession, openBoard, openInboxFromNotification, projectSessions, readyBridges, replyToInbox, restoreInboxFocusRef, rootRef,
    rpc, scheduleTerminalRenderAdjustment, securityBridges, sessions, shownInbox, setBoardLinkError, setInboxOpen, setLaunchTicket, setMobileTab, setOpenBoard, setSessionDefaults,
    setShowNewSession, setUpdateBridgeId, updateIds, userId, waitingCount, workspaceById, workspaceComputers,
  } = c;
  /** The map is the page. Header, tabs and list are left out at their place, so that the terminal keeps its own. */
  const map = view.Face !== null || view.waiting;
  useLook(!map);
  const covered = map && view.atMap && !openBoard;
  const inboxPage = { entries: inbox, describeClosed, onReply: replyToInbox, onAnswer: answerInbox,
    notificationSettings: workspaceComputers && <WorkspaceNotifications key={userId} workspaceId={userId}
      entries={shownInbox} waitingCount={view.count ?? waitingCount} openInbox={openInboxFromNotification} />,
    onClose: () => { restoreInboxFocusRef.current = true; setInboxOpen(false); scheduleTerminalRenderAdjustment(); },
    onOpenSession: (id: string) => { focusOpenedSessionRef.current = true; handleSelectSession(id); scheduleTerminalRenderAdjustment(); },
    onDismiss: (entry: InboxEntry) => clearSessionAttention(entry.session.id, entry.notice) };
  return (
    <AttentionDraftsProvider keep={c.keepBegun}>
    <PullRequestStatusProvider send={rpc.sendCommand} sessions={projectSessions} readyBridgeIds={readyBridges.map(b => b.bridgeId)} connected={connectionStatus === "connected" || commandReadyIds.size > 0}>
    <div
      ref={rootRef}
      className="clear-edges h-dvh flex flex-col"
      data-map={map || undefined}
      style={{ background: "var(--bg-void)" }}
    >
      {map && <div aria-hidden="true" className="clock-strip" />}
      {[{ words: actionError, close: clearActionError }, { words: boardLinkError, close: () => setBoardLinkError("") }].map(({ words, close }, place) => words &&
        <div key={place} role="alert" className="flex justify-between p-2 text-sm" style={map ? undefined : { paddingTop: "max(8px, var(--safe-top))" }}>{words}
          <button className="btn-ghost" onClick={close}>Dismiss</button></div>)}
      <KeptWorktreesNotice list={c.keptWorktrees} onClose={c.forgetKeptWorktrees} map={map} />
      {map ? null : <TodayHeader c={c} onMap={view.turnOn} />}

      {lockedComputer && onConnectWorkspaceBridge && <div data-beside="" className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 py-2">
        <p role="status" className="text-sm">{lockedComputer.label} requires a fresh passkey confirmation.</p>
        <button type="button" className="btn-accent min-h-11 shrink-0 px-4" disabled={lockedComputer.connecting}
          onClick={() => onConnectWorkspaceBridge(lockedComputer.bridgeId)}>Unlock with passkey</button>
      </div>}
      {notice}
      <AppUpdateNotice quiet={map} />
      <MapNotice view={view} account={accountId ?? userId} quiet={c.selectedSessionId !== null} />

      <ConnectComputerBar c={c} onClose={map ? () => c.setShowToken(false) : undefined} />

      {map ? null : <PhoneTabs c={c} />}

      {/* ── Main Layout ── */}
      <div className="flex-1 flex min-h-0">
        {map ? view.Face && <view.Face c={c} view={view} hidden={!covered} inbox={inboxPage} /> : <TodaySidebar c={c} />}

        {/* Terminal area */}
        <main aria-hidden={map ? covered || view.waiting : !isDesktop && mobileTab === "sessions" && !inboxOpen && !openBoard} className={`flex-1 ${c.pair && !openBoard ? "" : "flex-col "}min-h-0 min-w-0 ${map ? covered || view.waiting ? "hidden" : "flex" : `${mobileTab !== "sessions" || inboxOpen || openBoard ? "flex" : "hidden"} md:flex`}`}>
          {openBoard && <OpenBoard key={`${openBoard.id}:${openBoard.bridgeId}`} project={openBoard} start={c.boardStart} onRead={c.notePostsRead} onOpenUpdates={() => setUpdateBridgeId(openBoard.bridgeId)}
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
          {/* The settings also send the notifications and set the badge: they are on the page once, here or in the panel of the map. */}
          <SessionInboxPage {...inboxPage} notificationSettings={map && inboxOpen ? undefined : inboxPage.notificationSettings} open={inboxOpen && !map} />
          <SessionStage c={c} hidden={covered} frame={view.frame} />
          {c.sides.ids[1] && <OwnIds.Provider value="b-"><SessionStage c={c} hidden={covered} frame={view.frame} place={1} /></OwnIds.Provider>}
        </main>

      </div>

      <DashboardDialogs c={c} />
      {/* Portals to document.body, but React events still bubble through this tree: keep it a direct child of the root, which has no handlers. */}
      <TerminalCopySheet open={copySheetText !== null} text={copySheetText ?? ""} onClose={handleCopySheetClose} />

    </div>
    </PullRequestStatusProvider>
    </AttentionDraftsProvider>
  );
}
