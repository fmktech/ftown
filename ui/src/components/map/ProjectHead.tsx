import { memo } from "react";
import { Icon, Mark } from "./icons";
import { NewAgent } from "./NewAgent";
import { ProjectPicture, isBad, same, stateWord } from "./pieces";
import type { ProjectHeadProps } from "./types";
import "./tiles.css";

/** The name over the agents of a project, what they do, and the ways to its board and its menu. */
export const ProjectHead = memo(function ProjectHead({ project, actions }: ProjectHeadProps) {
  const { name, counts, roots, boards, board, talk } = project, shown = name || "No project";
  return <>
    <header className="m2-project">
      <ProjectPicture name={name} />
      <h2 title={shown}>{shown}</h2>
      <ul className="m2-counts" aria-label="Its agents">{counts.filter(({ state }) => state !== "done").map(({ state, count, still }) => {
        const text = `${count} ${stateWord(state, count)}`;
        return <li key={state} className={isBad(state) ? "m2-bad" : undefined} title={text}><Mark state={state} still={still} /><span aria-hidden="true">{count}</span><span className="m2-unseen">{text}</span></li>;
      })}</ul>
      <div className="m2-project-tools">
        {boards > 0 && !board && <button type="button" className="m2-button" aria-label={`Board of ${name}`} title="Board" onClick={() => actions.openBoard(name)}><Icon name="board" /></button>}
        {boards > 0 && !talk && <button type="button" className="m2-button" aria-label={`Discussion of ${name}`} title="Discussion" onClick={() => actions.openTalk(name)}><Icon name="chat" /></button>}
        <NewAgent name={name ? `New agent in ${name}` : "New agent without a project"} title="New agent here" project={name} actions={actions}><Icon name="plus" /></NewAgent>
        <button type="button" className="m2-button m2-project-more" aria-haspopup="menu" aria-label={`More about ${shown}`} title="More" onClick={event => actions.openProjectMenu(name, event.currentTarget)}><Icon name="more" /></button>
      </div>
    </header>
    {!roots.length && <p className="m2-empty">No agents yet</p>}
  </>;
}, (before, now) => before.actions === now.actions && same(before.project, now.project));
