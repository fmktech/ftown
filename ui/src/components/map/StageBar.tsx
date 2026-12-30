import { useRef, useSyncExternalStore, type KeyboardEvent } from "react";
import { overviewWords, type OverviewOffer } from "@/lib/overview-away";
import type { TerminalNow } from "../Terminal";
import type { Elsewhere } from "./elsewhere";
import { Icon, LineIcon, Mark, type IconName } from "./icons";
import { phoneRoom, phoneRow, type PhonePlace, type PhoneRow, type PhoneView } from "./phone-places";
import type { MapActions, MapComputer, MapTile } from "./types";
import "./stage.css";

const LINE = { checking: "Checking connection", reconnecting: "Reconnecting" } as const;
const PATH: Record<MapComputer["path"], { icon: IconName; words: string }> = {
  local: { icon: "home", words: "This computer" }, direct: { icon: "direct", words: "Direct connection" },
  relay: { icon: "relay", words: "Encrypted relay" }, offline: { icon: "off", words: "Offline" },
};

export interface StageBarProps {
  tile: MapTile;
  /** The project's colour, 0 to 7. */
  color: number;
  now: TerminalNow;
  actions: Pick<MapActions, "openAgentMenu" | "openComputers" | "openPreview" | "openReview">;
  /** Missing in the second of two terminals. */
  onBack?: () => void;
  /** Other agents that wait for the person: the map with its notes is covered now. */
  others?: { count: number; onOpen: () => void };
  /** What waits of this agent and is not shown yet, because somebody types: only on a phone. */
  own?: { count: number; onOpen: () => void };
  /** The Overview of this manager is closed: its button, and what it would say. */
  overview?: OverviewOffer | null;
  /** The preview is new. */
  previewNew?: boolean;
  /** What is wrong with other computers. The map says it, and is covered now. */
  elsewhere?: Elsewhere;
  /** Only for an agent that has ended. */
  relaunch?: { label: string; run: () => void; disabled?: boolean };
  /** Missing while there is no room for a second side. */
  onSplit?: () => void;
  /** One of two terminals: whether it has the keyboard. */
  keys?: boolean;
  onClose?: () => void;
  /** Only on a phone: the views of the agent are tabs in this bar, and one of them covers the page below it. */
  phone?: { open: PhoneView; typing: boolean; overview: boolean; review: boolean; /** What waits, or the preview. `more`: a preview the person closed is there besides. */ pane: { waits: boolean; more: boolean } | null; go: (view: PhoneView) => void };
}
const widthNow = () => window.innerWidth, onWidth = (tell: () => void) => { window.addEventListener("resize", tell); return () => window.removeEventListener("resize", tell); };
const PANEL: Record<PhoneView, string> = { terminal: "session-terminal-panel", preview: "session-preview-panel", overview: "session-overview-panel", review: "session-review-panel" };

