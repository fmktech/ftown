import { memo, useState } from "react";
import { GlanceRows } from "./Glance";
import { HiddenWaits } from "./HiddenLines";
import { hiddenWaiting } from "./hidden";
import { Icon, Mark } from "./icons";
import { NewAgent } from "./NewAgent";
import { Note, Notes, reviewsOf } from "./Note";
import { accountOf, AgentSign, ComputerName, computerText, FoldButton, programOf, ProjectPicture, PullRequestSign, same, StateLine, Summary, workersOf } from "./pieces";
import type { MapActions, MapModel, MapNote, MapProject, MapTile, NoteKind, NoteProps, PhoneListProps } from "./types";
import "./tiles.css";

/** What waits for the person. It stands at the top of the list and is not told a second time below. */
const WAITS: readonly NoteKind[] = ["question", "stuck", "review"];
const waits = (note: MapNote) => WAITS.includes(note.kind);

interface RowProps { tile: MapTile; actions: MapActions; onOpenNote: NoteProps["onOpen"] }
const Row = memo(function Row({ tile, actions, onOpenNote }: RowProps) {
  const { session, name, children, below, unfolded, sentence } = tile, folded = below.length > 0 && !unfolded;
  // The computer of a manager says little, unless it is away or its line is not sure.
  const computer = !children.length || tile.computer.path === "offline" || tile.computer.line ? tile.computer : undefined, account = accountOf(session);
  return <>
    <div className={`m2-row m2-is-${tile.state}`}>
      <button type="button" className="m2-row-open" data-open="" aria-label={`${name}, ${tile.stateText}, ${programOf(session)}${children.length ? `, ${workersOf(children.length)}` : ""}${computer ? `, ${computerText(computer)}` : ""}${account ? `, account ${account}` : ""}. Open`} onClick={() => actions.openAgent(session.id)}>
        <b>{name}</b><span className="m2-row-state"><StateLine tile={tile} /><AgentSign session={session} /></span>{computer && <ComputerName computer={computer} />}{account && <span className="m2-row-computer"><Icon name="key" small /><span>{account}</span></span>}{folded ? <Summary below={below} /> : sentence && <span className="m2-row-sentence">{sentence}</span>}
      </button>
      <PullRequestSign session={session} actions={actions} />
      <FoldButton tile={tile} actions={actions} />
      <button type="button" className="m2-button m2-dots" aria-haspopup="menu" aria-label={`More about ${name}`} title="More" onClick={event => { const { right, bottom } = event.currentTarget.getBoundingClientRect(); actions.openAgentMenu(session, right, bottom); }}><Icon name="more" /></button>
    </div>
    <Notes tile={tile} notes={tile.notes.filter(note => !waits(note))} actions={actions} onOpenNote={onOpenNote} />
  </>;
}, (before, now) => before.actions === now.actions && before.onOpenNote === now.onOpenNote && same(before.tile, now.tile));

function Branch({ id, model, ...rest }: { id: string; model: MapModel; actions: MapActions; onOpenNote: NoteProps["onOpen"] }) {
  const tile = model.tiles.get(id);
  if (!tile) return null;
  return <li><Row tile={tile} {...rest} />{tile.unfolded && <ul className="m2-workers">{tile.children.map(child => <Branch key={child} id={child} model={model} {...rest} />)}</ul>}</li>;
}

function Project({ project, model, actions, onOpenNote }: { project: MapProject; model: MapModel; actions: MapActions; onOpenNote: NoteProps["onOpen"] }) {
  const { name, roots } = project, shown = name || "No project", [open, setOpen] = useState(false);
  // One that is done but whose workers are not stays where it is.
  const done = roots.filter(id => { const tile = model.tiles.get(id); return tile?.state === "done" && tile.below.every(({ state }) => state === "done"); });
  const together = done.length > 1, rest = together ? roots.filter(id => !done.includes(id)) : roots, parts = { model, actions, onOpenNote };
  return <section className="m2-phone-project" data-area={name} data-color={project.color} aria-label={shown}>
    <header>
      <ProjectPicture name={name} /><h2>{shown}</h2>
      {project.boards > 0 && !project.board && <button type="button" className="m2-button" aria-label={`Board of ${name}`} onClick={() => actions.openBoard(name)}><Icon name="board" /></button>}
      {project.boards > 0 && !project.talk && <button type="button" className="m2-button" aria-label={`Discussion of ${name}`} onClick={() => actions.openTalk(name)}><Icon name="chat" /></button>}
      <NewAgent name={name ? `New agent in ${name}` : "New agent without a project"} project={name} actions={actions}><Icon name="plus" /></NewAgent>
      <button type="button" className="m2-button m2-project-more" aria-haspopup="menu" aria-label={`More about ${shown}`} title="More" onClick={event => actions.openProjectMenu(name, event.currentTarget)}><Icon name="more" /></button>
    </header>
    {!roots.length && <p className="m2-empty">No agents yet</p>}
    <ul>{rest.map(id => <Branch key={id} id={id} {...parts} />)}</ul>
    {together && <>
      <button type="button" className="m2-done" aria-expanded={open} onClick={() => setOpen(now => !now)}><Mark state="done" />{done.length} done<Icon name={open ? "up" : "down"} small /></button>
      {open && <ul>{done.map(id => <Branch key={id} id={id} {...parts} />)}</ul>}
    </>}
    <GlanceRows project={project} actions={actions} />
  </section>;
}

/** The map on a phone: first what waits, then the projects below each other. */
export function PhoneList({ model, actions, onOpenNote, about, empty, onShowHidden }: PhoneListProps) {
  const notes = [...model.tiles.values()].flatMap(tile => tile.notes.filter(waits)), waiting = WAITS.flatMap(kind => notes.filter(note => note.kind === kind)), hidden = hiddenWaiting(model.waiting, model.hidden), reviews = reviewsOf(waiting);
  return <div className="m2-phone" role="region" aria-label="List of your agents">
    {about}
    {waiting.length + hidden.sessions.length > 0 && <section aria-label="Waits for you" className="m2-waiting"><h2>Waits for you</h2>{reviews.length > 1 && <button type="button" className="m2-way m2-all-away" onClick={() => actions.dismissReviews(reviews)}>Dismiss all {reviews.length} reviews</button>}{waiting.map(note => <Note key={note.key} note={note} foreign onOpen={onOpenNote} onDismiss={actions.dismissReviews} />)}<HiddenWaits found={hidden} onShow={onShowHidden} /></section>}
    {model.projects.map(project => <Project key={project.name} project={project} model={model} actions={actions} onOpenNote={onOpenNote} />)}
    {!model.projects.length && <div className="m2-empty">{empty ?? "No agents yet"}</div>}
  </div>;
}
