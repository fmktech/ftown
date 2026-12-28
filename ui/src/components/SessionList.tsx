"use client";

import { BridgeBadge, type BridgeIdentity } from "./BridgeBadge";
import { useState, useRef, useEffect, useCallback, useMemo, type ReactElement } from "react";
import { Session } from "@/types";
import { useProjectGroups, type ProjectGroups, type ProjectGroupsInput } from "@/hooks/dashboard/useProjectGroups";
import { buildSessionTree, flattenSessionTree } from "@/lib/session-tree";
import { ProjectMenu, useProjectDialogs, useSessionMenu } from "./SessionMenus";
import { SessionActivity } from "@/hooks/useAllSessionEvents";
import { sessionLineage } from "@/lib/session-lineage";
import { getSessionDropZone, resolveSessionDrop, type SessionDropZone } from "@/lib/session-drop";
import { usePersistentState, stringSetCodec } from "@/lib/use-persistent-state";
import { parsePullRequestUrl } from "@/lib/pull-request-url";
import { HarnessIcon } from "./HarnessIcon";
import { LastActivityAge } from "./LastActivityAge";
import type { LastActivity } from "@/lib/last-activity";
import { SessionRowStatus, sessionRowStatus } from "./SessionRowStatus";
import { formatCardRollup, rollupChildCards } from "./SessionCardChip";
import { PullRequestBadgePlaceholder, PullRequestLink } from "./PullRequestLink";

export function SessionAccountBadge({ account, narrow = false }: { account?: string; narrow?: boolean }) {
  if (!account || account === "default") return null;
  return <span aria-label={`Account: ${account}`} title={`Account: ${account}`}
    className={`${narrow ? "max-w-16" : "max-w-28"} inline-block shrink-0 truncate rounded border border-[var(--border-muted)] bg-[var(--bg-base)] px-1.5 py-px font-mono text-[10px] leading-4 text-[var(--text-muted)]`}>{account}</span>;
}

interface SessionListProps extends ProjectGroupsInput {
  upgradedBridges?: ReadonlySet<string>;
  bridgeIdentities?: ReadonlyMap<string, BridgeIdentity>;
  bridges?: import("@/hooks/useBridges").BridgeInfo[];
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onReviewPullRequest?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, name: string) => void;
  onStopSession?: (sessionId: string) => void;
  onRemoveSession?: (sessionId: string, onlyIfFinished?: boolean) => void;
  onCloneSession?: (session: Session) => void;
  onSetSessionParent?: (sessionId: string, parentSessionId: string | null) => void | Promise<void>;
  onReorderSessions?: (orderedIds: string[]) => void;
  projectComputers?: Array<{ id: string; label: string }>;
  onAddSession?: (project: string, parent?: Session) => void;
  onHiddenProjectsChange?: (projects: Set<string>) => void;
  sessionActivity?: Map<string, SessionActivity>;
  lastActivity?: ReadonlyMap<string, LastActivity>;
  collapsed?: boolean;
  onHandoff?: (sessionId: string, input: { shellType?: string; model?: string; name?: string }) => Promise<void>;
  onDismissBlock?: (session: Session) => Promise<void>;
  /** Why the list is empty, when that is not because there are no sessions. */
  emptyText?: string;
}

type DragState =
  | { kind: "project"; id: string }
  | { kind: "session"; id: string; bridgeId: string };

interface SessionRowTreeProps {
  depth: number;
  hasChildren: boolean;
  isCollapsed: boolean;
  descendantCount: number;
  onToggleCollapse: () => void;
}

const EMPTY_ID_SET: Set<string> = new Set();

/** The list with a project model of its own. Where the model is shared, `SessionListView` takes it. */
export function SessionList(props: SessionListProps) {
  const groups = useProjectGroups(props);
  const { onHiddenProjectsChange } = props;
  useEffect(() => { onHiddenProjectsChange?.(groups.hiddenProjects); }, [groups.hiddenProjects, onHiddenProjectsChange]);
  return <SessionListView {...props} groups={groups} />;
}

