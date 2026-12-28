"use client";

import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import type { MapFaceProps } from "@/hooks/dashboard/useMapView";
import { stringSetCodec, usePersistentState } from "@/lib/use-persistent-state";
import type { Session } from "@/types";
import { isFinishedNotice } from "../../../../bridge/src/finished-notice";
import { inboxItemKey, isWithParent } from "../SessionInbox";
import { CloudConnectionNotice } from "../CloudConnectionNotice";
import { ListsNotThere, nothingYet } from "../MissingLists";
import { openSessionJump } from "../SessionJump";
import { ProjectMenu, useProjectDialogs, useSessionMenu } from "../SessionMenus";
import { CopyStartDetails } from "../StartGuard";
import { CopyModeSetting } from "../TerminalClipboardNotices";
import { AnswerBand, type AnswerBandProps } from "./AnswerBand";
import { elsewhere } from "./elsewhere";
import { HiddenNow } from "./HiddenLines";
import { Icon } from "./icons";
import { InboxPanel } from "./InboxPanel";
import { MapPage } from "./MapPage";
import { NoStart } from "./NewAgent";
import { StageBar, type StageBarProps } from "./StageBar";
import type { SurfaceHandle } from "./Surface";
import type { Camera, MapActions } from "./types";
import { useMapModel } from "./useMapModel";

const NONE: ReadonlySet<string> = new Set();
const nameOf = ({ name, prompt }: Session) => name || prompt?.slice(0, 36) || "The open agent";

/** An error in the map must not take the page with it, nor come again with each reload: today's page is there instead. */
class Net extends Component<{ onError: () => void; children: ReactNode }, { broken: boolean }> {
  state = { broken: false };
  static getDerivedStateFromError() { return { broken: true }; }
  componentDidCatch() { this.props.onError(); }
  render() { return this.state.broken ? null : this.props.children; }
}
export function MapFace(props: MapFaceProps) {
  const { turnOff } = props.view;
  return <Net onError={() => turnOff("stopped")}><WholeMap {...props} /></Net>;
}

