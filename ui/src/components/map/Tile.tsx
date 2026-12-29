import { memo } from "react";
import { Icon } from "./icons";
import { Notes } from "./Note";
import { AccountSign, AgentSign, ComputerSign, FoldButton, PullRequestSign, StateLine, Summary, same, workersOf } from "./pieces";
import type { TileProps } from "./types";
import "./tiles.css";

/**
 * One agent on the map: 340 by 248, its notes hang below. How much of it is seen from which distance is only a matter of
 * `tiles.css`, by data-detail on the surface, so that zooming draws no tile again.
 */
export const Tile = memo(function Tile({ tile, marked, actions, onOpenNote }: TileProps) {
  const { session, name, state, children, below, unfolded } = tile, id = session.id;
  return <article className={`m2-tile m2-is-${state}${children.length ? " m2-manager" : ""}${marked ? " m2-marked" : ""}`}>
    <div className="m2-card">
      <div className="m2-head">
        <h3><button type="button" className="m2-name" data-open="" title={`${name}: ${tile.stateText}`} aria-label={`${name}, ${tile.stateText}${children.length ? `, ${workersOf(children.length)}` : ""}. Open`} onClick={() => actions.openAgent(id)}>{name}</button></h3>
        <AgentSign session={session} />
        <button type="button" className="m2-button m2-dots" aria-haspopup="menu" aria-label={`More about ${name}`} title="More" onClick={event => { const { left, bottom } = event.currentTarget.getBoundingClientRect(); actions.openAgentMenu(session, left, bottom); }}><Icon name="more" /></button>
      </div>
      <StateLine tile={tile} />
      {below.length > 0 && !unfolded ? <Summary below={below} /> : <p className="m2-sentence" title={tile.sentence || undefined}>{tile.sentence}</p>}
      <div className="m2-foot">
        <ComputerSign computer={tile.computer} actions={actions} />
        <AccountSign session={session} />
        <PullRequestSign session={session} actions={actions} />
        {session.preview && <button type="button" className="m2-button m2-pages" aria-label={`Look at the pages of ${name}`} title="Look at its pages" onClick={() => actions.openPreview(id)}><Icon name="preview" /></button>}
        <FoldButton tile={tile} actions={actions} />
      </div>
    </div>
    <Notes tile={tile} actions={actions} onOpenNote={onOpenNote} />
  </article>;
}, (before, now) => before.marked === now.marked && before.actions === now.actions && before.onOpenNote === now.onOpenNote && same(before.tile, now.tile));
