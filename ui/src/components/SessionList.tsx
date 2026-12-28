"use client";

import { projectLabeler } from "@/lib/session-project";
import type { HomeProject } from "@/hooks/useProjectDirectory";
import { SidebarFormDialog } from "./SidebarFormDialog";
import { ProjectSettingsDialog } from "./ProjectSettingsDialog";
import { BridgeBadge, type BridgeIdentity } from "./BridgeBadge";
import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { Session } from "@/types";
import { SessionActivity } from "@/hooks/useAllSessionEvents";
import { sessionLineage } from "@/lib/session-lineage";
import { getSessionDropZone, resolveSessionDrop, type SessionDropZone } from "@/lib/session-drop";
import { usePersistentState, stringSetCodec } from "@/lib/use-persistent-state";
import { parsePullRequestUrl } from "@/lib/pull-request-url";
import { HarnessIcon } from "./HarnessIcon";
import { LastActivityAge } from "./LastActivityAge";
import type { LastActivity } from "@/lib/last-activity";
import { SessionRowStatus, sessionRowStatus } from "./SessionRowStatus";
import type { OfflineBridge } from "@/lib/session-reachability";
import { HandoffDialog } from "./SessionBlockBadge";
import { formatCardRollup, rollupChildCards } from "./SessionCardChip";
import { PullRequestBadgePlaceholder, PullRequestLink } from "./PullRequestLink";

export function SessionAccountBadge({ account, narrow = false }: { account?: string; narrow?: boolean }) {
  if (!account || account === "default") return null;
  return <span aria-label={`Account: ${account}`} title={`Account: ${account}`}
    className={`${narrow ? "max-w-16" : "max-w-28"} inline-block shrink-0 truncate rounded border border-[var(--border-muted)] bg-[var(--bg-base)] px-1.5 py-px font-mono text-[10px] leading-4 text-[var(--text-muted)]`}>{account}</span>;
}

interface ProjectBoardControls {
  activeProjectId?: string;
  projects: HomeProject[];
  homes: Array<{ id: string; label: string }>;
  open: (project: HomeProject) => void;
  move?: (project: HomeProject, target: string) => Promise<void>;
  create: (name: string, home: string) => Promise<HomeProject>;
  change: (project: HomeProject, name: string | null) => Promise<void>;
}

interface SessionListProps {
  boards?: ProjectBoardControls;
  upgradedBridges?: ReadonlySet<string>;
  bridgeIdentities?: ReadonlyMap<string, BridgeIdentity>;
  bridges?: import("@/hooks/useBridges").BridgeInfo[];
  sessions: Session[];
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onReviewPullRequest?: (sessionId: string) => void;
  onMoveSessionToProject?: (session: Session, project: string, detach?: boolean, projectId?: string) => Promise<void>;
  onRenameSession?: (sessionId: string, name: string) => void;
  onStopSession?: (sessionId: string) => void;
  onRemoveSession?: (sessionId: string, onlyIfFinished?: boolean) => void;
  onCloneSession?: (session: Session) => void;
  onSetSessionParent?: (sessionId: string, parentSessionId: string | null) => void | Promise<void>;
  onReorderSessions?: (orderedIds: string[]) => void;
  projectBridges?: ReadonlyMap<string, string[]>;
  projectComputers?: Array<{ id: string; label: string }>;
  onProjectBridgesChange?: (project: string, bridges: string[] | undefined) => void;
  projectStorageKey?: string;
  onAddSession?: (project: string, parent?: Session) => void;
  onHiddenProjectsChange?: (projects: Set<string>) => void;
  sessionActivity?: Map<string, SessionActivity>;
  lastActivity?: ReadonlyMap<string, LastActivity>;
  collapsed?: boolean;
  onHandoff?: (sessionId: string, input: { shellType?: string; model?: string; name?: string }) => Promise<void>;
  onDismissBlock?: (session: Session) => Promise<void>;
  /** Computers that are currently unreachable, by bridgeId. Their sessions are greyed and their actions disabled. */
  offlineBridges?: ReadonlyMap<string, OfflineBridge>;
  /** Why the list is empty, when that is not because there are no sessions. */
  emptyText?: string;
}

type ContextMenuState = { kind: "session"; session: Session; x: number; y: number };

