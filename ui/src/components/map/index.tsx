"use client";

import { WAITS_FOR_STOP } from "@/lib/session-relaunch";
import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import type { AgentPart as Part, MapFaceProps } from "@/hooks/dashboard/useMapView";
import { besides, nextPlace, placesOf, type Place } from "@/hooks/dashboard/sides";
import type { BoardStart } from "@/hooks/useProjectDirectory";
import { useMapNews } from "@/hooks/dashboard/useMapNews";
import { acts } from "@/lib/person";
import { stringSetCodec, usePersistentState } from "@/lib/use-persistent-state";
import type { Session } from "@/types";
import { isFinishedNotice } from "../../../../bridge/src/finished-notice";
import { inboxItemKey, isWithParent } from "../SessionInbox";
import { CloudConnectionNotice } from "../CloudConnectionNotice";
import { ListsNotThere, nothingYet } from "../MissingLists";
import { openSessionJump } from "../SessionJump";
import { ProjectMenu, useProjectDialogs, useSessionMenu } from "../SessionMenus";
import { AgentPart } from "./AgentPart";
import { aboutAgent } from "./pieces";
import { managersFor } from "@/lib/session-drop";
import { CopyStartDetails } from "../StartGuard";
import { CopyModeSetting } from "../TerminalClipboardNotices";
import { AnswerBand, type AnswerBandProps } from "./AnswerBand";
import { elsewhere } from "./elsewhere";
import { HiddenNow } from "./HiddenLines";
import { Icon } from "./icons";
import { InboxPanel } from "./InboxPanel";
import { MapPage } from "./MapPage";
import { NoStart } from "./NewAgent";
import { AskFirst, isSideKey, WaitPlace } from "./Beside";
import { showPane } from "../PhoneTabs";
import type { PhoneView } from "./phone-places";
import { StageBar, type StageBarProps } from "./StageBar";
import type { SurfaceHandle } from "./Surface";
import type { Camera, MapActions, MapTile } from "./types";
import { useDigests } from "./useDigests";
import { useMapModel } from "./useMapModel";
import { useReviews } from "./useReviews";