type PhoneProps = Pick<StageBarProps, "phone" | "tile" | "previewNew" | "relaunch" | "own" | "actions">;
/** The views of the agent in the bar of a phone, and what found no room there: for the menu, with its mark on "…". */
function usePhoneViews({ phone, tile: { session }, previewNew, relaunch, own, actions }: PhoneProps) {
  const width = useSyncExternalStore(onWidth, widthNow, () => 390), room = phoneRoom(width), kept = useRef<PhoneRow | null>(null);
  if (!phone) return null;
  const { open, pane, go } = phone, waits = !!pane?.waits, fresh = !waits && !!previewNew;
  const offered = new Set<PhonePlace>(["terminal"]);
  if (pane || session.preview) offered.add("preview");
  if (phone.overview) offered.add("overview");
  if (phone.review || session.pullRequestUrl) offered.add("review");
  if (relaunch) offered.add("relaunch");
  const row = kept.current = phoneRow(kept.current, `${session.bridgeId}:${session.id}:${room}`, offered, open, room, phone.typing), slots = row.slots, inBar = (place: PhonePlace) => slots.includes(place);
  const showPreview = () => actions.openPreview(session.id);
  const choose = (view: PhoneView) => { if (view === open) return; if (view === "preview" && !pane) showPreview(); else if (view === "review" && !phone.review) actions.openReview(session.id); else go(view); };
  const mark = open === "preview" ? null : waits ? "waits" as const : fresh ? "new" as const : null;
  const views: Record<PhoneView, { icon: IconName; name: string }> = { terminal: { icon: "terminal", name: "Terminal" }, overview: { icon: "team", name: "Overview" }, review: { icon: "pr", name: "PR review" }, preview: { icon: "preview", name: waits ? "Waiting" : "Preview" } };
  const spoken = (view: PhoneView) => `${views[view].name}${view !== "preview" || !mark ? "" : mark === "waits" ? ", 1" : ", new"}`;
  const ownInBar = !!own && slots.length < room;
  // The review stands in the menu of every agent.
  const first = [
    ...(own && !ownInBar ? [{ icon: <LineIcon name="inbox" />, label: `Waiting, ${own.count}`, run: own.onOpen }] : []),
    ...(["preview", "overview"] as const).filter(view => offered.has(view) && !inBar(view)).map(view => ({ icon: <LineIcon name={view === "preview" && waits ? "inbox" : views[view].icon} />, label: spoken(view), run: () => choose(view) })),
    ...(pane?.more && session.preview ? [{ icon: <LineIcon name="preview" />, label: "Preview", run: showPreview }] : []),
    ...(relaunch && !inBar("relaunch") ? [{ icon: <LineIcon name="revive" />, label: relaunch.label, run: relaunch.run, disabled: relaunch.disabled }] : []),
  ];
  const hidden = inBar("preview") ? null : mark, badge = own && !ownInBar ? { waits: true, words: `${own.count} waiting` } : hidden === "waits" ? { waits: true, words: "1 waiting" } : hidden === "new" ? { waits: false, words: "New preview" } : null;
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')), at = Math.max(0, tabs.indexOf(document.activeElement as HTMLButtonElement));
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (at + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
    event.preventDefault(); tabs[next]?.focus(); tabs[next]?.click();
  };
  const column = (place: PhonePlace) => ({ gridColumn: slots.length - slots.indexOf(place), gridRow: 1 });
  const tabs = [...slots].reverse().filter((place): place is PhoneView => place !== "relaunch" && offered.has(place));
  // An agent that never had more than its terminal has no buttons at all.
  const places = slots.length > 1 && <div className="m2-stage-places" style={{ gridTemplateColumns: `repeat(${slots.length}, 44px)` }}>
    <div role="tablist" aria-label="Workspace navigation" onKeyDown={keys}>{tabs.map(view => <button key={view} type="button" role="tab" className={`m2-button m2-stage-place${view === "preview" && mark === "new" ? " m2-stage-new" : ""}`} style={column(view)} data-waits={(view === "preview" && waits) || undefined}
      aria-label={spoken(view)} title={spoken(view)} aria-selected={view === open} aria-controls={PANEL[view]} tabIndex={view === open ? 0 : -1} onClick={() => choose(view)}>
      {view === "preview" && waits ? <><Mark state="asks" />{mark && <b aria-hidden="true">1</b>}</> : <Icon name={views[view].icon} />}</button>)}</div>
    {relaunch && inBar("relaunch") && <button type="button" className="m2-button m2-stage-place" style={column("relaunch")} aria-label={relaunch.label} title={relaunch.label} disabled={relaunch.disabled} onClick={relaunch.run}><Icon name="revive" /></button>}
  </div>;
  return { places, first, badge, ownInBar };
}
/** `data-page`: a button for the whole page. It stands in the left bar, but pressing it does not make the left side the active one. */

