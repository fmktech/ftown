import { memo } from "react";
import { clock, columnsOf } from "./digest-lines";
import { Icon } from "./icons";
import { BOARD } from "./layout";
import { same } from "./pieces";
import type { MapActions, MapBoard, MapProject, MapTalk } from "./types";
import "./glance.css";

/* The board and the discussion of a project, beside its agents or as rows of the phone. */
interface Of<T> { project: MapProject; now: T; actions: MapActions }
const kept = <T,>(before: Of<T>, after: Of<T>) => before.actions === after.actions && before.project.name === after.project.name && same(before.now, after.now);
const tickets = (count: number) => `${count} ${count === 1 ? "ticket" : "tickets"}`;
const thread = ({ channelId, threadId }: MapTalk) => ({ channelId, threadId });

export const BoardCard = memo(function BoardCard({ project: { name }, now: board, actions }: Of<MapBoard>) {
  const places = columnsOf(board, BOARD.width - 8);
  return <section className="m2-glance m2-board" aria-label={`Board of ${name}`}>
    <h3><Icon name="board" /><button type="button" className="m2-whole" onClick={() => actions.openBoard(name, board.projectId)}>Board</button><small>{tickets(board.count)}{board.more ? `, ${board.more} more ${board.more === 1 ? "column" : "columns"}` : ""}</small></h3>
    <ul>{board.columns.map((column, index) => <li key={column.id} style={{ width: places[index].w }}>
      <span title={column.label}>{column.label}</span><b>{column.count}</b>
      {column.tickets.map(ticket => <button key={ticket.id} type="button" className="m2-ticket" title={ticket.title} aria-label={`Ticket ${ticket.title}, ${column.label}, changed ${clock(ticket.at)}`} onClick={() => actions.openTicket(name, ticket.id, board.projectId)}><span>{ticket.title}</span></button>)}
    </li>)}</ul>
  </section>;
}, kept);

export const TalkCard = memo(function TalkCard({ project: { name }, now: talk, actions }: Of<MapTalk>) {
  const { answered } = talk, here = answered?.threadId === talk.threadId;
  return <section className={`m2-glance m2-talk${answered ? " m2-answered" : ""}`} aria-label={`Discussion of ${name}`}>
    <h3><Icon name="chat" /><button type="button" className="m2-whole" title={talk.title} aria-label={`${talk.title}${here ? ", answered you" : ""}. Open the thread`} onClick={() => actions.openTalk(name, thread(talk), talk.projectId)}>{talk.title}</button></h3>
    {talk.posts.map(post => <p key={post.id} title={post.text}><small><b>{post.name}</b> <span>{clock(post.at)}</span></small><span>{post.text}</span></p>)}
    {here && <span className="m2-elsewhere" aria-hidden="true">Answered you</span>}
    {answered && !here && <button type="button" className="m2-elsewhere" onClick={() => actions.openTalk(name, answered, talk.projectId)}>Answered you in another thread</button>}
  </section>;
}, kept);

/** The phone: one row for each, below the agents. */
export function GlanceRows({ project, actions }: { project: MapProject; actions: MapActions }) {
  const { name, board, talk } = project;
  const newest = board?.columns.flatMap(column => column.tickets.map(ticket => ({ ...ticket, column: column.label }))).sort((a, b) => b.at.localeCompare(a.at))[0], post = talk?.posts.at(-1);
  const { answered } = talk ?? {}, elsewhere = answered && answered.threadId !== talk!.threadId;
  return <>
    {board && <button type="button" className="m2-glance-row" onClick={() => newest ? actions.openTicket(name, newest.id, board.projectId) : actions.openBoard(name, board.projectId)}><Icon name="ticket" />
      <span><b>{newest?.title ?? "Board"}</b><small>{newest ? `${clock(newest.at)}, ${newest.column}` : tickets(board.count)}</small></span></button>}
    {talk && <button type="button" className={`m2-glance-row${answered ? " m2-answered" : ""}`} onClick={() => actions.openTalk(name, elsewhere ? answered : thread(talk), talk.projectId)}><Icon name="chat" />
      <span>{answered && <em>answered you{elsewhere ? " in another thread" : ""}</em>}<b>{post ? `${post.name}: ${post.text}` : talk.title}</b><small>{post && `${clock(post.at)}, `}{talk.title}</small></span></button>}
  </>;
}
