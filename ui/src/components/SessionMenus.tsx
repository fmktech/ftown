"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ProjectBoardControls, ProjectGroups } from "@/hooks/dashboard/useProjectGroups";
import { parsePullRequestUrl } from "@/lib/pull-request-url";
import type { OfflineBridge } from "@/lib/session-reachability";
import type { Session } from "@/types";
import { ProjectSettingsDialog } from "./ProjectSettingsDialog";
import { HandoffDialog } from "./SessionBlockBadge";
import { managersFor } from "@/lib/session-drop";
import { useClampedMenuPosition, useDismissContextMenu } from "./ContextMenu";
import { MenuIcon, type MenuIconName } from "./menu-icons";
import { SidebarFormDialog } from "./SidebarFormDialog";

type ContextMenuState = { kind: "session"; session: Session; x: number; y: number; /** Lines above the entries. */ details?: readonly string[]; /** Entries before all others. */ first?: readonly MenuEntry[] };
/** `icon`: a drawing with the class `menu-icon`. */
export interface MenuEntry { icon: ReactNode; label: string; run: () => void; disabled?: boolean }

/** Its look is in app/menus.css. `kind`: the colour of the words. */
function ContextMenuButton({ icon, label, onClick, kind, disabled = false }: {
  icon: MenuIconName | MenuEntry["icon"];
  label: string;
  onClick: () => void;
  kind?: "open" | "waits" | "danger";
  disabled?: boolean;
}) {
  return <button type="button" role="menuitem" onClick={onClick} disabled={disabled} className="session-context-menu-item" data-kind={kind}>{typeof icon === "string" ? <MenuIcon name={icon as MenuIconName} /> : icon}{label}</button>;
}

