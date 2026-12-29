import { memo } from "react";
import { Icon, Mark } from "./icons";
import { NOTE } from "./layout";
import { same, workersOf } from "./pieces";
import type { MapActions, MapNote, MapTile, NoteKind, NoteProps, TileState } from "./types";
import "./tiles.css";

/** Mark, the words for the agent's own tile, and for another agent: after its name, or before it. */
export const NOTE_WORDS: Record<NoteKind, [mark: TileState, own: string, after: string, before?: string]> = {
  question: ["asks", "Asks you", "asks you"], stuck: ["stuck", "Stuck", "is stuck"], review: ["review", "For your review", "for review"],
  parent: ["handed", "Manager first", "", "Manager first:"], finished: ["done", "Finished", "finished"],
};

/** "Receipt printer asks you", "Manager first: Offline maps". */
export function noteTitle({ kind, name }: MapNote): string {
  const [, , after, before] = NOTE_WORDS[kind];
  return before ? `${before} ${name}` : `${name} ${after}`;
}

/** The agents among these whose review can be put away. */
export const reviewsOf = (notes: readonly MapNote[]): string[] => notes.filter(note => note.kind === "review").map(note => note.sessionId);

export const Note = memo(function Note({ note, foreign, onOpen, onDismiss }: NoteProps) {
  const [mark, own, after, before] = NOTE_WORDS[note.kind], who = foreign ? noteTitle(note) : own;
  const paper = <button type="button" data-of={note.sessionId} className={`m2-note m2-note-${note.kind}`} aria-label={`${who}: ${note.text}`} title={note.text} onClick={event => onOpen(note, event.currentTarget)}>
    <Mark state={mark} />
    <small>{foreign ? <>{before && <i>{before}</i>}<span>{note.name}</span>{after && <i>{after}</i>}</> : <span>{own}</span>}</small>
    <b>{note.text}</b>
  </button>;
  return note.kind !== "review" || !onDismiss ? paper : <div className="m2-note-line">{paper}
    <button type="button" className="m2-button m2-note-away" aria-label={`Dismiss the review of ${note.name}`} title="Dismiss" onClick={() => onDismiss([note.sessionId])}><Icon name="close" /></button>
  </div>;
}, same);

/** The first notes of a tile. "2 more" unfolds the manager; where there is nobody to unfold it opens the first one that is hidden. */
export function Notes({ tile, notes = tile.notes, actions, onOpenNote }: { tile: MapTile; notes?: MapNote[]; actions: MapActions; onOpenNote: NoteProps["onOpen"] }) {
  if (!notes.length) return null;
  const more = notes.length - NOTE.shown, unfolds = tile.children.length > 0 && !tile.unfolded;
  return <div className="m2-notes">
    {notes.slice(0, NOTE.shown).map(note => <Note key={note.key} note={note} foreign={note.sessionId !== tile.session.id} onOpen={onOpenNote} onDismiss={actions.dismissReviews} />)}
    {more > 0 && <button type="button" className="m2-more-notes" aria-label={`${more} more ${more === 1 ? "note" : "notes"}. ${unfolds ? `Show the ${workersOf(tile.children.length)}` : "Open the next one"}`}
      onClick={event => unfolds ? actions.toggleWorkers(tile.session.id) : onOpenNote(notes[NOTE.shown], event.currentTarget)}>{more} more</button>}
  </div>;
}
