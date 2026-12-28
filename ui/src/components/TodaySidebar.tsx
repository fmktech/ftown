"use client";

import { type CSSProperties, type KeyboardEvent, type PointerEvent, useCallback, useEffect, useRef } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { BridgeBadge } from "./BridgeBadge";
import { DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, SIDEBAR_KEYBOARD_STEP, clampSidebarWidth, sidebarWidthFromDrag } from "@/lib/sidebar-width";
import { MissingLists } from "./MissingLists";
import { SelectedSessionActions } from "./SelectedSessionActions";
import { SessionInboxTrigger } from "./SessionInbox";
import { SessionListView } from "./SessionList";
import { usePersistentState } from "@/lib/use-persistent-state";

/** The list of projects and sessions beside the terminal; the first tab on a phone. */
export function TodaySidebar({ c }: { c: DashboardController }) {
  const {
    boards, bridgeIdentities, changeProjectBridges, connecting, dismissSessionBlock, handleCloneSession, handleHandoff, handleReorderSessions, handleReviewPullRequest,
    handleSelectSession, hasBridges, inboxOpen, inboxTriggerRef, isDesktop, lastActivity, listing, missingLists, mobileTab, offlineBridges, openBoard, projectBridges,
    projectGroups, readyBridges, refreshSessions, renameSession, requestRemove, requestStop, securityBridges, selectedSession, selectedSessionId, sessionActivity,
    sessions, setInboxOpen, setOpenBoard, setSessionDefaults, setSessionParent, setShowNewSession, terminalRef, upgradedBridges, waitingCount, workspaceById,
  } = c;
  const [sidebarCollapsed, setSidebarCollapsed] = usePersistentState<boolean>("ftown:sidebarCollapsed", false);
  const [storedSidebarWidth, setStoredSidebarWidth] = usePersistentState<number>("ftown:sidebarWidth", DEFAULT_SIDEBAR_WIDTH);
  const sidebarWidth = clampSidebarWidth(storedSidebarWidth);
  const sidebarResizeRef = useRef<{
    pointerId: number;
    startClientX: number;
    startWidth: number;
    previousCursor: string;
    previousUserSelect: string;
  } | null>(null);
  const sidebarRefitFrameRef = useRef<number | null>(null);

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
        <span className="min-w-0 flex-1 truncate text-xs">{selectedSession.name || selectedSession.prompt?.slice(0, 48) || "Selected session"}</span><BridgeBadge full bridge={bridgeIdentities.get(selectedSession.bridgeId)} /><SelectedSessionActions c={c} />
      </section>}
      <div className="flex-1 overflow-y-auto">
        {!connecting && (["loading", "failed"] as const).map(state => {
          const computers = readyBridges.filter(bridge => missingLists.get(bridge.bridgeId) === state), names = computers.map(bridge => bridgeIdentities.get(bridge.bridgeId)?.name || bridge.hostname);
          return names.length > 0 && <MissingLists key={state} names={names} loading={state === "loading"} onRetry={() => { for (const bridge of computers) refreshSessions(bridge.bridgeId); }} />;
        })}
        <SessionListView
          offlineBridges={offlineBridges} emptyText={connecting ? "Connecting…" : hasBridges && listing === "silent" ? "The computers did not answer. Reconnect to try again." : undefined}
          groups={projectGroups} boards={boards}
          upgradedBridges={upgradedBridges}
          bridgeIdentities={bridgeIdentities}
          projectBridges={projectBridges}
          projectComputers={securityBridges.filter(b => workspaceById?.has(b.bridgeId) || b.security.status !== "revoked").map(b => ({ id: b.bridgeId, label: b.label || b.bridgeId }))}
          onProjectBridgesChange={changeProjectBridges}
          onAddSession={hasBridges ? (projectName, parent) => {
            setSessionDefaults({ projectName, ...(parent && { parentSessionId: parent.id, parentBridgeId: parent.bridgeId, bridgeId: parent.bridgeId, shellType: parent.shellType }) });
            setShowNewSession(true);
          } : undefined}
          sessions={sessions}
          selectedSessionId={openBoard ? null : selectedSessionId}
          onSelectSession={handleSelectSession}
          onReviewPullRequest={handleReviewPullRequest}
          onRenameSession={renameSession}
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
  );
}
