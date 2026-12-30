import { overviewWords, type OverviewOffer } from "@/lib/overview-away";
import type { TerminalNow } from "../Terminal";
import type { Elsewhere } from "./elsewhere";
import { Icon, Mark, type IconName } from "./icons";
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
  look: "light" | "dark";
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
}
/** `data-page`: a button for the whole page. It stands in the left bar, but pressing it does not make the left side the active one. */

/** The thin bar over an open terminal. */
export function StageBar({ tile, color, look, now, actions, onBack, others, own, overview, previewNew, elsewhere, relaunch, onSplit, keys, onClose }: StageBarProps) {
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
    <header className="m2 m2-stage-host" data-look={look} data-testid="terminal-header">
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
        {own && <button type="button" className="m2-button m2-stage-own" aria-label={`${own.count} open ${own.count === 1 ? "question or message" : "questions or messages"} of ${tile.name}`} title="Waiting for you. Show it" onClick={own.onOpen}><Mark state="asks" /><b>{own.count}</b></button>}
        <button type="button" className="m2-button m2-stage-computer" data-off={away || undefined} aria-label={`${computer.name}, ${connection}`}
          title={[`${computer.name}, ${connection}`, now.tokens].filter(Boolean).join("\n")} onClick={actions.openComputers}>
          <Icon name={unsure ? "test" : path.icon} small /><span>{computer.name}</span>
        </button>
        {relaunch && button("revive", relaunch.label, relaunch.run, "", relaunch.disabled)}
        {session.preview && button("preview", previewNew ? "Preview, new" : "Preview", () => actions.openPreview(session.id), previewNew ? "m2-stage-new" : "")}
        {session.pullRequestUrl && button("pr", "Pull request", () => actions.openReview(session.id))}
        {onSplit && button("split", "Put something beside it", onSplit, "m2-stage-split")}
        {button("more", `More about ${tile.name}`, event => { const box = event.currentTarget.getBoundingClientRect(); actions.openAgentMenu(session, box.right, box.bottom, details); }, "m2-stage-more")}
        {onClose && button("close", `Close the terminal of ${tile.name}`, onClose)}
      </div>
    </header>
  );
}
