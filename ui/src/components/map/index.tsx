"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { MapFaceProps } from "@/hooks/dashboard/useMapView";
import { stringSetCodec, usePersistentState } from "@/lib/use-persistent-state";
import type { Session } from "@/types";
import { isFinishedNotice } from "../../../../bridge/src/finished-notice";
import { inboxItemKey, isWithParent } from "../SessionInbox";
import { openSessionJump } from "../SessionJump";
import { useProjectDialogs, useSessionMenu } from "../SessionMenus";
import { CopyStartDetails } from "../StartGuard";
import { CopyModeSetting } from "../TerminalClipboardNotices";
import { AnswerBand, type AnswerBandProps } from "./AnswerBand";
import { InboxPanel } from "./InboxPanel";
import { MapPage } from "./MapPage";
import { StageBar, type StageBarProps } from "./StageBar";
import type { SurfaceHandle } from "./Surface";
import type { Camera, MapActions } from "./types";
import { useMapModel } from "./useMapModel";

const NONE: ReadonlySet<string> = new Set();

/** The map as the page. It stands where today's page has its list, so that the terminal beside it is never built anew. */
export function MapFace({ c, view, hidden, inbox }: MapFaceProps) {
  const { accountId, userId, handleSelectSession, handleReviewPullRequest, isDesktop, selectedSessionId } = c;
  const store = `ftown:map2:${accountId ?? userId}`;
  const [unfolded, setUnfolded] = usePersistentState<Set<string>>(`${store}:unfolded`, NONE as Set<string>, stringSetCodec);
  const [camera, setCamera] = useState<Camera | undefined>(() => readCamera(`${store}:camera`));
  const surface = useRef<SurfaceHandle>(null);
  const [seen, setSeen] = usePersistentState<Set<string>>(`${store}:seen`, NONE as Set<string>, stringSetCodec);
  const { model, colors, tileOf } = useMapModel(c, unfolded, seen, () => surface.current?.isMoving() ?? false, hidden, `${store}:colors`);
  // Finished news was seen once its agent or the inbox was open. What left the inbox is forgotten.
  const { inbox: entries, inboxOpen } = c, looked = inboxOpen ? "all" : hidden ? selectedSessionId : null;
  useEffect(() => {
    if (!looked) return;
    const open = entries.map(entry => [inboxItemKey(entry), entry.session.id] as const);
    setSeen(before => {
      const next = new Set(open.filter(([key, id]) => before.has(key) || looked === "all" || id === looked).map(([key]) => key));
      return next.size === before.size && [...next].every(key => before.has(key)) ? before : next;
    });
  }, [looked, entries, setSeen]);
  const { setCount } = view, count = model.waiting.question.length + model.waiting.review.length + model.waiting.stuck.length;
  useEffect(() => setCount(count), [count, setCount]);

  // Back, forward and a reload name an agent; it opens as soon as it is in the list.
  const { wanted, arrived } = view, there = !!wanted && c.sessions.some(session => session.id === wanted);
  useEffect(() => {
    if (!there || !wanted) return;
    if (selectedSessionId !== wanted) handleSelectSession(wanted);
    arrived();
  }, [there, wanted, selectedSessionId, handleSelectSession, arrived]);
  // Coming back: the focus leaves the hidden terminal, or the map's letters would go to its program.
  const before = useRef(hidden);
  useEffect(() => {
    if (before.current && !hidden && selectedSessionId) surface.current?.goTo(selectedSessionId);
    before.current = hidden;
  }, [hidden, selectedSessionId]);
  // An opened agent gets the keyboard, unless something else has taken it (a review, a dialog). On a phone that would raise the keys.
  // One frame later: the Enter that opened it must not reach its program.
  const { terminalRef } = c;
  useEffect(() => {
    if (!hidden || !selectedSessionId || !isDesktop) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body || active.closest(".m2")) terminalRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [hidden, selectedSessionId, isDesktop, terminalRef]);

  const keepCamera = useCallback((next: Camera) => {
    setCamera(next);
    try { localStorage.setItem(`${store}:camera`, JSON.stringify(next)); } catch { /* Only until the next load. */ }
  }, [store]);
  const { hasBridges, projectGroups, setSessionDefaults, setShowNewSession } = c;
  const addSession = useCallback((project: string, parent?: Session) => {
    setSessionDefaults({ source: `map:${project}:${parent?.id ?? ""}`, projectName: project || undefined, ...(parent && { parentSessionId: parent.id, parentBridgeId: parent.bridgeId, bridgeId: parent.bridgeId, shellType: parent.shellType }) });
    setShowNewSession(true);
  }, [setSessionDefaults, setShowNewSession]);
  const { openMenu, sessionMenu } = useSessionMenu({ groups: projectGroups, onAddSession: hasBridges ? addSession : undefined, onRenameSession: c.renameSession, onReviewPullRequest: handleReviewPullRequest, onStopSession: c.requestStop,
    onRemoveSession: c.requestRemove, onCloneSession: c.handleCloneSession, onHandoff: c.handleHandoff, onDismissBlock: c.dismissSessionBlock, offlineBridges: c.offlineBridges });
  const dialogs = useProjectDialogs({ groups: projectGroups, boards: c.boards, upgradedBridges: c.upgradedBridges, projectBridges: c.projectBridges, onProjectBridgesChange: c.changeProjectBridges,
    projectComputers: c.securityBridges.filter(b => c.workspaceById?.has(b.bridgeId) || b.security.status !== "revoked").map(b => ({ id: b.bridgeId, label: b.label || b.bridgeId })) });
  // One set of actions for the whole life of the map: a new one would draw every tile again with each piece of news.
  const now = useRef({ c, dialogs, addSession, leave: view.turnOff });
  now.current = { c, dialogs, addSession, leave: view.turnOff };
  const actions = useMemo<MapActions>(() => ({
    openAgent: id => now.current.c.handleSelectSession(id),
    openPreview: id => { now.current.c.handleSelectSession(id); now.current.c.setPreviewOpen(true); },
    openReview: id => now.current.c.handleReviewPullRequest(id),
    openAgentMenu: openMenu,
    toggleWorkers: id => setUnfolded(before => { const next = new Set(before); if (!next.delete(id)) next.add(id); return next; }),
    newAgent: (project, parent) => now.current.addSession(project, parent),
    openBoard: name => {
      const { boards, setOpenBoard } = now.current.c, board = boards?.projects.find(project => project.name === name);
      if (board) setOpenBoard(board); else now.current.dialogs.openCreate(name);
    },
    openProjectSettings: name => now.current.dialogs.toggleSettings(name),
    openComputers: () => now.current.c.setShowBridges(true),
    openInbox: () => { now.current.c.setOpenBoard(null); now.current.c.setInboxOpen(true); },
  }), [openMenu, setUnfolded]);
  const menuActions = useMemo(() => ({
    openComputers: () => now.current.c.setShowBridges(true), openSkills: () => now.current.c.setShowSkills(true), openSecurity: () => now.current.c.openSecurity(),
    connectComputer: () => now.current.c.setShowToken(true), newProject: () => now.current.dialogs.openCreate(), showProject: (name: string) => now.current.c.projectGroups.toggleProject(name),
    openList: () => now.current.leave(), leave: () => now.current.c.onDisconnect?.(),
  }), []);
  const allWorkers = useCallback((shown: boolean) => setUnfolded(shown ? new Set(now.current.c.sessions.flatMap(session => session.parentSessionId ?? [])) : new Set()), [setUnfolded]);

  const look = useDark() ? "dark" : "light", tile = selectedSessionId ? tileOf(selectedSessionId) : undefined, own = c.sessionActionProps;
  const bar = useState(createLive<BarProps>)[0], band = useState(createLive<AnswerBandProps>)[0], { setFrame, toMap } = view;
  useLayoutEffect(() => { setFrame({ bar: now => <LiveBar live={bar} now={now} />, band: <LiveBand live={band} /> }); return () => setFrame(undefined); }, [bar, band, setFrame]);
  const others = (["question", "review", "stuck"] as const).reduce((sum, kind) => sum + model.waiting[kind].filter(id => id !== selectedSessionId).length, 0);
  // Finished news is no question: it stays in the inbox.
  const asked = entries.filter(entry => entry.session.id === selectedSessionId && !isFinishedNotice(entry.notice)).sort((a, b) => Number(isWithParent(a.notice)) - Number(isWithParent(b.notice)));
  useLayoutEffect(() => {
    bar.set(tile && { tile, look, actions, color: colors.get(tile.project) ?? 0, onBack: toMap, others: { count: others, onOpen: actions.openInbox }, relaunch: own?.relaunchLabel ? { label: own.relaunchLabel, run: own.onRelaunch, disabled: own.offline } : undefined });
    band.set(selectedSessionId ? { sessionId: selectedSessionId, entries: asked, look, describeClosed: c.describeClosed, onDismiss: inbox.onDismiss, onReply: inbox.onReply, onAnswer: inbox.onAnswer,
      onTerminal: () => { if (isDesktop) c.terminalRef.current?.focus(); /* On a phone that would raise the keyboard. */ } } : undefined);
  });

  /** The keyboard goes back to the terminal; on a phone that would open the keys. */
  const closeInbox = () => { inbox.onClose(); if (isDesktop) requestAnimationFrame(() => c.terminalRef.current?.focus()); };

  return <>
    <MapPage model={model} actions={actions} look={look} hidden={hidden} phone={!isDesktop} surface={surface} camera={camera} onCamera={keepCamera} last={selectedSessionId ?? undefined}
      notes={inbox} onSearch={openSessionJump} onAllWorkers={allWorkers} inboxOpen={c.inboxOpen} inbox={<InboxPanel {...inbox} />}
      menu={{ computers: c.computerCount, offline: Math.max(0, c.computerCount - c.onlineComputers), updates: c.updateIds.filter(id => c.updates.get(id).status?.availability === "available").length,
        hiddenProjects: [...projectGroups.hiddenProjects].filter(name => projectGroups.projects.has(name)), leaveLabel: c.workspaceComputers ? "Return to computers" : c.localMode ? "Forget this browser" : "Disconnect",
        settings: <><CopyModeSetting clipboard={c.sessionClipboard} className="min-h-11" /><CopyStartDetails /></>, actions: c.localMode ? { ...menuActions, connectComputer: undefined } : menuActions }} />
    {hidden && c.inboxOpen && <div className="m2 m2-over-terminal" data-look={look}><InboxPanel {...inbox} onClose={closeInbox} /></div>}
    {sessionMenu}{dialogs.settings}{dialogs.create}
  </>;
}