/** The other one of two may come so much later and still take its place. */
const PARTNER_WAIT_MS = 9_000;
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
  const page = useRef<HTMLDivElement>(null), { glance, on: glances, setOn: setGlances } = useDigests(c, store, !hidden, page);
  const reviews = useReviews(c, store), known = useMemo(() => new Set([...seen, ...reviews.away]), [seen, reviews.away]);
  const { model, colors, tileOf } = useMapModel(c, unfolded, known, () => surface.current?.isMoving() ?? false, hidden, `${store}:colors`, glance);
  // Finished news was seen once its agent or the inbox was open. What left the inbox is forgotten.
  const { inbox: entries, inboxOpen } = c, besideIds = useMemo(() => c.pair ? besides(c.sides).map(place => c.sides.ids[place]) : [], [c.pair, c.sides]), looked = inboxOpen ? "all" : hidden ? selectedSessionId : null;
  useEffect(() => {
    if (!looked) return;
    const open = entries.map(entry => [inboxItemKey(entry), entry.session.id] as const);
    setSeen(before => {
      const next = new Set(open.filter(([key, id]) => before.has(key) || looked === "all" || id === looked || besideIds.includes(id)).map(([key]) => key));
      return next.size === before.size && [...next].every(key => before.has(key)) ? before : next;
    });
  }, [looked, besideIds, entries, setSeen]);
  const { setCount } = view, count = model.waiting.question.length + model.waiting.review.length + model.waiting.stuck.length;
  useEffect(() => setCount(count), [count, setCount]);

  const now = useRef({ c, dialogs: undefined as unknown as ReturnType<typeof useProjectDialogs>, addSession: (() => {}) as (project: string, parent?: Session) => void, leave: view.turnOff });
  now.current.c = c;
  // Back, forward and a reload name an agent; it opens as soon as it is in the list.
  const { wanted, wantedPair, arrived, standing, offerIt } = view, listed = (id: string | null | undefined) => !!id && c.sessions.some(session => session.id === id), there = listed(wanted);
  /** The other one of two that stood beside each other. It takes its place without the keyboard, or is offered to somebody who went on. */
  const [late, setLate] = useState<{ id: string; asked: number } | null>(null), partner = wantedPair?.find(id => id !== wanted) ?? null, partnerThere = listed(partner);
  const { restoreSides, besideLater } = c;
  useEffect(() => {
    if (!wanted) return;
    const open = (first: string, second: string | null) => {
      const place = wantedPair?.indexOf(first) as Place | undefined;
      const other = first === wanted ? partner : wanted;
      if (wantedPair && place !== undefined && other) restoreSides(first, other, place); else if (selectedSessionId !== first) handleSelectSession(first);
      setLate(second && !now.current.c.sides.ids.includes(second) ? { id: second, asked: acts() } : null);
      arrived();
    };
    if (there) { open(wanted, partner); return; }
    // The other one is there: it does not wait for ever.
    if (!partner || !partnerThere) return;
    const timer = window.setTimeout(() => open(partner, wanted), PARTNER_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [there, wanted, wantedPair, partner, partnerThere, selectedSessionId, handleSelectSession, restoreSides, arrived]);
  const lateThere = listed(late?.id), lateSince = useRef(0);
  useEffect(() => { lateSince.current = performance.now(); }, [late]);
  useEffect(() => {
    if (!late || !lateThere) return;
    setLate(null);
    if (acts() === late.asked && performance.now() - lateSince.current < PARTNER_WAIT_MS && !besides(now.current.c.sides).length) besideLater(late.id); else offerIt(late.id);
  }, [late, lateThere, besideLater, offerIt]);
  useEffect(() => { if (hidden && selectedSessionId) standing(selectedSessionId, c.pair ? c.sides.ids as readonly [string, string] : null); }, [hidden, selectedSessionId, c.pair, c.sides.ids, standing]);
  const { atMap, toMap, offer, dismissOffer } = view, offered = offer && c.sessions.find(session => session.id === offer);
  // The open agent was removed or left its list: without one there is no bar, so no way back.
  const lost = !atMap && !wanted && !selectedSessionId && !c.openBoard;
  useEffect(() => { if (lost) toMap(); }, [lost, toMap]);
  // Coming back: the focus leaves the hidden terminal, or the map's letters would go to its program.
  const before = useRef(hidden);
  useEffect(() => {
    if (before.current && !hidden && selectedSessionId) surface.current?.goTo(selectedSessionId);
    before.current = hidden;
  }, [hidden, selectedSessionId]);
  // An opened agent gets the keyboard, unless something else has taken it (a review, a dialog). On a phone that would raise the keys.
  // One frame later: the Enter that opened it must not reach its program.
  // Not when the other of two has gone: letters meant for it may still follow.
  const { asked: askedFor, active } = c.sides;
  /** The frame of a side that has the keyboard only until its terminal is there. A review puts it on the frame too, and there it stays. */
  const held = useRef<HTMLElement | null>(null);
  const inAnother = useCallback((place: Place, at: Element | null) => now.current.c.both.some((side, other) => other !== place && !!side.workspaceFocusRef.current?.contains(at)), []);
  const keyboardTo = useCallback((place: Place) => {
    const side = now.current.c.both[place], stage = side.workspaceFocusRef.current, before = side.keyboardAt.current;
    const inside = () => !!stage?.contains(document.activeElement) && document.activeElement !== stage;
    if (before?.isConnected) before.focus({ preventScroll: true });
    if (!inside()) side.terminalRef.current?.focus();
    if (!inside()) stage?.querySelector<HTMLElement>("[data-wait], [role=tab][aria-selected=true]")?.focus();
    // Whatever happens, it is not in the other terminal.
    if (!inside() && inAnother(place, document.activeElement)) { stage?.focus(); held.current = stage; }
  }, []);
  // At once: the next letter is meant for the agent that was asked for.
  useLayoutEffect(() => {
    if (hidden && askedFor && inAnother(active, document.activeElement)) keyboardTo(active);
  }, [hidden, askedFor, active, keyboardTo]);
  useEffect(() => {
    if (!hidden || !askedFor || !isDesktop) return;
    const frame = requestAnimationFrame(() => {
      const at = document.activeElement;
      // In the other side it is only left over: Safari puts it on the frame around a clicked button, and a closed dialog gives it back there.
      const leftOver = inAnother(now.current.c.sides.active, at);
      if (!at || leftOver || at === document.body || at === held.current || (at.closest(".m2") && !at.closest('input, textarea, [role="dialog"], [data-wait]'))) keyboardTo(now.current.c.sides.active);
      held.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [hidden, askedFor, isDesktop, keyboardTo]);
  // The right terminal takes the keyboard from the place that waited for it.
  const waited = useRef(false);
  useEffect(() => {
    if (!c.rightStarted || !waited.current) return;
    waited.current = false;
    // One frame later its terminal is made.
    requestAnimationFrame(() => { if (now.current.c.sides.active === 1 && (!document.activeElement || document.activeElement === document.body)) now.current.c.both[1].terminalRef.current?.focus(); });
  }, [c.rightStarted]);
  useEffect(() => {
    if (!hidden) return;
    const press = (event: KeyboardEvent) => {
      const { c } = now.current;
      if (!isSideKey(event) || document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]')) return;
      // Before the terminal: it is no key for its program.
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) { c.setGone(null); c.goToSide(c.pair ? nextPlace(c.sides) : c.sides.active); }
    };
    // A click into an agent's page moves the keyboard there, and the browser tells only that this page has lost it.
    const away = () => requestAnimationFrame(() => {
      const at = document.activeElement, { c } = now.current;
      if (at instanceof HTMLIFrameElement) for (const place of placesOf(c.sides)) if (c.both[place].workspaceFocusRef.current?.contains(at)) c.focusSide(place, at);
    });
    window.addEventListener("keydown", press, true); window.addEventListener("blur", away);
    return () => { window.removeEventListener("keydown", press, true); window.removeEventListener("blur", away); };
  }, [hidden]);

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
    onRemoveSession: c.requestRemove, onCloneSession: c.handleCloneSession, onHandoff: c.handleHandoff, onDismissBlock: c.dismissSessionBlock, offlineBridges: c.offlineBridges,
    managers: { of: session => managersFor(session, c.sessions, id => c.offlineBridges.has(id)), set: c.setSessionParent } });
  const dialogs = useProjectDialogs({ groups: projectGroups, boards: c.boards, upgradedBridges: c.upgradedBridges, projectBridges: c.projectBridges, onProjectBridgesChange: c.changeProjectBridges,
    projectComputers: c.securityBridges.filter(b => c.workspaceById?.has(b.bridgeId) || b.security.status !== "revoked").map(b => ({ id: b.bridgeId, label: b.label || b.bridgeId })) });
  const [projectMenu, setProjectMenu] = useState<{ project: string; anchor: HTMLButtonElement } | null>(null), closeProjectMenu = useCallback(() => setProjectMenu(null), []);
  // Shown again by whatever way, there is nothing to undo.
  const [justHidden, setJustHidden] = useState<string | null>(null), stillHidden = justHidden !== null && projectGroups.hiddenProjects.has(justHidden);
  useEffect(() => { if (justHidden !== null && !stillHidden) setJustHidden(null); }, [justHidden, stillHidden]);
  // One set of actions for the whole life of the map: a new one would draw every tile again with each piece of news.
  now.current = { c, dialogs, addSession, leave: view.turnOff };
  const boardAt = (name: string, id?: string, start?: BoardStart) => {
    const { boards, setOpenBoard } = now.current.c, board = boards?.projects.find(project => id ? project.id === id : project.name === name);
    if (board) setOpenBoard({ ...board, start }); else if (!start) now.current.dialogs.openCreate(name);
  };
  const actions = useMemo<MapActions>(() => ({
    openAgent: id => now.current.c.handleSelectSession(id),
    openPreview: id => { const agent = now.current.c.sessions.find(session => session.id === id); now.current.c.handleSelectSession(id, false, side => { if (agent) side.showPreviewOf(agent); }); },
    openReview: id => now.current.c.handleReviewPullRequest(id),
    openAgentMenu: (session, x, y, details = [], first) => openMenu(session, x, y, [...details, ...aboutAgent(session)], first),
    toggleWorkers: id => setUnfolded(before => { const next = new Set(before); if (!next.delete(id)) next.add(id); return next; }),
    newAgent: (project, parent) => now.current.addSession(project, parent),
    openBoard: (name, id) => boardAt(name, id), openTicket: (name, ticket, id) => boardAt(name, id, { ticket }), openTalk: (name, thread, id) => boardAt(name, id, { thread: thread?.threadId ?? null }),
    openProjectMenu: (project, anchor) => setProjectMenu({ project, anchor }),
    dismissNotes: reviews.dismiss,
    showProjects: names => now.current.c.projectGroups.setProjectsHidden(names, false),
    openComputers: () => now.current.c.setShowBridges(true),
    openInbox: () => { now.current.c.setOpenBoard(null); now.current.c.setInboxOpen(true); },
  }), [openMenu, setUnfolded]);
  const menuActions = useMemo(() => ({
    openComputers: () => now.current.c.setShowBridges(true), openSkills: () => now.current.c.setShowSkills(true), openSecurity: () => now.current.c.openSecurity(),
    connectComputer: () => now.current.c.setShowToken(true), reconnect: reload, newProject: () => now.current.dialogs.openCreate(), showProject: (name: string) => now.current.c.projectGroups.setProjectsHidden([name], false),
    toggleBoards: () => setGlances(before => ({ ...before, boards: !before.boards })), toggleTalks: () => setGlances(before => ({ ...before, talks: !before.talks })),
    openList: () => now.current.leave(), leave: () => now.current.c.onDisconnect?.(),
  }), []);
  const allWorkers = useCallback((shown: boolean) => setUnfolded(shown ? new Set(now.current.c.sessions.flatMap(session => session.parentSessionId ?? [])) : new Set()), [setUnfolded]);

  const bars = useState(() => [createLive<BarProps>(), createLive<BarProps>()])[0], bands = useState(() => [createLive<AnswerBandProps>(), createLive<AnswerBandProps>()])[0], agents = useState(() => createLive<TileOf>())[0], { setFrame } = view;
  const { turnOff } = view;
  useLayoutEffect(() => {
    const net = (part: ReactNode) => <Net onError={() => turnOff("stopped")}>{part}</Net>;
    setFrame({ bar: bars.map(live => now => net(<LiveBar live={live} now={now} />)), band: bands.map(live => net(<LiveBand live={live} />)), wait: net(<WaitPlace live={bars[1]} left={waited} />), agent: (id, part) => net(<LiveAgent live={agents} id={id} part={part} />) });
    return () => setFrame(undefined);
  }, [bars, bands, agents, setFrame, turnOff]);
  const others = (["question", "review", "stuck"] as const).reduce((sum, kind) => sum + model.waiting[kind].filter(id => id !== selectedSessionId && !besideIds.includes(id)).length, 0);
  const lines = useRef([0, 1].map(() => ({ id: null as string | null, line: false }))), [askedLine, setAskedLine] = useState<readonly number[]>([0, 0]);
  useLayoutEffect(() => {
    for (const place of [0, 1] as const) {
      const id = c.sides.ids[place], side = c.both[place], tile = id ? tileOf(id) : undefined, own = side.sessionActionProps, first = c.pair ? place === 0 : place === active;
      const waits = tile?.notes.find(note => (note.kind === "review" || (note.kind === "question" && !note.entry)) && note.sessionId === id);
      // Finished news is no question: it stays in the inbox.
      const asked = entries.filter(entry => entry.session.id === id && !isFinishedNotice(entry.notice)).sort((a, b) => Number(isWithParent(a.notice)) - Number(isWithParent(b.notice)));
      // While somebody types on a phone the line below the terminal stays as it was: there, or not there.
      const kept = lines.current[place], line = asked.length > 0 || !!waits;
      if (!side.typing || kept.id !== id) lines.current[place] = { id, line };
      const hold = side.typing ? lines.current[place].line ? "line" as const : "none" as const : undefined, count = asked.filter(entry => !isWithParent(entry.notice)).length || (waits ? 1 : 0);
      // The map behind a terminal is drawn anew only now and then: what the agent has comes from the page.
      bars[place].set(tile && { tile: side.selectedSession ? { ...tile, session: side.selectedSession } : tile, actions, color: colors.get(tile.project) ?? 0, ...(first && { onBack: toMap, others: { count: others, onOpen: actions.openInbox }, elsewhere: elsewhere(c, tile.session.bridgeId) }),
        ...(!isDesktop && { phone: { open: c.mobileTab === "sessions" ? "terminal" : c.mobileTab, typing: side.typing, overview: c.selectedHasChildren, review: c.reviewOpen,
          pane: c.sidePaneOpen ? { waits: c.openAttentionPane === "shown" || !c.previewOpen, more: !c.previewOpen } : null,
          go: (view: PhoneView) => { if (view === "preview") showPane(c); else c.handleMobileTabSwitch(view); } } }),
        previewNew: side.previewNew, overview: side.overviewOffer, ...(hold === "none" && count > 0 && { own: { count, onOpen: () => { side.releaseTyping(); setAskedLine(before => before.map((count, at) => at === place ? count + 1 : count)); } } }),
        relaunch: own?.relaunchLabel ? { label: own.relaunchWaits ? `${own.relaunchLabel}. ${WAITS_FOR_STOP}` : own.relaunchLabel, run: own.onRelaunch, disabled: own.offline } : undefined, ...(c.pair && { keys: place === active, onClose: () => c.closeSide(place) }), ...(c.canBeside && { onSplit: () => openSessionJump(true) }) });
      bands[place].set(id ? { sessionId: id, entries: asked, hold, asked: askedLine[place], ...(waits && { waits: { kind: waits.kind as "review" | "question", text: waits.text, onDismiss: () => actions.dismissNotes([waits]) } }), describeClosed: c.describeClosed, onDismiss: inbox.onDismiss, onReply: inbox.onReply, onAnswer: inbox.onAnswer,
        onTerminal: () => { if (isDesktop) side.terminalRef.current?.focus(); /* On a phone that would raise the keyboard. */ } } : undefined);
    }
  });

  // Four parts ask for the same agent. Once for each drawing of the map.
  useLayoutEffect(() => { const known = new Map<string, MapTile | undefined>(); agents.set(id => { if (!known.has(id)) known.set(id, tileOf(id)); return known.get(id); }); });

  const hiddenProjects = [...projectGroups.hiddenProjects].filter(name => projectGroups.projects.has(name)), missing = nothingYet(c);
  const empty = missing ? <>{missing}{!c.connecting && <button type="button" className="m2-way" onClick={reload}>Reconnect</button>}</>
    : hiddenProjects.length ? <>All projects are hidden.<button type="button" className="m2-way" onClick={() => projectGroups.setProjectsHidden(hiddenProjects, false)}>Show them</button></> : undefined;

  const offerLine = offer && <div className="m2-gone"><p role="status">{offered ? `${nameOf(offered)} is there now.` : "The agent that was asked for is not in the list yet."}</p>
    {offered && <button type="button" className="m2-way" onClick={() => handleSelectSession(offered.id)}>Open it</button>}<CloseLine onClose={dismissOffer} /></div>;

  const { news, close: closeNews } = useMapNews(accountId ?? userId, "first", !hidden && !wanted);
  const newsLine = news && <div className="m2-gone"><p role="status">This is your map of all agents. For a plain list, choose Classic view in the menu.</p><CloseLine onClose={closeNews} /></div>;

  const { gone, setGone } = c, goneLine = gone && <Gone names={gone.names} keyboard={gone.keyboard} onClose={() => { setGone(null); if (hidden && isDesktop) requestAnimationFrame(() => keyboardTo(active)); }} />;
  /** The keyboard goes back to the terminal; on a phone that would open the keys. */
  const closeInbox = () => { inbox.onClose(); if (isDesktop) requestAnimationFrame(() => keyboardTo(active)); };

  return <>
    <NoStart.Provider value={c.hasBridges ? null : c.connecting ? "Still connecting to your computers." : "No computer is connected. Start ftown on one first."}>
    <MapPage model={model} actions={actions} hidden={hidden} phone={!isDesktop} page={page} surface={surface} camera={camera} onCamera={keepCamera} last={selectedSessionId ?? undefined} about={<>{!c.workspaceComputers && <Line c={c} />}{newsLine}{wanted && <p role="status" className="m2-nothing">Opening the agent that was open…</p>}<ListsNotThere c={c} />{!hidden && offerLine}{!hidden && goneLine}{!hidden && reviews.line}{!hidden && justHidden !== null && <HiddenNow name={justHidden} onUndo={() => projectGroups.setProjectsHidden([justHidden], false)} onClose={() => setJustHidden(null)} />}</>} empty={empty}
      notes={inbox} onSearch={openSessionJump} onAllWorkers={allWorkers} inboxOpen={c.inboxOpen}
      menu={{ ...glances, computers: c.computerCount, offline: Math.max(0, c.computerCount - (c.workspaceComputers || c.connectionStatus === "connected" ? c.onlineComputers : c.directlyReachableBridgeIds.size)), updates: c.updateIds.filter(id => c.updates.get(id).status?.availability === "available").length,
        hiddenProjects, leaveLabel: c.leaveLabel,
        settings: <><CopyModeSetting clipboard={c.sessionClipboard} className="min-h-11" /><CopyStartDetails /></>, actions: c.localMode ? { ...menuActions, connectComputer: undefined } : menuActions }} />
    </NoStart.Provider>
    {/* In one place over map and terminal: when the open agent goes, the map comes, and a field in the inbox stays the same field. */}
    {c.inboxOpen && <div className="m2 m2-over-terminal"><InboxPanel {...inbox} onClose={hidden ? closeInbox : inbox.onClose} /></div>}
    {hidden && (offerLine || goneLine || reviews.line) && <div className="m2 m2-over-terminal"><div className="m2-about m2-today">{offerLine}{goneLine}{reviews.line}</div></div>}
    {c.replacing && <AskFirst key={c.replacing.standing} c={c} asked={c.replacing} onKeep={() => { c.setReplacing(null); requestAnimationFrame(() => keyboardTo(active)); }} />}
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
function Gone({ names, keyboard, onClose }: { names: readonly string[]; keyboard: boolean; onClose: () => void }) {
  const line = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (keyboard && !document.activeElement?.closest('dialog, [role="dialog"], [role="menu"]')) line.current?.focus({ preventScroll: true }); }, [keyboard, names]);
  return <div ref={line} tabIndex={-1} className="m2-gone" data-quiet="" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}><p role="status">{names.join(" and ")} {names.length > 1 ? "are" : "is"} no longer in the list.</p><CloseLine onClose={onClose} /></div>;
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
type TileOf = (id: string) => MapTile | undefined;
function LiveAgent({ live, id, part }: { live: Live<TileOf>; id: string; part: Part }) {
  const tile = useSyncExternalStore(live.listen, live.get)?.(id);
  return tile ? <AgentPart tile={tile} part={part} /> : null;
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