export function ProjectMenu({ anchor, onClose, onSettings, onHide, moveUp, moveDown }: {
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
  return createPortal(<div ref={ref} role="menu" aria-label="Project actions" className="action-menu" style={pos}
    onKeyDown={event => {
      if (event.key === "Escape") { event.stopPropagation(); act(); return; }
      if (event.key === "Tab") { onClose(); anchor.focus(); return; }
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
      if (next !== undefined) { event.preventDefault(); items[(next + items.length) % items.length].focus(); }
    }}>
    {onSettings && <ContextMenuButton icon="gear" label="Project settings" onClick={() => act(onSettings)} />}
    <ContextMenuButton icon="up" label="Move up" disabled={!moveUp} onClick={() => act(moveUp)} />
    <ContextMenuButton icon="down" label="Move down" disabled={!moveDown} onClick={() => act(moveDown)} />
    <ContextMenuButton icon="hide" label="Hide project" onClick={() => act(onHide)} />
  </div>, document.body);
}

function SessionContextMenu({
  menu,
  onRename,
  canMove,
  onAddChild,
  onMoveToProject,
  onMoveUnder,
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
  onMoveUnder?: () => void;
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
      className="action-menu of-session"
      style={pos}
    >
      {!!menu.details?.length && <div className="menu-details">{menu.details.map((line, index) => <p key={index}>{line}</p>)}</div>}
      {menu.first?.map(({ icon, label, run, disabled }) => <ContextMenuButton key={label} icon={icon} label={label} kind="open" disabled={disabled} onClick={() => { onClose(); run(); }} />)}
      {pullRequest && onReviewPullRequest ? (
        <ContextMenuButton icon="pr" label="Review pull request" kind="open" onClick={() => { onReviewPullRequest(menu.session.id); onClose(); }} />
      ) : pullRequest && (
        <a
          role="menuitem"
          href={pullRequest.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open pull request: PR #${pullRequest.number} in ${pullRequest.repository}: ${pullRequest.url}`}
          title={pullRequest.url}
          className="session-context-menu-item"
          data-kind="open"
          onClick={(event) => { event.stopPropagation(); onClose(); }}
        >
          <MenuIcon name="link" />Open pull request
        </a>
      )}
      {menu.session.block && onHandoff && (
        <ContextMenuButton icon="hand" label="Hand off" kind="waits" disabled={offline} onClick={() => { onHandoff(menu.session); onClose(); }} />
      )}
      {menu.session.block && onDismissBlock && (
        <ContextMenuButton icon="close" label="Dismiss badge" disabled={offline} onClick={() => { void onDismissBlock(menu.session).catch(console.error); onClose(); }} />
      )}
      {onAddChild && <ContextMenuButton icon="plus" label="Create subsession" disabled={offline} onClick={() => { onAddChild(); onClose(); }} />}
      {canMove && <ContextMenuButton icon="folder" label="Move to project…" disabled={offline} onClick={() => { onMoveToProject(); onClose(); }} />}
      {onMoveUnder && <ContextMenuButton icon="fold" label="Move under…" disabled={offline} onClick={() => { onMoveUnder(); onClose(); }} />}
      <ContextMenuButton icon="edit" label="Rename" disabled={offline} onClick={() => { onRename(menu.session); onClose(); }} />
      <ContextMenuButton icon="copy" label="Clone" disabled={offline} onClick={() => { onClone(menu.session); onClose(); }} />
      <div role="separator" className="menu-line" />
      {isRunning && <ContextMenuButton icon="stop" label="Stop" kind="danger" disabled={offline} onClick={() => { onStop(menu.session.id); onClose(); }} />}
      <ContextMenuButton icon="trash" label="Remove" kind="danger" disabled={offline} onClick={() => { onRemove(menu.session.id); onClose(); }} />
    </div>,
    document.body
  );
}

/** In the choice of a manager: none. No id of a session has a space. */
const NOBODY = "no manager";

/** The menu of a session with the dialogs it opens. `sessionMenu` is what the caller puts on the page. */
export function useSessionMenu({ groups, onAddSession, onRenameSession, onReviewPullRequest, onStopSession, onRemoveSession, onCloneSession, onHandoff, onDismissBlock, offlineBridges, managers }: {
  groups: ProjectGroups;
  /** With it the menu has "Move under…". Without it a manager is changed by dragging only. */
  managers?: { of: (session: Session) => ReturnType<typeof managersFor<Session>>; set: (sessionId: string, manager: string | null) => Promise<void> };
  onAddSession?: (project: string, parent?: Session) => void;
  onRenameSession?: (sessionId: string, name: string) => void;
  onReviewPullRequest?: (sessionId: string) => void;
  onStopSession?: (sessionId: string) => void;
  onRemoveSession?: (sessionId: string, onlyIfFinished?: boolean) => void;
  onCloneSession?: (session: Session) => void;
  onHandoff?: (sessionId: string, input: { shellType?: string; model?: string; name?: string }) => Promise<void>;
  onDismissBlock?: (session: Session) => Promise<void>;
  offlineBridges?: ReadonlyMap<string, OfflineBridge>;
}) {
  const { projects, locations, canMoveToProject, moveToProject } = groups;
  const [handoffTarget, setHandoffTarget] = useState<Session | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [movingSession, setMovingSession] = useState<Session | null>(null);
  const [destination, setDestination] = useState("");
  const [underSession, setUnderSession] = useState<Session | null>(null), under = underSession && managers?.of(underSession);
  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);
  const openMenu = useCallback((session: Session, x: number, y: number, details?: readonly string[], first?: readonly MenuEntry[]) => setContextMenu({ kind: "session", session, x, y, details, first }), []);

  const at = (session: Session) => locations.get(session.id)?.project ?? "";

  function startEditing(session: Session): void {
    setEditingSessionId(session.id);
    setEditValue(session.name || session.prompt?.slice(0, 36) || "Session");
  }

  const sessionMenu = <>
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
      {underSession && under && managers && <SidebarFormDialog title={`Move ${underSession.name || "session"} under another agent`} action="Move" disabled={destination === NOBODY ? !under.free : !under.managers.some(({ id }) => id === destination)}
        close={() => setUnderSession(null)} submit={() => managers.set(underSession.id, destination === NOBODY ? null : destination)}>
        <label className="block text-sm">Its manager
          <select className="mt-1 w-full rounded border border-[var(--border-muted)] p-2" value={destination} onChange={event => setDestination(event.target.value)}>
            <option value="" disabled>Choose an agent</option>
            {under.free && <option value={NOBODY}>No manager</option>}
            {[...under.managers].sort((a, b) => Number(at(b) === at(underSession)) - Number(at(a) === at(underSession))).map(session => <option key={session.id} value={session.id}>{session.name || session.prompt?.slice(0, 36) || "Session"}{at(session) && at(session) !== at(underSession) ? ` (${at(session)})` : ""}</option>)}
          </select></label>
      </SidebarFormDialog>}
      {contextMenu && onStopSession && onRemoveSession && (
        <SessionContextMenu
          menu={contextMenu}
          onRename={startEditing}
          canMove={Array.from(projects.keys()).some(project => canMoveToProject(contextMenu.session, project))}
          onMoveToProject={() => { setMovingSession(contextMenu.session); setDestination(""); }}
          onMoveUnder={managers && (({ managers, free }) => free || managers.length > 0)(managers.of(contextMenu.session)) ? () => { setUnderSession(contextMenu.session); setDestination(""); } : undefined}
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
  </>;
  return { menuSessionId: contextMenu?.session.id ?? null, openMenu, startEditing, sessionMenu };
}

/** Settings of a project and the dialog that creates one. */
export function useProjectDialogs({ groups, boards, upgradedBridges, projectComputers, projectBridges, onProjectBridgesChange }: {
  groups: ProjectGroups;
  boards?: ProjectBoardControls;
  upgradedBridges?: ReadonlySet<string>;
  projectComputers: Array<{ id: string; label: string }>;
  projectBridges?: ReadonlyMap<string, string[]>;
  onProjectBridgesChange?: (project: string, bridges: string[] | undefined) => void;
}) {
  const { changeProject, createProject, setMoveError } = groups;
  const [editingProject, setEditingProject] = useState<string | null>(null);
  const [newProject, setNewProject] = useState<string | null>(null);
  const [chosenHome, setChosenHome] = useState("");
  const home = boards?.homes.some(item => item.id === chosenHome) ? chosenHome : boards?.homes[0]?.id ?? "";
  const [adopting, setAdopting] = useState<string | null>(null);
  const editedHomes = boards?.projects.filter(p => p.name === editingProject);

  /** With a project it gets its board, without one a new project is asked for. */
  function openCreate(project?: string) {
    setAdopting(project ?? null); setNewProject(project ?? ""); setMoveError(null);
  }
  function toggleSettings(project: string) { setEditingProject(editingProject === project ? null : project); }

  const settings = editingProject && <ProjectSettingsDialog key={editingProject} project={editingProject}
        storageHomes={boards?.move && editedHomes?.map(editedHome => ({
          id: editedHome.id,
          home: boards.homes.find(b => b.id === editedHome.bridgeId)?.label ?? projectComputers.find(b => b.id === editedHome.bridgeId)?.label ?? editedHome.bridgeId,
          available: upgradedBridges?.has(editedHome.bridgeId) ?? false,
          destinations: boards.homes.filter(b => b.id !== editedHome.bridgeId && upgradedBridges?.has(b.id)),
          move: target => boards.move!(editedHome, target),
        }))}
        computers={projectComputers} allowed={projectBridges?.get(editingProject)}
        changeBridges={ids => onProjectBridgesChange?.(editingProject, ids)}
        changeName={to => changeProject(editingProject, to)} close={() => setEditingProject(null)} />;
  const create = newProject !== null && <SidebarFormDialog title={adopting ? "Set up project board" : "Create project"} action="Create"
        disabled={!newProject.trim() || (!!boards && !home)} close={() => { setNewProject(null); setAdopting(null); }}
        submit={() => createProject(newProject, home, !!adopting)}>
        <label className="block text-sm">Project name
          <input className="mt-1 w-full rounded border border-[var(--border-muted)] p-2" maxLength={256} value={newProject}
            disabled={!!adopting} onChange={event => setNewProject(event.target.value)} /></label>
        {boards && <label className="block text-sm">Home computer
          <select className="mt-1 w-full rounded border border-[var(--border-muted)] p-2" value={home} onChange={event => setChosenHome(event.target.value)}>
            {!boards.homes.length && <option value="">No connected computer</option>}
            {boards.homes.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select></label>}
      </SidebarFormDialog>;
  return { openCreate, toggleSettings, settings, create };
}