/** The map as the page. It stands where today's page has its list, so that the terminal beside it is never built anew. */
function WholeMap({ c, view, hidden, inbox }: MapFaceProps) {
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
  const { atMap, toMap, offer, dismissOffer } = view, offered = offer && c.sessions.find(session => session.id === offer);
  // The open agent was removed or left its list: without one there is no bar, so no way back.
  const lost = !atMap && !wanted && !selectedSessionId && !c.openBoard;
  const openName = useRef<string | null>(null), [gone, setGone] = useState<string | null>(null);
  if (c.selectedSession) openName.current = nameOf(c.selectedSession);
  useEffect(() => { if (lost) { setGone(openName.current); toMap(); } }, [lost, toMap]);
  useEffect(() => { if (selectedSessionId) setGone(null); }, [selectedSessionId]);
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
      if (!active || active === document.body || (active.closest(".m2") && !active.closest('input, textarea, [role="dialog"]'))) terminalRef.current?.focus();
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
  const [projectMenu, setProjectMenu] = useState<{ project: string; anchor: HTMLButtonElement } | null>(null), closeProjectMenu = useCallback(() => setProjectMenu(null), []);
  // Shown again by whatever way, there is nothing to undo.
  const [justHidden, setJustHidden] = useState<string | null>(null), stillHidden = justHidden !== null && projectGroups.hiddenProjects.has(justHidden);
  useEffect(() => { if (justHidden !== null && !stillHidden) setJustHidden(null); }, [justHidden, stillHidden]);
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
    openProjectMenu: (project, anchor) => setProjectMenu({ project, anchor }),
    showProjects: names => now.current.c.projectGroups.setProjectsHidden(names, false),
    openComputers: () => now.current.c.setShowBridges(true),
    openInbox: () => { now.current.c.setOpenBoard(null); now.current.c.setInboxOpen(true); },
  }), [openMenu, setUnfolded]);
  const menuActions = useMemo(() => ({
    openComputers: () => now.current.c.setShowBridges(true), openSkills: () => now.current.c.setShowSkills(true), openSecurity: () => now.current.c.openSecurity(),
    connectComputer: () => now.current.c.setShowToken(true), reconnect: reload, newProject: () => now.current.dialogs.openCreate(), showProject: (name: string) => now.current.c.projectGroups.setProjectsHidden([name], false),
    openList: () => now.current.leave(), leave: () => now.current.c.onDisconnect?.(),
  }), []);
  const allWorkers = useCallback((shown: boolean) => setUnfolded(shown ? new Set(now.current.c.sessions.flatMap(session => session.parentSessionId ?? [])) : new Set()), [setUnfolded]);

  const look = useDark() ? "dark" : "light", tile = selectedSessionId ? tileOf(selectedSessionId) : undefined, own = c.sessionActionProps;
  const bar = useState(createLive<BarProps>)[0], band = useState(createLive<AnswerBandProps>)[0], { setFrame } = view;
  const { turnOff } = view;
  useLayoutEffect(() => {
    const net = (part: ReactNode) => <Net onError={() => turnOff("stopped")}>{part}</Net>;
    setFrame({ bar: now => net(<LiveBar live={bar} now={now} />), band: net(<LiveBand live={band} />) });
    return () => setFrame(undefined);
  }, [bar, band, setFrame, turnOff]);
  const others = (["question", "review", "stuck"] as const).reduce((sum, kind) => sum + model.waiting[kind].filter(id => id !== selectedSessionId).length, 0);
  // Finished news is no question: it stays in the inbox.
  const asked = entries.filter(entry => entry.session.id === selectedSessionId && !isFinishedNotice(entry.notice)).sort((a, b) => Number(isWithParent(a.notice)) - Number(isWithParent(b.notice)));
  useLayoutEffect(() => {
    bar.set(tile && { tile, look, actions, color: colors.get(tile.project) ?? 0, onBack: toMap, others: { count: others, onOpen: actions.openInbox }, elsewhere: elsewhere(c, tile.session.bridgeId), relaunch: own?.relaunchLabel ? { label: own.relaunchLabel, run: own.onRelaunch, disabled: own.offline } : undefined });
    band.set(selectedSessionId ? { sessionId: selectedSessionId, entries: asked, look, describeClosed: c.describeClosed, onDismiss: inbox.onDismiss, onReply: inbox.onReply, onAnswer: inbox.onAnswer,
      onTerminal: () => { if (isDesktop) c.terminalRef.current?.focus(); /* On a phone that would raise the keyboard. */ } } : undefined);
  });

  const hiddenProjects = [...projectGroups.hiddenProjects].filter(name => projectGroups.projects.has(name)), missing = nothingYet(c);
  const empty = missing ? <>{missing}{!c.connecting && <button type="button" className="m2-way" onClick={reload}>Reconnect</button>}</>
    : hiddenProjects.length ? <>All projects are hidden.<button type="button" className="m2-way" onClick={() => projectGroups.setProjectsHidden(hiddenProjects, false)}>Show them</button></> : undefined;

  const offerLine = offer && <div className="m2-gone"><p role="status">{offered ? `${nameOf(offered)} is there now.` : "The agent that was asked for is not in the list yet."}</p>
    {offered && <button type="button" className="m2-way" onClick={() => handleSelectSession(offered.id)}>Open it</button>}<CloseLine onClose={dismissOffer} /></div>;

  /** The keyboard goes back to the terminal; on a phone that would open the keys. */
  const closeInbox = () => { inbox.onClose(); if (isDesktop) requestAnimationFrame(() => c.terminalRef.current?.focus()); };

  return <>
    <NoStart.Provider value={c.hasBridges ? null : c.connecting ? "Still connecting to your computers." : "No computer is connected. Start ftown on one first."}>
    <MapPage model={model} actions={actions} look={look} hidden={hidden} phone={!isDesktop} surface={surface} camera={camera} onCamera={keepCamera} last={selectedSessionId ?? undefined} about={<>{!c.workspaceComputers && <Line c={c} />}{wanted && <p role="status" className="m2-nothing">Opening the agent that was open…</p>}<ListsNotThere c={c} />{!hidden && offerLine}{!hidden && justHidden !== null && <HiddenNow name={justHidden} onUndo={() => projectGroups.setProjectsHidden([justHidden], false)} onClose={() => setJustHidden(null)} />}{gone && <Gone name={gone} onClose={() => setGone(null)} />}</>} empty={empty}
      notes={inbox} onSearch={openSessionJump} onAllWorkers={allWorkers} inboxOpen={c.inboxOpen}
      menu={{ computers: c.computerCount, offline: Math.max(0, c.computerCount - (c.workspaceComputers || c.connectionStatus === "connected" ? c.onlineComputers : c.directlyReachableBridgeIds.size)), updates: c.updateIds.filter(id => c.updates.get(id).status?.availability === "available").length,
        hiddenProjects, leaveLabel: c.workspaceComputers ? "Return to computers" : c.localMode ? "Forget this browser" : "Disconnect",
        settings: <><CopyModeSetting clipboard={c.sessionClipboard} className="min-h-11" /><CopyStartDetails /></>, actions: c.localMode ? { ...menuActions, connectComputer: undefined } : menuActions }} />
    </NoStart.Provider>
    {/* In one place over map and terminal: when the open agent goes, the map comes, and a field in the inbox stays the same field. */}
    {c.inboxOpen && <div className="m2 m2-over-terminal" data-look={look}><InboxPanel {...inbox} onClose={hidden ? closeInbox : inbox.onClose} /></div>}
    {hidden && offerLine && <div className="m2 m2-over-terminal" data-look={look}><div className="m2-about m2-today">{offerLine}</div></div>}
    {projectMenu && (() => {
      const { project, anchor } = projectMenu, { visibleProjects, reorderProject, setProjectsHidden } = projectGroups, at = visibleProjects.indexOf(project), before = visibleProjects[at - 1], after = visibleProjects[at + 1];
      return <ProjectMenu anchor={anchor} onClose={closeProjectMenu} onSettings={project ? () => dialogs.toggleSettings(project) : undefined}
        moveUp={before === undefined ? undefined : () => reorderProject(project, before)} moveDown={after === undefined ? undefined : () => reorderProject(project, after)}
        onHide={() => { setProjectsHidden([project], true); setJustHidden(project); }} />;
    })()}
    {sessionMenu}{dialogs.settings}{dialogs.create}
  </>;
}