type BarProps = Omit<StageBarProps, "now">;
/** What stands around the terminal, handed over without drawing the page and its terminal again. */
function createLive<T>() {
  let value: T | undefined;
  const listeners = new Set<() => void>();
  return { get: () => value, set: (next: T | undefined) => { value = next; listeners.forEach(tell => tell()); }, listen: (tell: () => void) => { listeners.add(tell); return () => { listeners.delete(tell); }; } };
}
type Live<T> = ReturnType<typeof createLive<T>>;
function LiveBar({ live, now }: { live: Live<BarProps>; now: StageBarProps["now"] }) {
  const props = useSyncExternalStore(live.listen, live.get);
  return props ? <StageBar {...props} now={now} /> : null;
}
function LiveBand({ live }: { live: Live<AnswerBandProps> }) {
  const props = useSyncExternalStore(live.listen, live.get);
  return props ? <AnswerBand {...props} /> : null;
}

function readCamera(key: string): Camera | undefined {
  try {
    const { x, y, zoom } = JSON.parse(localStorage.getItem(key) ?? "null") as Camera;
    return [x, y, zoom].every(Number.isFinite) && zoom >= 0.1 && zoom <= 1.5 && Math.max(Math.abs(x), Math.abs(y)) < 50_000 ? { x, y, zoom } : undefined;
  } catch { return undefined; }
}

function useDark(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)"), change = () => setDark(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return dark;
}