type DragState =
  | { kind: "project"; id: string }
  | { kind: "session"; id: string; bridgeId: string };

interface SessionTreeNode {
  session: Session;
  children: SessionTreeNode[];
}

interface FlatSessionRow {
  session: Session;
  depth: number;
  hasChildren: boolean;
  descendantCount: number;
}

interface SessionRowTreeProps {
  depth: number;
  hasChildren: boolean;
  isCollapsed: boolean;
  descendantCount: number;
  onToggleCollapse: () => void;
}

/**
 * Build a parent→child forest from a pre-sorted list of sessions.
 *
 * A session nests under another only when its parentSessionId points to another
 * session present in the account-wide list.
 * Sessions with a missing, self-referential, or out-of-list parent become roots.
 * Ancestor cycles (A→B→A) are detected via a per-node walk and demoted to roots
 * so no node is lost and traversal can never loop. Sibling order mirrors the
 * incoming order because we iterate the list once in place.
 */
function buildSessionTree(orderedSessions: Session[]): SessionTreeNode[] {
  const byId = new Map<string, Session>();
  const nodeById = new Map<string, SessionTreeNode>();
  for (const s of orderedSessions) {
    byId.set(s.id, s);
    nodeById.set(s.id, { session: s, children: [] });
  }

  const hasAncestorCycle = (startId: string): boolean => {
    const seen = new Set<string>();
    let current: string | undefined = startId;
    while (current !== undefined) {
      if (seen.has(current)) return true;
      seen.add(current);
      const row = byId.get(current);
      const parent = row?.parentSessionId && byId.get(row.parentSessionId);
      current = parent && (!row?.parentBridgeId || row.parentBridgeId === parent.bridgeId) ? parent.id : undefined;
    }
    return false;
  };

  const roots: SessionTreeNode[] = [];
  for (const s of orderedSessions) {
    const node = nodeById.get(s.id);
    if (node === undefined) continue;
    const parentId = s.parentSessionId;
    const parentNode =
      parentId !== undefined && parentId !== s.id ? nodeById.get(parentId) : undefined;
    if (parentNode !== undefined && (!s.parentBridgeId || s.parentBridgeId === parentNode.session.bridgeId) && !hasAncestorCycle(s.id)) {
      parentNode.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

function countTreeDescendants(node: SessionTreeNode): number {
  let total = 0;
  for (const child of node.children) {
    total += 1 + countTreeDescendants(child);
  }
  return total;
}

/** Depth-first flatten that skips the subtree of any collapsed parent. */
function flattenSessionTree(
  roots: SessionTreeNode[],
  collapsedSessions: Set<string>,
): FlatSessionRow[] {
  const rows: FlatSessionRow[] = [];
  const walk = (nodes: SessionTreeNode[], depth: number): void => {
    for (const node of nodes) {
      const hasChildren = node.children.length > 0;
      rows.push({
        session: node.session,
        depth,
        hasChildren,
        descendantCount: hasChildren ? countTreeDescendants(node) : 0,
      });
      if (hasChildren && !collapsedSessions.has(node.session.id)) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(roots, 0);
  return rows;
}

const EMPTY_ID_SET: Set<string> = new Set();

const menuButtonStyle = {
  display: "block" as const,
  width: "100%",
  textAlign: "left" as const,
  padding: "6px 12px",
  background: "transparent",
  border: "none",
  cursor: "pointer",
  fontFamily: "var(--font-mono)",
  fontSize: 11,
};

const contextMenuPanelStyle = {
  position: "fixed" as const,
  zIndex: 9999,
  background: "var(--bg-elevated)",
  border: "1px solid var(--border-muted)",
  borderRadius: 6,
  padding: "4px 0",
  minWidth: 120,
  boxShadow: "0 4px 12px rgba(0, 0, 0, 0.4)",
  fontFamily: "var(--font-mono)",
  fontSize: 11,
};

function useDismissContextMenu(onClose: () => void, menuRef: React.RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    function handleClickOutside(e: MouseEvent | TouchEvent): void {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    }
    function handleKeyDown(e: KeyboardEvent): void {
      if (e.key === "Escape") onClose();
    }
    function handleScroll(): void {
      onClose();
    }

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("touchstart", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    // A scroll that was already under way when the menu opened (the list settling after a section expanded, or the row being
    // brought into view for the very click that opened it) reports its event on the next frame. That event is not the user
    // scrolling away from the menu, so scrolls only dismiss from the frame after the one the menu opened in.
    const armed = requestAnimationFrame(() => window.addEventListener("scroll", handleScroll, true));
    return () => {
      cancelAnimationFrame(armed);
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("touchstart", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [onClose, menuRef]);
}

// Keep a context menu fully on screen: measure it after mount and clamp the
// desired (x, y) into the viewport with a small margin. Without this, menus
// opened on rows near the bottom of the list render partly off-screen.
function useClampedMenuPosition(
  x: number,
  y: number,
  menuRef: React.RefObject<HTMLDivElement | null>,
): { top: number; left: number } {
  const [pos, setPos] = useState({ top: y, left: x });
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const maxLeft = window.innerWidth - rect.width - margin;
    const maxTop = window.innerHeight - rect.height - margin;
    setPos({
      top: Math.max(margin, Math.min(y, maxTop)),
      left: Math.max(margin, Math.min(x, maxLeft)),
    });
  }, [x, y, menuRef]);
  return pos;
}

function ContextMenuButton({
  label,
  onClick,
  color = "var(--text-secondary)",
  disabled = false,
  largeOnMobile = false,
}: {
  label: string;
  onClick: () => void;
  color?: string;
  disabled?: boolean;
  largeOnMobile?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      className={`${largeOnMobile ? "min-h-11 text-sm md:min-h-0 md:text-[11px]" : ""} session-context-menu-item`}
      style={{
        ...menuButtonStyle,
        fontSize: largeOnMobile ? undefined : menuButtonStyle.fontSize,
        color: disabled ? "var(--text-faint)" : color,
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.5 : 1,
      }}
      onMouseEnter={(e) => {
        if (!disabled) e.currentTarget.style.background = "var(--bg-hover)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
      }}
    >
      {label}
    </button>
  );
}

function ProjectMenu({ anchor, onClose, onSettings, onHide, moveUp, moveDown }: {
  anchor: HTMLButtonElement;
  onClose: () => void;
  onSettings?: () => void;
  onHide: () => void;
  moveUp?: () => void;
  moveDown?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismissContextMenu(onClose, ref);
  const rect = anchor.getBoundingClientRect();
  const pos = useClampedMenuPosition(rect.left, rect.bottom, ref);
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(); }, []);
  function act(action?: () => void) { onClose(); anchor.focus(); action?.(); }
  return createPortal(<div ref={ref} role="menu" aria-label="Project actions" style={{ ...contextMenuPanelStyle, ...pos }}
    onKeyDown={event => {
      if (event.key === "Escape") { event.stopPropagation(); act(); return; }
      if (event.key === "Tab") { onClose(); anchor.focus(); return; }
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
      if (next !== undefined) { event.preventDefault(); items[(next + items.length) % items.length].focus(); }
    }}>
    {onSettings && <ContextMenuButton largeOnMobile label="Project settings" onClick={() => act(onSettings)} />}
    <ContextMenuButton largeOnMobile label="Move up" disabled={!moveUp} onClick={() => act(moveUp)} />
    <ContextMenuButton largeOnMobile label="Move down" disabled={!moveDown} onClick={() => act(moveDown)} />
    <ContextMenuButton largeOnMobile label="Hide project" onClick={() => act(onHide)} />
  </div>, document.body);
}

function SessionContextMenu({
  menu,
  onRename,
  canMove,
  onAddChild,
  onMoveToProject,
  onReviewPullRequest,
  onStop,
  onRemove,
  onClone,
  onHandoff,
  onDismissBlock,
  onClose,
  offline = false,
}: {
  menu: Extract<ContextMenuState, { kind: "session" }>;
  /** The session's computer is unreachable: every action that needs it is disabled. */
  offline?: boolean;
  onRename: (session: Session) => void;
  canMove: boolean;
  onAddChild?: () => void;
  onMoveToProject: () => void;
  onReviewPullRequest?: (sessionId: string) => void;
  onStop: (sessionId: string) => void;
  onRemove: (sessionId: string) => void;
  onClone: (session: Session) => void;
  onHandoff?: (session: Session) => void;
  onDismissBlock?: (session: Session) => Promise<void>;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  useDismissContextMenu(onClose, menuRef);
  const pos = useClampedMenuPosition(menu.x, menu.y, menuRef);
  useEffect(() => { menuRef.current?.focus(); }, []);

  const isRunning = menu.session.status === "running" || menu.session.status === "pending";
  const pullRequest = parsePullRequestUrl(menu.session.pullRequestUrl);

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label="Session actions"
      tabIndex={-1}
      className="w-[220px] max-w-[calc(100vw-16px)] md:w-auto md:max-w-none md:min-w-[120px]"
      style={{ ...contextMenuPanelStyle, minWidth: undefined, top: pos.top, left: pos.left, outline: "none" }}
    >
      {pullRequest && onReviewPullRequest ? (
        <ContextMenuButton largeOnMobile label="Review pull request" color="var(--accent)" onClick={() => { onReviewPullRequest(menu.session.id); onClose(); }} />
      ) : pullRequest && (
        <a
          role="menuitem"
          href={pullRequest.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open pull request: PR #${pullRequest.number} in ${pullRequest.repository}: ${pullRequest.url}`}
          title={pullRequest.url}
          className="min-h-11 text-sm md:min-h-0 md:text-[11px] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)]"
          style={{ ...menuButtonStyle, fontSize: undefined, color: "var(--accent)" }}
          onClick={(event) => { event.stopPropagation(); onClose(); }}
          onMouseEnter={(event) => { event.currentTarget.style.background = "var(--bg-hover)"; }}
          onMouseLeave={(event) => { event.currentTarget.style.background = "transparent"; }}
        >
          Open pull request
        </a>
      )}
      {menu.session.block && onHandoff && (
        <ContextMenuButton largeOnMobile label="Hand off" color="var(--status-pending)" disabled={offline} onClick={() => { onHandoff(menu.session); onClose(); }} />
      )}
      {menu.session.block && onDismissBlock && (
        <ContextMenuButton largeOnMobile label="Dismiss badge" disabled={offline} onClick={() => { void onDismissBlock(menu.session).catch(console.error); onClose(); }} />
      )}
      {onAddChild && <ContextMenuButton largeOnMobile label="Create subsession" disabled={offline} onClick={() => { onAddChild(); onClose(); }} />}
      {canMove && <ContextMenuButton largeOnMobile label="Move to project…" disabled={offline} onClick={() => { onMoveToProject(); onClose(); }} />}
      <ContextMenuButton largeOnMobile label="Rename" disabled={offline} onClick={() => { onRename(menu.session); onClose(); }} />
      <ContextMenuButton largeOnMobile label="Clone" disabled={offline} onClick={() => { onClone(menu.session); onClose(); }} />
      {isRunning && (
        <ContextMenuButton
          largeOnMobile
          disabled={offline}
          label="Stop"
          color="var(--status-error)"
          onClick={() => { onStop(menu.session.id); onClose(); }}
        />
      )}
      <ContextMenuButton
        largeOnMobile
        label="Remove"
        disabled={offline}
        color="var(--status-error)"
        onClick={() => { onRemove(menu.session.id); onClose(); }}
      />
    </div>,
    document.body
  );
}

export function SessionList({
  boards, upgradedBridges, sessions, bridgeIdentities, onHiddenProjectsChange, onAddSession, projectBridges, projectComputers = [], onProjectBridgesChange, projectStorageKey = "ftown:projects",
  selectedSessionId,
  onSelectSession,
  onReviewPullRequest,
  onRenameSession,
  onMoveSessionToProject,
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
}: SessionListProps) {
  const [handoffTarget, setHandoffTarget] = useState<Session | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [dragOverZone, setDragOverZone] = useState<SessionDropZone | null>(null);
  const [projectOrder, setProjectOrder] = usePersistentState<Set<string>>(`${projectStorageKey}:order`, EMPTY_ID_SET, stringSetCodec);
  const [projectMenu, setProjectMenu] = useState<{ project: string; anchor: HTMLButtonElement } | null>(null);
  const closeProjectMenu = useCallback(() => setProjectMenu(null), []);
  const [savedProjects, setSavedProjects] = usePersistentState<Set<string>>(projectStorageKey, EMPTY_ID_SET, stringSetCodec);
  const [editingProject, setEditingProject] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [newProject, setNewProject] = useState<string | null>(null);
  const [chosenHome, setChosenHome] = useState("");
  const [movingSession, setMovingSession] = useState<Session | null>(null);
  const [destination, setDestination] = useState("");
  const home = boards?.homes.some(item => item.id === chosenHome) ? chosenHome : boards?.homes[0]?.id ?? "";
  const [adopting, setAdopting] = useState<string | null>(null);
  const [hiddenProjects, setHiddenProjects] = usePersistentState<Set<string>>("ftown:hiddenProjects", EMPTY_ID_SET, stringSetCodec);
  useEffect(() => { onHiddenProjectsChange?.(hiddenProjects); }, [hiddenProjects, onHiddenProjectsChange]);
  const [collapsedProjects, setCollapsedProjects] = usePersistentState<Set<string>>("ftown:collapsedProjects", EMPTY_ID_SET, stringSetCodec);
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

  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  function startEditing(session: Session): void {
    setEditingSessionId(session.id);
    setEditValue(session.name || session.prompt?.slice(0, 36) || "Session");
  }

  function handleContextMenu(e: React.MouseEvent, session: Session): void {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ kind: "session", session, x: e.clientX, y: e.clientY });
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
            setContextMenu({ kind: "session", session, x: touch.clientX, y: touch.clientY });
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
              aria-expanded={contextMenu?.kind === "session" && contextMenu.session.id === session.id}
              aria-label="Session actions"
              title="Session actions"
              className="inline-flex min-h-11 min-w-11 items-center justify-center text-xl md:min-h-0 md:min-w-0 md:text-base"
              onClick={(e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                setContextMenu({ kind: "session", session, x: r.right, y: r.bottom + 4 });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  const r = e.currentTarget.getBoundingClientRect();
                  setContextMenu({ kind: "session", session, x: r.right, y: r.bottom + 4 });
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

  const projects = new Map<string, SessionTreeNode[]>();
  const projectOf = projectLabeler(sessions, boards?.projects);
  for (const root of buildSessionTree(sessions)) {
    const project = projectOf(root.session);
    const roots = projects.get(project) ?? [];
    roots.push(root);
    projects.set(project, roots);
  }
  for (const board of boards?.projects ?? []) if (!projects.has(board.name)) projects.set(board.name, []);
  for (const project of savedProjects) if (!projects.has(project)) projects.set(project, []);
  function treeMembers(node: SessionTreeNode): Session[] {
    return [...node.children.flatMap(treeMembers), node.session];
  }
  const locations = new Map<string, { project: string; node: SessionTreeNode }>();
  function indexTree(node: SessionTreeNode, project: string) {
    locations.set(node.session.id, { project, node });
    for (const child of node.children) indexTree(child, project);
  }
  for (const [project, roots] of projects) for (const root of roots) indexTree(root, project);

  function canMoveToProject(session: Session, project: string): boolean {
    const source = locations.get(session.id);
    const allowed = projectBridges?.get(project);
    return Boolean(source && onMoveSessionToProject && project && project !== source.project
      && !hiddenProjects.has(project) && treeMembers(source.node).every(member => !offlineBridges?.has(member.bridgeId)) && (!allowed || treeMembers(source.node).every(member => allowed.includes(member.bridgeId))));
  }

  async function transferTree(root: SessionTreeNode, destination: string, detach = false, destinationId?: string) {
    if (!onMoveSessionToProject) throw new Error("Session moves are unavailable.");
    // Only board projects have an ID; older bridges ignore it and keep the name.
    const move = (member: Session, detachMember: boolean) => destinationId
      ? onMoveSessionToProject(member, destination, detachMember, destinationId)
      : detachMember ? onMoveSessionToProject(member, destination, true) : onMoveSessionToProject(member, destination);
    for (const member of treeMembers(root)) {
      if (detach && member === root.session) await move(member, true);
      else if ((member.projectName || "") !== destination || (destinationId !== undefined && member.projectId !== destinationId)) await move(member, false);
    }
  }

  async function moveToProject(session: Session, project: string) {
    const source = locations.get(session.id);
    if (!source || !canMoveToProject(session, project)) throw Error("This session cannot move to that project.");
    if (source.project && !boards?.projects.some(board => board.name === source.project)) setSavedProjects(previous => new Set(previous).add(source.project));
    setMoveError(null);
    const board = boards?.projects.filter(entry => entry.name === project);
    await transferTree(source.node, project, Boolean(session.parentSessionId), board?.length === 1 ? board[0].id : undefined);
  }

  const pendingRename = useRef<{ from: string; to: string } | null>(null);
  async function changeProject(from: string, to: string | null) {
    if (to !== null && (!to || (projects.has(to) && !(pendingRename.current?.from === from && pendingRename.current.to === to)))) {
      throw new Error("Choose an unused project name.");
    }
    const hosted = boards?.projects.filter(project => project.name === from) ?? [];
    if (hosted.length > 1) throw new Error("Multiple home computers have a board with this name.");
    if (hosted[0] && !boards?.homes.some(home => home.id === hosted[0].bridgeId)) throw new Error("The project home computer is offline.");
    pendingRename.current = to ? { from, to } : null;
    for (const root of projects.get(from) ?? []) await transferTree(root, to ?? "", false, to ? hosted[0]?.id : undefined);
    if (hosted[0]) await boards!.change(hosted[0], to);
    function replace(previous: Set<string>) {
      return new Set([...previous].flatMap(name => name !== from ? [name] : to ? [to] : []));
    }
    setSavedProjects(previous => hosted.length ? new Set([...previous].filter(n => n !== from)) : replace(new Set(previous).add(from)));
    setProjectOrder(replace(new Set(orderedProjects)));
    setHiddenProjects(replace);
    setCollapsedProjects(replace);
    const policy = projectBridges?.get(from);
    if (to && policy) onProjectBridgesChange?.(to, policy);
    onProjectBridgesChange?.(from, undefined);
    pendingRename.current = null;
  }

  const orderedProjects = [...new Set([...projectOrder, ...projects.keys()])];
  const visibleProjects = orderedProjects.filter(name => projects.has(name) && !hiddenProjects.has(name));
  function reorderProject(project: string, other: string) {
    const order = [...orderedProjects];
    const from = order.indexOf(project), to = order.indexOf(other);
    if (from < 0 || to < 0 || from === to) return;
    order.splice(from, 1);
    order.splice(to, 0, project);
    setProjectOrder(new Set(order));
  }
  function toggleProject(project: string) {
    setHiddenProjects(previous => {
      const next = new Set(previous);
      if (next.has(project)) next.delete(project);
      else next.add(project);
      return next;
    });
  }
  const editedHomes = boards?.projects.filter(p => p.name === editingProject);
  return (
    <div className="flex flex-col">
      {editingProject && <ProjectSettingsDialog key={editingProject} project={editingProject}
        storageHomes={boards?.move && editedHomes?.map(editedHome => ({
          id: editedHome.id,
          home: boards.homes.find(b => b.id === editedHome.bridgeId)?.label ?? projectComputers.find(b => b.id === editedHome.bridgeId)?.label ?? editedHome.bridgeId,
          available: upgradedBridges?.has(editedHome.bridgeId) ?? false,
          destinations: boards.homes.filter(b => b.id !== editedHome.bridgeId && upgradedBridges?.has(b.id)),
          move: target => boards.move!(editedHome, target),
        }))}
        computers={projectComputers} allowed={projectBridges?.get(editingProject)}
        changeBridges={ids => onProjectBridgesChange?.(editingProject, ids)}
        changeName={to => changeProject(editingProject, to)} close={() => setEditingProject(null)} />}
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
                onClick={() => { setAdopting(project); setNewProject(project); setMoveError(null); }}>Board</button>)}
              {project && <button type="button" className="btn-ghost touch-size shrink-0 px-2" disabled={!onAddSession}
                aria-label={`Add session to ${project}`} onClick={() => onAddSession?.(project)}>+</button>}
              <button type="button" className="btn-ghost touch-size shrink-0 px-2" aria-haspopup="menu" aria-expanded={projectMenu?.project === project}
                aria-label={`More actions for ${project || "No project"}`}
                onClick={event => setProjectMenu({ project, anchor: event.currentTarget })}>…</button>
              {projectMenu?.project === project && <ProjectMenu anchor={projectMenu.anchor} onClose={closeProjectMenu}
                onHide={() => toggleProject(project)}
                onSettings={project && onProjectBridgesChange ? () => setEditingProject(editingProject === project ? null : project) : undefined}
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
      {!collapsed && <button type="button" className="btn-ghost touch-size m-2 text-left text-sm" onClick={() => {
        setAdopting(null); setNewProject(""); setMoveError(null);
      }}>+ Create project</button>}
      {newProject !== null && <SidebarFormDialog title={adopting ? "Set up project board" : "Create project"} action="Create"
        disabled={!newProject.trim() || (!!boards && !home)} close={() => { setNewProject(null); setAdopting(null); }}
        submit={async () => {
          const name = newProject.trim();
          if (boards) {
            if (!home) throw Error("Connect a home computer first.");
            if (boards.projects.some(project => project.name === name)) throw Error("This project already has a board.");
            const project = await boards.create(name, home);
            setSavedProjects(previous => new Set([...previous].filter(p => p !== name)));
            if (adopting) boards.open(project);
          } else setSavedProjects(previous => new Set(previous).add(name));
          if (hiddenProjects.has(name)) toggleProject(name);
        }}>
        <label className="block text-sm">Project name
          <input className="mt-1 w-full rounded border border-[var(--border-muted)] p-2" maxLength={256} value={newProject}
            disabled={!!adopting} onChange={event => setNewProject(event.target.value)} /></label>
        {boards && <label className="block text-sm">Home computer
          <select className="mt-1 w-full rounded border border-[var(--border-muted)] p-2" value={home} onChange={event => setChosenHome(event.target.value)}>
            {!boards.homes.length && <option value="">No connected computer</option>}
            {boards.homes.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select></label>}
      </SidebarFormDialog>}
      {editingSessionId && <SidebarFormDialog title="Rename session" action="Rename" disabled={!editValue.trim()}
        close={() => setEditingSessionId(null)} submit={() => onRenameSession?.(editingSessionId, editValue.trim())}>
        <label className="block text-sm">Session name
          <input className="mt-1 w-full rounded border border-[var(--border-muted)] p-2" value={editValue}
            onFocus={event => event.target.select()} onChange={event => setEditValue(event.target.value)} /></label>
      </SidebarFormDialog>}
      {movingSession && <SidebarFormDialog title="Move session to project" action="Move" disabled={!canMoveToProject(movingSession, destination)}
        close={() => setMovingSession(null)} submit={() => moveToProject(movingSession, destination)}>
        <label className="block text-sm">Destination project
          <select className="mt-1 w-full rounded border border-[var(--border-muted)] p-2" value={destination} onChange={event => setDestination(event.target.value)}>
            <option value="" disabled>Choose a project</option>
            {[...projects.keys()].filter(project => canMoveToProject(movingSession, project)).map(project => <option key={project}>{project}</option>)}
          </select></label>
      </SidebarFormDialog>}
      {contextMenu?.kind === "session" && onStopSession && onRemoveSession && (
        <SessionContextMenu
          menu={contextMenu}
          onRename={startEditing}
          canMove={Array.from(projects.keys()).some(project => canMoveToProject(contextMenu.session, project))}
          onMoveToProject={() => { setMovingSession(contextMenu.session); setDestination(""); }}
          onReviewPullRequest={onReviewPullRequest}
          onStop={onStopSession}
          onRemove={onRemoveSession}
          onAddChild={onAddSession && !contextMenu.session.lastKnownOnly ? () => onAddSession(locations.get(contextMenu.session.id)?.project ?? "", contextMenu.session) : undefined}
          onClone={onCloneSession ?? (() => {})}
          onHandoff={onHandoff ? (session) => setHandoffTarget(session) : undefined}
          onDismissBlock={onDismissBlock}
          onClose={closeContextMenu}
          offline={offlineBridges?.has(contextMenu.session.bridgeId)}
        />
      )}
      {handoffTarget && onHandoff && (
        <HandoffDialog
          sessionName={handoffTarget.name}
          onClose={() => setHandoffTarget(null)}
          onSubmit={(input) => onHandoff(handoffTarget.id, input)}
        />
      )}
    </div>
  );
}
