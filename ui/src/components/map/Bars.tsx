import "./bars.css";
import { hiddenWords } from "./hidden";
import { Icon, Mark, type IconName } from "./icons";
import { NewAgent } from "./NewAgent";
import type { BarsProps, MapModel, TileState } from "./types";

type Kind = keyof MapModel["waiting"];
const COUNTS: ReadonlyArray<{ kind: Kind; mark: TileState; one: string; many: string }> = [
  { kind: "question", mark: "asks", one: "agent asks you", many: "agents ask you" },
  { kind: "review", mark: "review", one: "agent is ready for your review", many: "agents are ready for your review" },
  { kind: "stuck", mark: "stuck", one: "agent cannot go on", many: "agents cannot go on" },
];

function Tool({ icon, name, keys, className, onClick, children }: { icon: IconName; name: string; /** Shown and announced. */ keys?: string; className?: string; onClick: () => void; children?: React.ReactNode }) {
  return <button type="button" className={`m2-button${className ? ` ${className}` : ""}`} aria-label={name} aria-keyshortcuts={keys} title={keys ? `${name} (${keys})` : name} onClick={onClick}>
    <Icon name={icon} />{children}
  </button>;
}

/** The bars over the map: the menu, what waits for the person, and the tools. */
export function Bars({ waiting, news, online, computers, actions, onNext, hidden, onShowHidden, onFit, onZoom, onSearch, onMenu, workers, onWorkers }: BarsProps) {
  const total = COUNTS.reduce((sum, { kind }) => sum + waiting[kind].length, 0), away = computers - online;
  const inbox = `Inbox, ${total || "nothing"} waiting${news ? ", finished work is new" : ""}`;
  return <>
    <div className="m2-top">
      <div className="m2-bar" role="group" aria-label="ftown">
        <Tool icon="menu" name="Menu" keys="M" onClick={onMenu} />
        <span className="m2-brand" aria-hidden="true">ftown</span>
        <Tool icon="computer" className={away ? "m2-away" : "m2-wide"} name={away ? `Computers, ${away} of ${computers} offline` : `Computers, all ${computers} connected`} onClick={actions.openComputers}>
          {away > 0 && <span aria-hidden="true">{online}/{computers}</span>}
        </Tool>
      </div>
      <div className="m2-bar" role="group" aria-label="What waits for you">
        <Tool icon="inbox" name={inbox} keys="Q" className="m2-inbox" onClick={actions.openInbox}>{news && <i className="m2-news" />}</Tool>
        {COUNTS.map(({ kind, mark, one, many }) => {
          const count = waiting[kind].length;
          if (!count) return null;
          const name = `${count} ${count === 1 ? one : many}. Go to the next one`;
          return <button key={kind} type="button" className={`m2-count m2-${kind}`} aria-label={name} title={name} onClick={() => onNext(kind)}><Mark state={mark} />{count > 99 ? "99+" : count}</button>;
        })}
        {/* On a phone it is a line of the list: there is no room here. */}
        {hidden.sessions.length > 0 && <button type="button" className="m2-count m2-wide" aria-label={`${hiddenWords(hidden)}. ${hidden.sessions.length === 1 ? "Show it" : "Show them"}`} title={hiddenWords(hidden)} onClick={onShowHidden}>{hidden.sessions.length} waiting, hidden</button>}
      </div>
    </div>
    <div className="m2-bar m2-tools" role="group" aria-label="Tools">
      <Tool icon="fit" className="m2-wide" name="See everything" keys="0" onClick={onFit} />
      <Tool icon="minus" className="m2-wide" name="Smaller" keys="-" onClick={() => onZoom(0.8)} />
      <Tool icon="plus" className="m2-wide" name="Larger" keys="+" onClick={() => onZoom(1.25)} />
      {workers && onWorkers && <Tool icon={workers === "folded" ? "team" : "fold"} className="m2-wide" name={workers === "folded" ? "Show all workers" : "Fold all workers"} keys="Shift+W" onClick={onWorkers} />}
      <Tool icon="find" name="Find an agent" onClick={onSearch} />
      <NewAgent name="New agent" title="New agent (N)" keys="N" className="m2-new" project="" actions={actions}><Icon name="plus" /><Icon name="user" small /></NewAgent>
    </div>
  </>;
}