export function SessionListView({
  groups,
  boards, upgradedBridges, sessions, bridgeIdentities, onAddSession, projectBridges, projectComputers = [], onProjectBridgesChange,
  selectedSessionId,
  onSelectSession,
  onReviewPullRequest,
  onRenameSession,
  onStopSession,
  onRemoveSession,
  onCloneSession,
  onSetSessionParent,
  onReorderSessions,
  sessionActivity,
  lastActivity,
  collapsed,
  onHandoff,
  onDismissBlock,
  offlineBridges,
  emptyText,
}: Omit<SessionListProps, "onHiddenProjectsChange" | "onMoveSessionToProject" | "projectStorageKey"> & { groups: ProjectGroups }) {
  const { projects, locations, visibleProjects, hiddenProjects, collapsedProjects, setCollapsedProjects, moveError, setMoveError, canMoveToProject, moveToProject, reorderProject, toggleProject } = groups;
  const { menuSessionId, openMenu, startEditing, sessionMenu } = useSessionMenu({ groups, onAddSession, onRenameSession, onReviewPullRequest, onStopSession, onRemoveSession, onCloneSession, onHandoff, onDismissBlock, offlineBridges });
  const projectDialogs = useProjectDialogs({ groups, boards, upgradedBridges, projectComputers, projectBridges, onProjectBridgesChange });
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [dragOverZone, setDragOverZone] = useState<SessionDropZone | null>(null);
  const [projectMenu, setProjectMenu] = useState<{ project: string; anchor: HTMLButtonElement } | null>(null);
  const closeProjectMenu = useCallback(() => setProjectMenu(null), []);
  const [collapsedSessions, setCollapsedSessions] = usePersistentState<Set<string>>(
    "ftown:collapsedSessions",
    EMPTY_ID_SET,
    stringSetCodec,
  );
  const dragRef = useRef<DragState | null>(null);
  // Inline opacity React rendered on the dragged row, restored on drag end —
  // hardcoding "1" would permanently clear the 0.55 dim on finished rows.
  const dragStartOpacity = useRef<string>("");
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFired = useRef(false);
  // Parent ids whose subtree has already had the default-collapse applied. A
  // parent the user later expands stays expanded because it is never reprocessed;
  // this is persisted so reloads honor that choice instead of re-folding it.
  const seenParentsRef = useRef<Set<string>>(new Set());
  const collapseDefaultsReadyRef = useRef(false);
  // seenParents stays a manually-persisted ref (not usePersistentState): the
  // default-collapse effect below must see the restored set synchronously in
  // the same mount commit, which state-based hydration cannot guarantee.
  useEffect(() => {
    try {
      const raw = localStorage.getItem("ftown:seenParents");
      if (raw) seenParentsRef.current = new Set(JSON.parse(raw));
    } catch { /* ignore */ }
    // Gate the default-collapse effect until persisted state is restored, so it
    // never folds a parent the user had previously expanded.
    collapseDefaultsReadyRef.current = true;
  }, []);

  // Collapse each orchestrator's subagents by default: the first time a session
  // is seen acting as a parent, fold its subtree. Tracking seen parents (rather
  // than collapsing on every render) means a parent the user later expands stays
  // expanded, and that choice persists across reloads alongside collapsedSessions.
  useEffect(() => {
    if (!collapseDefaultsReadyRef.current) return;

    const present = new Set(sessions.map((s) => s.id));
    const newParents: string[] = [];
    for (const s of sessions) {
      const parentId = s.parentSessionId;
      if (!parentId || parentId === s.id || !present.has(parentId)) continue;
      if (seenParentsRef.current.has(parentId)) continue;
      seenParentsRef.current.add(parentId);
      newParents.push(parentId);
    }
    if (newParents.length === 0) return;

    try {
      localStorage.setItem("ftown:seenParents", JSON.stringify([...seenParentsRef.current]));
    } catch { /* ignore */ }
    setCollapsedSessions((prev) => {
      const next = new Set(prev);
      for (const id of newParents) next.add(id);
      return next;
    });
  }, [sessions, setCollapsedSessions]);

  const sessionsById = useMemo(() => new Map(sessions.map(s => [s.id, s])), [sessions]);

  // A blocked child has to be on the board. Expand its parent once per
  // transition, after the default fold above, and then leave a manual
  // collapse alone.
  const revealedBlocksRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!collapseDefaultsReadyRef.current) return;
    const parents: string[] = [];
    for (const session of sessions) {
      const key = session.block?.transitionKey;
      const parentId = session.parentSessionId;
      if (!key || !parentId || parentId === session.id) continue;
      for (const ancestor of sessionLineage(session, sessionsById).chain.slice(1)) {
        const mark = JSON.stringify([session.id, key, ancestor.id]);
        if (revealedBlocksRef.current.has(mark)) continue;
        revealedBlocksRef.current.add(mark);
        parents.push(ancestor.id);
      }
    }
    if (parents.length === 0) return;
    setCollapsedSessions((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const id of parents) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : prev;
    });
  }, [sessions, sessionsById, setCollapsedSessions]);

  useEffect(() => {
    if (selectedSessionId === null) return;
    const selected = sessionsById.get(selectedSessionId);
    if (!selected) return;
    const ancestors = sessionLineage(selected, sessionsById).chain.slice(1);
    if (!ancestors.length) return;
    setCollapsedSessions((collapsedIds) => {
      const next = new Set(collapsedIds);
      for (const ancestor of ancestors) next.delete(ancestor.id);
      return next.size === collapsedIds.size ? collapsedIds : next;
    });
  }, [selectedSessionId, sessionsById, setCollapsedSessions]);

  /** parentId → rollup text for children card states, computed once per render. */
  const cardRollups = useMemo(() => {
    const parentIds = new Set<string>();
    for (const s of sessions) {
      if (s.parentSessionId && !parentIds.has(s.parentSessionId)) parentIds.add(s.parentSessionId);
    }
    const map = new Map<string, string>();
    for (const parentId of parentIds) {
      const rollup = formatCardRollup(rollupChildCards(sessions, parentId));
      if (rollup) map.set(parentId, rollup);
    }
    return map;
  }, [sessions]);

  function handleContextMenu(e: React.MouseEvent, session: Session): void {
    e.preventDefault();
    e.stopPropagation();
    openMenu(session, e.clientX, e.clientY);
  }

  function clearDragState(): void {
    dragRef.current = null;
    setDragOverKey(null);
    setDragOverZone(null);
  }

  function handleDragStart(e: React.DragEvent, state: DragState): void {
    dragRef.current = state;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", state.id);
    const el = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
    if (el) {
      dragStartOpacity.current = el.style.opacity;
      el.style.opacity = "0.4";
    }
  }

  function handleDragEnd(e: React.DragEvent): void {
    clearDragState();
    if (e.currentTarget instanceof HTMLElement) {
      e.currentTarget.style.opacity = dragStartOpacity.current;
    }
  }

  function rejectDragOver(e?: React.DragEvent): void {
    if (e) e.dataTransfer.dropEffect = "none";
    setDragOverKey(null);
    setDragOverZone(null);
  }

  function dropAction(source: Session, target: Session, zone: SessionDropZone) {
    const action = resolveSessionDrop({ id: source.id, bridgeId: source.bridgeId,
      parentSessionId: source.parentSessionId, hasChildren: sessions.some(s => s.parentSessionId === source.id) },
      { kind: "session", id: target.id, bridgeId: target.bridgeId, parentSessionId: target.parentSessionId, zone });
    if (!action || action.parentSessionId === (source.parentSessionId ?? null)) return action;
    if (source.lastKnownOnly || target.lastKnownOnly || offlineBridges?.has(source.bridgeId) || offlineBridges?.has(target.bridgeId)) return null;
    if (action.parentSessionId) {
      const parent = sessionsById.get(action.parentSessionId);
      if (!parent || parent.lastKnownOnly || parent.parentSessionId) return null;
    }
    return action;
  }

  function handleSessionDragOver(e: React.DragEvent, targetSession: Session): void {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const drag = dragRef.current;
    if (!drag || drag.kind !== "session") {
      rejectDragOver(e);
      return;
    }
    const draggedSession = sessions.find((session) => session.id === drag.id);
    if (!draggedSession) {
      rejectDragOver(e);
      return;
    }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const zone = getSessionDropZone(e.clientY - rect.top, rect.height);
    const action = dropAction(draggedSession, targetSession, zone);
    const needsParentChange =
      action?.type === "set-parent" ||
      (action?.type === "reorder" &&
        (draggedSession.parentSessionId ?? null) !== action.parentSessionId);
    if (!action || (needsParentChange && !onSetSessionParent)) {
      rejectDragOver(e);
      return;
    }
    setDragOverKey(`session:${targetSession.id}`);
    setDragOverZone(zone);
  }

  async function handleSessionDrop(e: React.DragEvent, targetSession: Session): Promise<void> {
    e.preventDefault();
    const drag = dragRef.current;
    if (!drag || drag.kind !== "session") {
      clearDragState();
      return;
    }
    const draggedSession = sessions.find((session) => session.id === drag.id);
    if (!draggedSession) {
      clearDragState();
      return;
    }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const action = dropAction(draggedSession, targetSession, getSessionDropZone(e.clientY - rect.top, rect.height));
    if (!action) {
      clearDragState();
      return;
    }
    clearDragState();
    setMoveError(null);
    if ((draggedSession.parentSessionId ?? null) !== action.parentSessionId) {
      if (!onSetSessionParent) return;
      try { await onSetSessionParent(action.sessionId, action.parentSessionId); }
      catch (error) { setMoveError(error instanceof Error ? error.message : "Could not move session."); return; }
    }
    if (action.type === "set-parent" || !onReorderSessions) return;

    const draggedId = action.sessionId;
    const zone = action.zone;
    // Compute indices against the full DFS tree order (the same order rendered),
    // not the raw flat array, so dragging matches what the user sees. Use an
    // empty collapsed set so collapsed subtrees keep their position and all
    // session ids remain in the persisted order.
    const ids = flattenSessionTree(buildSessionTree(sessions), new Set<string>()).map(
      (row) => row.session.id,
    );
    const fromIdx = ids.indexOf(draggedId);
    const toIdx = ids.indexOf(targetSession.id);
    if (fromIdx === -1 || toIdx === -1) {
      clearDragState();
      return;
    }

    ids.splice(fromIdx, 1);
    const insertIdx = zone === "above" ? ids.indexOf(targetSession.id) : ids.indexOf(targetSession.id) + 1;
    ids.splice(insertIdx, 0, draggedId);

    onReorderSessions(ids);
    clearDragState();
  }

  function toggleSessionCollapsed(sessionId: string): void {
    setCollapsedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }

  function renderSessionRow(session: Session, treeProps?: SessionRowTreeProps): ReactElement {
    const isSelected = session.id === selectedSessionId;
    const displayName = session.name || session.prompt?.slice(0, 36) || "Session";
    const dropKey = `session:${session.id}`;
    const isDragOver = dragOverKey === dropKey;
    const depth = treeProps?.depth ?? 0;
    const offline = offlineBridges?.get(session.bridgeId);
    const isFinished = session.status === "completed" || session.status === "error";
    const rowOpacity = offline ? 0.5 : isFinished ? 0.55 : 1;

    if (collapsed) {
      const act = sessionActivity?.get(session.id);
      const isRunning = !offline && session.status === "running";
      const isIdle = isRunning && act?.activity === "idle";
      const isThinking = isRunning && act?.activity === "thinking";
      const isToolUse = isRunning && act?.activity === "tool_use";

      const borderColor = offline ? "var(--border-muted)"
        : session.status === "error" ? "var(--status-error)"
        : session.status === "pending" ? "var(--status-pending)"
        : isThinking ? "var(--status-thinking)"
        : isToolUse ? "var(--status-tool-use)"
        : isRunning ? "var(--status-done)"
        : "transparent";

      const tooltip = offline ? `${displayName}\noffline`
        : isThinking ? `${displayName}\nthinking...`
        : isToolUse ? `${displayName}\n${act?.statusText ?? `using ${act?.toolName ?? "tool"}`}`
        : `${displayName}\n${session.status}`;

      return (
        <button
          key={session.id}
          onClick={() => onSelectSession(session.id)}
          onContextMenu={(e) => handleContextMenu(e, session)}
          title={tooltip}
          style={{
            width: "100%",
            display: "flex",
            flexDirection: "column",
            gap: 2,
            borderBottom: "1px solid var(--border-subtle)",
            borderLeft: `3px solid ${borderColor !== "transparent" ? borderColor : isSelected ? "var(--accent)" : "transparent"}`,
            background: isSelected ? "var(--bg-elevated)" : "transparent",
            cursor: "pointer",
            transition: "background 0.12s ease, border-color 0.3s ease",
            padding: "6px 8px",
            fontFamily: "var(--font-mono)",
            opacity: rowOpacity,
          }}
          onMouseEnter={(e) => {
            if (!isSelected) e.currentTarget.style.background = "var(--bg-hover)";
          }}
          onMouseLeave={(e) => {
            if (!isSelected) e.currentTarget.style.background = "transparent";
          }}
        >
          <span style={{
            fontSize: 10,
            fontWeight: isSelected ? 600 : 400,
            color: isSelected ? "var(--text-primary)" : "var(--text-secondary)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            lineHeight: 1.3,
          }}>
            {displayName.slice(0, 10)}
          </span>
        </button>
      );
    }

    const hasPullRequest = Boolean(parsePullRequestUrl(session.pullRequestUrl));
    const activity = sessionActivity?.get(session.id)?.activity;
    // The spinner already says "now".
    const working = session.status === "running" && (activity === "thinking" || activity === "tool_use");
    const rowStatus = sessionRowStatus(session, sessionActivity?.get(session.id), offline);
    const indent = 10 + Math.min(depth, 5) * 16;
    // Lines below the name start under it: past the harness icon, and past the fold arrow when there is one.
    const detailsIndent = treeProps?.hasChildren ? 39 : 23;
    const verticalPadding = isSelected ? 9 : 6;

    return (
      <div
        key={session.id}
        data-session-row={session.id}
        data-offline={offline ? "" : undefined}
        className="min-w-0"
        style={{
          display: "grid",
          // Text, pull request, account and computer, menu. Rows: name, status, extra lines.
          gridTemplateColumns: "minmax(48px, 1fr) minmax(0, max-content) auto auto",
          gridTemplateRows: "auto auto auto",
          borderBottom: "1px solid var(--border-subtle)",
          background: isSelected ? "var(--bg-elevated)" : "transparent",
        }}
      >
      <button
        data-session-select=""
        draggable
        onDragStart={(e) => handleDragStart(e, { kind: "session", id: session.id, bridgeId: session.bridgeId })}
        onDragEnd={handleDragEnd}
        onDragOver={(e) => handleSessionDragOver(e, session)}
        onDragLeave={() => { setDragOverKey(null); setDragOverZone(null); }}
        onDrop={(e) => handleSessionDrop(e, session)}
        title="Drop on an edge to reorder within that subgroup, or in the center of a root session to move under it"
        onClick={() => {
          if (longPressFired.current) return;
          onSelectSession(session.id);
        }}
        onContextMenu={(e) => handleContextMenu(e, session)}
        onTouchStart={(e) => {
          longPressFired.current = false;
          const touch = e.touches[0];
          longPressTimer.current = setTimeout(() => {
            longPressFired.current = true;
            openMenu(session, touch.clientX, touch.clientY);
          }, 500);
        }}
        onTouchEnd={() => {
          if (longPressTimer.current) {
            clearTimeout(longPressTimer.current);
            longPressTimer.current = null;
          }
        }}
        onTouchMove={() => {
          if (longPressTimer.current) {
            clearTimeout(longPressTimer.current);
            longPressTimer.current = null;
          }
        }}
        style={{
          gridColumn: "1 / -1",
          gridRow: "1 / 4",
          gridTemplateColumns: "subgrid",
          gridTemplateRows: "subgrid",
          minWidth: 0,
          textAlign: "left",
          padding: `${verticalPadding}px 4px ${verticalPadding}px ${indent}px`,
          borderBottom: "none",
          borderTop: isDragOver && dragOverZone === "above" ? "2px solid var(--accent)" : "none",
          ...(isDragOver && dragOverZone === "below" ? { borderBottom: "2px solid var(--accent)" } : {}),
          boxShadow: isDragOver && dragOverZone === "inside" ? "inset 0 0 0 2px var(--accent)" : "none",
          borderLeft: `2px solid ${isSelected ? "var(--accent)" : rowStatus.waits ? rowStatus.color : depth > 0 ? "var(--border-muted)" : "transparent"}`,
          background: isSelected ? "var(--bg-elevated)" : "transparent",
          cursor: "grab",
          transition: "background 0.12s ease, border-color 0.12s ease",
          fontFamily: "var(--font-mono)",
          display: "grid",
          opacity: rowOpacity,
        }}
        onMouseEnter={(e) => {
          if (!isSelected) e.currentTarget.style.background = "var(--bg-hover)";
        }}
        onMouseLeave={(e) => {
          if (!isSelected) e.currentTarget.style.background = "transparent";
        }}
      >
        <div className="flex items-center gap-1.5" style={{ gridColumn: "1 / 4", gridRow: 1, minWidth: 0 }}>
          {treeProps?.hasChildren ? (
            <span
              role="button"
              className="session-children-toggle"
              tabIndex={0}
              aria-expanded={!treeProps.isCollapsed}
              aria-label={treeProps.isCollapsed ? "Expand children" : "Collapse children"}
              onClick={(e) => {
                e.stopPropagation();
                treeProps.onToggleCollapse();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  treeProps.onToggleCollapse();
                }
              }}
              title={treeProps.isCollapsed ? "Expand children" : "Collapse children"}
              style={{
                cursor: "pointer",
                color: "var(--text-faint)",
                fontSize: 9,
                width: 10,
                lineHeight: 1,
                flexShrink: 0,
                userSelect: "none",
              }}
            >
              {treeProps.isCollapsed ? "▸" : "▾"}
            </span>
          ) : null}
          <HarnessIcon harness={session.shellType} size={17} />
            <span
              data-row-name=""
              className="text-sm md:text-xs"
              onDoubleClick={(e) => {
                e.stopPropagation();
                if (!offline) startEditing(session);
              }}
              title={[session.prompt || displayName, ...(Number.isNaN(Date.parse(session.createdAt)) ? [] : [`Created ${new Date(session.createdAt).toLocaleString()}`])].join("\n")}
              style={{
                fontWeight: isSelected ? 600 : 400,
                color: "var(--text-primary)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                flex: 1,
                minWidth: 0,
                cursor: "default",
              }}
            >
              {displayName}
            </span>
          {treeProps?.isCollapsed && treeProps.descendantCount > 0 && (
            <span
              title={`${treeProps.descendantCount} hidden child session${treeProps.descendantCount === 1 ? "" : "s"}`}
              style={{
                fontSize: 9,
                fontWeight: 600,
                lineHeight: 1,
                padding: "1px 5px",
                borderRadius: 8,
                flexShrink: 0,
                color: "var(--accent)",
                background: "rgba(0, 255, 136, 0.08)",
                border: "1px solid rgba(0, 255, 136, 0.15)",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {treeProps.descendantCount}
            </span>
          )}
        </div>

        <div data-row-details="" className="text-xs md:text-[10.5px]" style={{ display: "grid", gridTemplateColumns: "subgrid", gridColumn: "1 / 4", gridRow: 2, alignItems: "center", minWidth: 0, minHeight: 20, paddingLeft: detailsIndent }}>
          <SessionRowStatus status={rowStatus} progress={session.card} />
          <span className="flex min-w-0 items-center" style={{ gridColumn: 2, paddingLeft: hasPullRequest ? 6 : 0 }}>
            <PullRequestBadgePlaceholder url={session.pullRequestUrl} />
          </span>
          <span className="flex items-center gap-1.5" style={{ gridColumn: 3, paddingLeft: 6 }}>
            {!offline && !working && <LastActivityAge activity={lastActivity?.get(session.id)} />}
            <SessionAccountBadge narrow account={session.account} />
            <BridgeBadge responsive bridge={bridgeIdentities?.get(session.bridgeId)} />
          </span>
        </div>

        <div className="flex items-center" style={{ gridColumn: 4, gridRow: "1 / 3", alignSelf: "center" }}>
            <span
              role="button"
              tabIndex={0}
              aria-haspopup="menu"
              aria-expanded={menuSessionId === session.id}
              aria-label="Session actions"
              title="Session actions"
              className="inline-flex min-h-11 min-w-11 items-center justify-center text-xl md:min-h-0 md:min-w-0 md:text-base"
              onClick={(e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                openMenu(session, r.right, r.bottom + 4);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  const r = e.currentTarget.getBoundingClientRect();
                  openMenu(session, r.right, r.bottom + 4);
                }
              }}
              style={{
                cursor: "pointer",
                color: "var(--text-faint)",
                lineHeight: 1,
                padding: "2px 4px",
                userSelect: "none",
                flexShrink: 0,
              }}
              onMouseEnter={(e) => (e.currentTarget.style.color = "var(--text-primary)")}
              onMouseLeave={(e) => (e.currentTarget.style.color = "var(--text-faint)")}
            >
              ⋮
            </span>
        </div>

        <div style={{ gridColumn: "1 / -1", gridRow: 3, minWidth: 0, paddingLeft: detailsIndent }}>
        {cardRollups.get(session.id) && (
          <div
            style={{
              fontSize: 10,
              color: "var(--text-muted)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              marginBottom: 2,
            }}
          >
            {cardRollups.get(session.id)}
          </div>
        )}

        {isSelected && !offline && session.status === "running" && (() => {
          const act = sessionActivity?.get(session.id);
          if (!act || act.activity === "idle") return null;
          const isThinking = act.activity === "thinking";
          return (
            <div
              style={{
                fontSize: 10,
                color: isThinking ? "var(--status-thinking)" : "var(--status-tool-use)",
                fontStyle: "italic",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                marginBottom: 2,
                ...(isThinking ? { animation: "pulse-pending 2s ease-in-out infinite" } : {}),
              }}
            >
              <span aria-hidden style={{ fontStyle: "normal", marginRight: 4 }}>
                {isThinking ? "◌" : "⚙"}
              </span>
              {isThinking ? "thinking..." : (act.statusText ?? `using ${act.toolName ?? "tool"}`)}
            </div>
          );
        })()}

        {isSelected && session.name && (
          <p
            style={{
              fontSize: 10,
              color: "var(--text-muted)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              marginBottom: 4,
            }}
          >
            {session.prompt}
          </p>
        )}

        {isSelected && session.model && session.shellType !== "shell" && (
          <div className="flex items-center gap-2">
            <span style={{ fontSize: 10, color: "var(--text-faint)" }}>
              {session.model}
            </span>
          </div>
        )}
        </div>
      </button>
      {hasPullRequest && (
        <div style={{ gridColumn: 2, gridRow: 2, display: "flex", minWidth: 0, alignItems: "center", pointerEvents: "none", paddingLeft: 6, fontFamily: "var(--font-mono)", opacity: rowOpacity }}>
          <PullRequestLink url={session.pullRequestUrl} badge onReview={onReviewPullRequest ? () => onReviewPullRequest(session.id) : undefined} />
        </div>
      )}
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      {projectDialogs.settings}
      {moveError && <p role="alert" className="px-2 py-1 text-xs text-[var(--status-error)]">{moveError}</p>}
      {visibleProjects.map((project, index) => {
        const roots = projects.get(project)!;
        const hosted = boards?.projects.filter(board => board.name === project) ?? [];
        return (
        <section key={project} aria-label={project || "No project"}>
          {!collapsed && <div data-boards={hosted.length} className={`project-head flex items-center justify-between px-2 py-1 ${dragOverKey === `project:${project}` ? "outline outline-[var(--accent)] -outline-offset-1" : ""}`}
            onDragOver={event => {
              const drag = dragRef.current;
              if (drag?.kind === "project" && drag.id !== project) {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDragOverKey(`project:${project}`);
                return;
              }
              if (drag?.kind !== "session") return;
              const session = sessions.find(row => row.id === drag.id && row.bridgeId === drag.bridgeId);
              if (session && canMoveToProject(session, project)) {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDragOverKey(`project:${project}`);
              } else if (session?.parentSessionId && !session.lastKnownOnly && locations.get(session.id)?.project === project && onSetSessionParent) {
                event.preventDefault();
              }
            }}
            onDragLeave={event => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                setDragOverKey(key => key === `project:${project}` ? null : key);
              }
            }}
            onDrop={event => {
              event.preventDefault();
              const drag = dragRef.current;
              if (drag?.kind === "project") reorderProject(drag.id, project);
              else if (drag?.kind === "session") {
                const session = sessions.find(row => row.id === drag.id && row.bridgeId === drag.bridgeId);
                if (session && canMoveToProject(session, project)) void moveToProject(session, project).catch(error => setMoveError(error instanceof Error ? error.message : "Could not move session"));
                else if (session?.parentSessionId && !session.lastKnownOnly && locations.get(session.id)?.project === project && onSetSessionParent) {
                  void Promise.resolve(onSetSessionParent(session.id, null)).catch(error =>
                    setMoveError(error instanceof Error ? error.message : "Could not detach session."));
                }
              }
              clearDragState();
            }}>
            <button type="button" draggable title="Drag to reorder projects" onDragStart={event => handleDragStart(event, { kind: "project", id: project })} onDragEnd={handleDragEnd}
              className="touch-size min-w-0 cursor-grab truncate py-1 text-left text-sm font-semibold active:cursor-grabbing" aria-expanded={!collapsedProjects.has(project)}
              onClick={() => setCollapsedProjects(previous => {
                const next = new Set(previous);
                if (next.has(project)) next.delete(project); else next.add(project);
                return next;
              })}><span aria-hidden="true">{collapsedProjects.has(project) ? "▸ " : "▾ "}</span>{project || "No project"}</button>
            <div className={`flex items-center gap-1 ${hosted.length > 1 ? "min-w-0" : "shrink-0"}`}>
              {project && boards && (hosted.length ? hosted.map(board =>
                <button key={board.bridgeId + board.id} data-project-board="" aria-pressed={boards.activeProjectId === board.id} type="button" className={`btn-ghost touch-size ${hosted.length > 1 ? "min-w-0 truncate" : ""}`} title={hosted.length > 1 ? `Board on ${bridgeIdentities?.get(board.bridgeId)?.name || board.bridgeId}` : undefined} aria-label={`Open board for ${project} on ${bridgeIdentities?.get(board.bridgeId)?.name || board.bridgeId}`}
                  onClick={() => boards.open(board)}>Board{hosted.length > 1 ? " · " + (bridgeIdentities?.get(board.bridgeId)?.name || board.bridgeId) : ""}</button>
              ) : <button className="btn-ghost touch-size" type="button" aria-label={`Set up board for ${project}`}
                onClick={() => projectDialogs.openCreate(project)}>Board</button>)}
              {project && <button type="button" className="btn-ghost touch-size shrink-0 px-2" disabled={!onAddSession}
                aria-label={`Add session to ${project}`} onClick={() => onAddSession?.(project)}>+</button>}
              <button type="button" className="btn-ghost touch-size shrink-0 px-2" aria-haspopup="menu" aria-expanded={projectMenu?.project === project}
                aria-label={`More actions for ${project || "No project"}`}
                onClick={event => setProjectMenu({ project, anchor: event.currentTarget })}>…</button>
              {projectMenu?.project === project && <ProjectMenu anchor={projectMenu.anchor} onClose={closeProjectMenu}
                onHide={() => toggleProject(project)}
                onSettings={project && onProjectBridgesChange ? () => projectDialogs.toggleSettings(project) : undefined}
                moveUp={index > 0 ? () => reorderProject(project, visibleProjects[index - 1]) : undefined}
                moveDown={index + 1 < visibleProjects.length ? () => reorderProject(project, visibleProjects[index + 1]) : undefined} />}
            </div>
          </div>}
          {(collapsed || !collapsedProjects.has(project)) && flattenSessionTree(roots, collapsedSessions).map(row => renderSessionRow(row.session, {
            depth: row.depth, hasChildren: row.hasChildren, descendantCount: row.descendantCount,
            isCollapsed: collapsedSessions.has(row.session.id), onToggleCollapse: () => toggleSessionCollapsed(row.session.id),
          }))}
        </section>
      ); })}
      {Array.from(projects.keys()).some(project => hiddenProjects.has(project)) && <details>
        <summary className="cursor-pointer px-2 py-1 text-xs">Hidden projects</summary>
        {Array.from(projects.keys()).filter(project => hiddenProjects.has(project)).map(project =>
          <button type="button" className="btn-ghost touch-size block text-xs" key={project} onClick={() => toggleProject(project)}>Show {project || "No project"}</button>)}
      </details>}
      {!projects.size && !collapsed && <p className="p-4 text-xs text-[var(--text-muted)]">{emptyText ?? "No sessions yet"}</p>}
      {!collapsed && <button type="button" className="btn-ghost touch-size m-2 text-left text-sm" onClick={() => projectDialogs.openCreate()}>+ Create project</button>}
      {projectDialogs.create}
      {sessionMenu}
    </div>
  );
}