/** A lost line to the hub, or to this computer, stands in the header of today's page. With a workspace each computer says it for itself. */
function Line({ c: { connectionError, connectionStatus, centrifugoUrl, directlyReachableBridgeIds, localMode, token } }: { c: DashboardController }) {
  const connected = connectionStatus === "connected", [shown, setShown] = useState(false);
  // Every start is without a line for a moment.
  useEffect(() => {
    if (connected) { setShown(false); return; }
    const timer = setTimeout(() => setShown(true), 2_000);
    return () => clearTimeout(timer);
  }, [connected]);
  const words = localMode ? "This computer does not answer." : connectionStatus === "connecting" ? "Connecting to your Solo hub…" : "No connection to your Solo hub.";
  // It also takes notes of broken connections, so it is there while all is well.
  return <div className="m2-gone" hidden={!shown}>
    <p role="status">{shown && <>{words}{connectionError && ` ${connectionError}`}</>}</p>
    {!localMode && <CloudConnectionNotice connectionStatus={connectionStatus} connectionError={connectionError} centrifugoUrl={centrifugoUrl} token={token} onRetry={reload} directBridgeCount={directlyReachableBridgeIds.size}><span className="m2-way">Details</span></CloudConnectionNotice>}
    <button type="button" className="m2-way" onClick={reload}>Reconnect</button>
  </div>;
}
const reload = () => window.location.reload();
const CloseLine = ({ onClose }: { onClose: () => void }) => <button type="button" className="m2-button" aria-label="Close" title="Close" onClick={onClose}><Icon name="close" /></button>;
/** Somebody may still be typing for the agent that is gone. This line takes the keyboard, and letters do nothing here: on the map they are commands. */
function Gone({ name, onClose }: { name: string; onClose: () => void }) {
  const line = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (!document.activeElement?.closest('dialog, [role="dialog"], [role="menu"]')) line.current?.focus({ preventScroll: true }); }, []);
  return <div ref={line} tabIndex={-1} className="m2-gone" data-quiet="" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}><p role="status">{name} is no longer in the list.</p><CloseLine onClose={onClose} /></div>;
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