/** The thin bar over an open terminal. */
export function StageBar({ tile, color, now, actions, onBack, others, own, overview, previewNew, elsewhere, relaunch, onSplit, keys, onClose, phone }: StageBarProps) {
  const views = usePhoneViews({ phone, tile, previewNew, relaunch, own, actions });
  const { session, computer } = tile, path = PATH[computer.path], unsure = computer.path !== "offline" && computer.line ? LINE[computer.line] : null;
  // What the terminal knows of its own line comes first.
  const connection = now.connection ?? unsure ?? path.words, problem = now.problem ?? unsure;
  // Safari gives a clicked button no focus, but the frame around it: the left side would become the active one. So the focus stays where it is.
  const forPage = { "data-page": "", ...(keys !== undefined && { onMouseDown: (event: React.MouseEvent) => event.preventDefault() }) };
  const button = (icon: IconName, label: string, onClick: (event: React.MouseEvent<HTMLButtonElement>) => void, className = "", disabled = false) =>
    <button type="button" className={`m2-button ${className}`} aria-label={label} title={label} disabled={disabled} onClick={onClick}><Icon name={icon} /></button>;
  const details = [`${computer.name} · ${connection}`, now.tokens, session.account && session.account !== "default" && `Account: ${session.account}`].filter(line => !!line) as string[];
  const away = computer.path === "offline", waiting = others && others.count > 0 && `${others.count} other ${others.count === 1 ? "agent waits" : "agents wait"} for you`;
  const count = others && (others.count > 99 ? "99+" : others.count);
  const steps = tile.progress && tile.progress.total > 1 ? tile.progress : undefined;
  return (
    <header className="m2 m2-stage-host" data-testid="terminal-header">
      <div className="m2-stage-bar" data-color={color} data-other={keys === false || undefined}>
        {onBack && <button type="button" {...forPage} className="m2-button m2-stage-back" aria-label={waiting ? `Back to the map. ${waiting}` : "Back to the map"} title="Back to the map" onClick={onBack}>
          <Icon name="map" />{waiting && <b aria-hidden="true">{count}</b>}
        </button>}
        <div className="m2-stage-title">
          <Mark state={away ? "offline" : tile.state} still={!!problem} />
          <h2 title={tile.name}>{tile.name}</h2>
          {keys && <span className="m2-stage-keys" role="img" aria-label="Has the keyboard" title="Has the keyboard. Ctrl ; goes to the other terminal"><Icon name="keyboard" small /></span>}
          {/* A line that does not carry typed text comes before what the agent does. */}
          {away ? <span className="m2-stage-problem" title={`${computer.name} is offline`}><span className="m2-stage-who">{computer.name} is </span>offline</span>
            : problem ? <span className="m2-stage-problem" role="status">{problem}</span> : <span className="m2-stage-state" title={tile.sentence || undefined}>{tile.stateText}</span>}
          {steps && !away && <span className="m2-stage-steps" role="img" aria-label={`${steps.done} of ${steps.total} steps`} title={`${steps.done} of ${steps.total} steps`}><i style={{ width: `${Math.min(100, Math.max(0, steps.done / steps.total * 100))}%` }} /></span>}
          {elsewhere && onBack && <button type="button" {...forPage} className="m2-stage-elsewhere" aria-label={`${elsewhere.detail} Back to the map`} title={`${elsewhere.detail} Back to the map`} onClick={onBack}><Icon name="off" small /><span>{elsewhere.text}</span></button>}
        </div>
        {/* It comes and goes: left of the other buttons, with a place kept for it, so that none moves under the finger. */}
        {waiting && <button type="button" {...forPage} className="m2-button m2-stage-others" aria-label={waiting} title={`${waiting}. Open the inbox`} onClick={others.onOpen}><Icon name="inbox" /><b>{count}</b></button>}
        {overview && <><span role="status" className="m2-stage-said" data-warn={overview.said?.warn || undefined} title={overview.said?.message}>{overview.said?.message}</span>
          <button type="button" className="m2-button m2-stage-overview" aria-label={overviewWords(overview)} title="Open Overview" onClick={overview.onOpen}>Overview{overview.count > 0 && <b aria-hidden="true">{overview.count > 99 ? "99+" : overview.count}</b>}{overview.blocked && <Mark state="stuck" />}</button></>}
        {own && (!views || views.ownInBar) && <button type="button" className="m2-button m2-stage-own" aria-label={`${own.count} open ${own.count === 1 ? "question or message" : "questions or messages"} of ${tile.name}`} title="Waiting for you. Show it" onClick={own.onOpen}><Mark state="asks" /><b>{own.count}</b></button>}
        <button type="button" className="m2-button m2-stage-computer" data-off={away || undefined} aria-label={`${computer.name}, ${connection}`}
          title={[`${computer.name}, ${connection}`, now.tokens].filter(Boolean).join("\n")} onClick={actions.openComputers}>
          <Icon name={unsure ? "test" : path.icon} small /><span>{computer.name}</span>
        </button>
        {views?.places}
        {!views && relaunch && button("revive", relaunch.label, relaunch.run, "", relaunch.disabled)}
        {!views && session.preview && button("preview", previewNew ? "Preview, new" : "Preview", () => actions.openPreview(session.id), previewNew ? "m2-stage-new" : "")}
        {!views && session.pullRequestUrl && button("pr", "Pull request", () => actions.openReview(session.id))}
        {onSplit && button("split", "Put something beside it", onSplit, "m2-stage-split")}
        {button("more", `More about ${tile.name}${views?.badge ? `. ${views.badge.words}` : ""}`, event => { const box = event.currentTarget.getBoundingClientRect(); actions.openAgentMenu(session, box.right, box.bottom, details, ...(views ? [views.first] : [])); }, `m2-stage-more${views?.badge ? views.badge.waits ? " m2-stage-waits" : " m2-stage-new" : ""}`)}
        {onClose && button("close", `Close the terminal of ${tile.name}`, onClose)}
      </div>
    </header>
  );
}
