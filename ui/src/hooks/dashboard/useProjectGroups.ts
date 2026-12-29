import { useMemo, useRef, useState } from "react";
import type { HomeProject } from "@/hooks/useProjectDirectory";
import { projectLabeler } from "@/lib/session-project";
import type { OfflineBridge } from "@/lib/session-reachability";
import { buildSessionTree, treeMembers, type SessionTreeNode } from "@/lib/session-tree";
import { stringSetCodec, usePersistentState } from "@/lib/use-persistent-state";
import type { Session } from "@/types";

export interface ProjectBoardControls {
  activeProjectId?: string;
  projects: HomeProject[];
  homes: Array<{ id: string; label: string }>;
  open: (project: HomeProject) => void;
  move?: (project: HomeProject, target: string) => Promise<void>;
  create: (name: string, home: string) => Promise<HomeProject>;
  change: (project: HomeProject, name: string | null) => Promise<void>;
}

export interface ProjectGroupsInput {
  boards?: ProjectBoardControls;
  sessions: Session[];
  onMoveSessionToProject?: (session: Session, project: string, detach?: boolean, projectId?: string) => Promise<void>;
  projectBridges?: ReadonlyMap<string, string[]>;
  onProjectBridgesChange?: (project: string, bridges: string[] | undefined) => void;
  projectStorageKey?: string;
  /** Computers that are currently unreachable, by bridgeId. Their sessions are greyed and their actions disabled. */
  offlineBridges?: ReadonlyMap<string, OfflineBridge>;
}

const EMPTY_ID_SET: Set<string> = new Set();

/**
 * Projects with their sessions as trees: order, hidden ones, moving and renaming. What the person chose is kept on this device.
 * One instance for a page: a second one would not learn of a change.
 */
export function useProjectGroups({ boards, sessions, onMoveSessionToProject, projectBridges, onProjectBridgesChange, projectStorageKey = "ftown:projects", offlineBridges }: ProjectGroupsInput) {
  const [projectOrder, setProjectOrder] = usePersistentState<Set<string>>(`${projectStorageKey}:order`, EMPTY_ID_SET, stringSetCodec);
  const [savedProjects, setSavedProjects] = usePersistentState<Set<string>>(projectStorageKey, EMPTY_ID_SET, stringSetCodec);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [hiddenProjects, setHiddenProjects] = usePersistentState<Set<string>>("ftown:hiddenProjects", EMPTY_ID_SET, stringSetCodec);
  const [collapsedProjects, setCollapsedProjects] = usePersistentState<Set<string>>("ftown:collapsedProjects", EMPTY_ID_SET, stringSetCodec);
  const boardProjects = boards?.projects;
  const projectOf = useMemo(() => projectLabeler(sessions, boardProjects), [sessions, boardProjects]);
  const projects = new Map<string, SessionTreeNode[]>();
  for (const root of buildSessionTree(sessions)) {
    const project = projectOf(root.session);
    const roots = projects.get(project) ?? [];
    roots.push(root);
    projects.set(project, roots);
  }
  for (const board of boards?.projects ?? []) if (!projects.has(board.name)) projects.set(board.name, []);
  for (const project of savedProjects) if (!projects.has(project)) projects.set(project, []);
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
  /** Unlike `toggleProject` it does the same whatever was there before. */
  function setProjectsHidden(names: readonly string[], hidden: boolean) {
    setHiddenProjects(previous => {
      const next = new Set(previous);
      for (const name of names) if (hidden) next.add(name); else next.delete(name);
      return next;
    });
  }
  /** Without home computers a project is only a name in this browser. `adopting` gives an existing project its board. */
  async function createProject(typed: string, home: string, adopting: boolean) {
    const name = typed.trim();
    if (boards) {
      if (!home) throw Error("Connect a home computer first.");
      if (boards.projects.some(project => project.name === name)) throw Error("This project already has a board.");
      const project = await boards.create(name, home);
      setSavedProjects(previous => new Set([...previous].filter(p => p !== name)));
      if (adopting) boards.open(project);
    } else setSavedProjects(previous => new Set(previous).add(name));
    setProjectsHidden([name], false);
  }

  return { projects, projectOf, locations, visibleProjects, hiddenProjects, collapsedProjects, setCollapsedProjects, moveError, setMoveError,
    canMoveToProject, moveToProject, changeProject, reorderProject, toggleProject, setProjectsHidden, createProject };
}
export type ProjectGroups = ReturnType<typeof useProjectGroups>;
