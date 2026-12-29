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

export const reviewsOf = (notes: readonly MapNote[]): MapNote[] => notes.filter(note => note.kind === "review");
/** What the note is called when it can be put away as it is. A question that was sent, and news, are dismissed in the open note, as in the inbox. */
export const awayWord = (note: Pick<MapNote, "kind" | "entry">): string | undefined => note.entry ? undefined : ({ review: "review", question: "question", stuck: "warning" } as Partial<Record<NoteKind, string>>)[note.kind];

export const Note = memo(function Note({ note, foreign, onOpen, onDismiss }: NoteProps) {
  const [mark, own, after, before] = NOTE_WORDS[note.kind], who = foreign ? noteTitle(note) : own, away = onDismiss && awayWord(note);
  const paper = <button type="button" data-of={note.sessionId} className={`m2-note m2-note-${note.kind}`} aria-label={`${who}: ${note.text}`} title={note.text} onClick={event => onOpen(note, event.currentTarget)}>
    <Mark state={mark} />
    <small>{foreign ? <>{before && <i>{before}</i>}<span>{note.name}</span>{after && <i>{after}</i>}</> : <span>{own}</span>}</small>
    <b>{note.text}</b>
  </button>;
  return !away ? paper : <div className="m2-note-line">{paper}
    <button type="button" className={`m2-button m2-note-away m2-away-${note.kind}`} aria-label={`Dismiss the ${away} of ${note.name}`} title="Dismiss" onClick={() => onDismiss([note])}><Icon name="close" /></button>
  </div>;
}, same);

/** The first notes of a tile. "2 more" unfolds the manager; where there is nobody to unfold it opens the first one that is hidden. */
export function Notes({ tile, notes = tile.notes, actions, onOpenNote }: { tile: MapTile; notes?: MapNote[]; actions: MapActions; onOpenNote: NoteProps["onOpen"] }) {
  if (!notes.length) return null;
  const more = notes.length - NOTE.shown, unfolds = tile.children.length > 0 && !tile.unfolded;
  return <div className="m2-notes">
    {notes.slice(0, NOTE.shown).map(note => <Note key={note.key} note={note} foreign={note.sessionId !== tile.session.id} onOpen={onOpenNote} onDismiss={actions.dismissNotes} />)}
    {more > 0 && <button type="button" className="m2-more-notes" aria-label={`${more} more ${more === 1 ? "note" : "notes"}. ${unfolds ? `Show the ${workersOf(tile.children.length)}` : "Open the next one"}`}
      onClick={event => unfolds ? actions.toggleWorkers(tile.session.id) : onOpenNote(notes[NOTE.shown], event.currentTarget)}>{more} more</button>}
  </div>;
}
