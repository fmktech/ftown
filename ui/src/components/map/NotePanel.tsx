import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { parsePullRequestUrl } from "@/lib/pull-request-url";
import { InboxItemBody, inboxItemKey, useKeptDrafts, type SessionInboxPage } from "../SessionInbox";
import { Icon, Mark } from "./icons";
import { awayWord, NOTE_WORDS, noteTitle, reviewsOf } from "./Note";
import type { MapActions, MapModel, MapNote } from "./types";
import "./bars.css";
import "./note.css";
import "./answers.css";

export interface NotePanelProps {
  /** As it was when it was opened. What is known of it now is looked up in the model and the inbox. */
  note: MapNote;
  opener: HTMLElement;
  model: MapModel;
  actions: MapActions;
  inbox: Pick<ComponentProps<typeof SessionInboxPage>, "entries" | "describeClosed" | "onDismiss" | "onReply" | "onAnswer">;
  phone: boolean;
  onClose: () => void;
}

interface Size { w: number; h: number }
const EDGE = 14, GAP = 12;
/** Beside what was pressed, right if there is room, otherwise left, otherwise over it; always inside the window. */
export function placeBeside(from: { left: number; right: number; top: number }, panel: Size, page: Size): { left: number; top: number } {
  const right = from.right + GAP, left = from.left - GAP - panel.w, last = Math.max(EDGE, page.w - panel.w - EDGE);
  return { left: right <= last ? right : left >= EDGE ? left : Math.min(Math.max(EDGE, from.left), last), top: Math.max(EDGE, Math.min(from.top, page.h - panel.h - EDGE)) };
}

/** An opened note: all of its text, the answer form of today where there is something to answer, and the ways on. */
export function NotePanel({ note: opened, opener, model, actions, inbox, phone, onClose }: NotePanelProps) {
  const [last, setLast] = useState(opened), [done, setDone] = useState("");
  const { entries, describeClosed, onDismiss, onReply, onAnswer } = inbox;
  // A card writes a new time with every change, so a note without an entry is known by its agent and its kind.
  const live = opened.entry ? undefined : [...model.tiles.values()].flatMap(tile => tile.notes).find(note => !note.entry && note.kind === opened.kind && note.sessionId === opened.sessionId);
  if (live && live !== last) setLast(live);
  const note = live ?? last, { kind, name, session, computer } = note;
  // An item that closes while text is typed for it stays, with that text.
  const { kept, onDraft } = useKeptDrafts(entries, describeClosed);
  const isThis = (entry: (typeof entries)[number]) => inboxItemKey(entry) === opened.key, entry = done ? undefined : entries.find(isThis) ?? kept.find(isThis);
  const over = !entry && !live && !done, [mark, words] = done ? ["done" as const, "Answered"] : over ? ["done" as const, opened.entry ? "Closed" : "Over"] : NOTE_WORDS[kind];

  const panel = useRef<HTMLElement>(null), now = useRef({ onClose, model });
  now.current = { onClose, model };
  useEffect(() => {
    const element = panel.current, page = element?.closest(".m2");
    element?.focus({ preventScroll: true });
    return () => {
      // Only if the focus is not somewhere else by now. An answered note is gone: then to its agent.
      if (document.activeElement !== document.body && !element?.contains(document.activeElement)) return;
      const at = now.current.model.seenAt(opened.sessionId);
      const next = opener.isConnected ? opener : [...page?.querySelectorAll<HTMLElement>("[data-tile]") ?? []].find(tile => tile.dataset.tile === at)?.querySelector<HTMLElement>("[data-open]");
      next?.focus({ preventScroll: true });
    };
  }, [opener, opened.sessionId]);

  // Once it is sent or over, what had the focus is gone.
  useEffect(() => { if (!entry && document.activeElement === document.body) panel.current?.focus({ preventScroll: true }); }, [!entry]);

  // The place is chosen once from what was pressed; the panel moves up when it grows, so that its end stays in the window.
  const [from] = useState(() => opener.getBoundingClientRect()), [place, setPlace] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    const element = panel.current, page = element?.offsetParent;
    if (phone || !element || !page) { setPlace(undefined); return; }
    const measure = () => {
      const { left, top, width, height } = page.getBoundingClientRect();
      const next = placeBeside({ left: from.left - left, right: from.right - left, top: from.top - top }, { w: element.offsetWidth, h: element.offsetHeight }, { w: width, h: height });
      setPlace(before => before?.left === next.left && before.top === next.top ? before : next);
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(element); watch.observe(page);
    return () => watch.disconnect();
  }, [phone, from]);

  const go = (way: (id: string) => void) => () => { onClose(); way(note.sessionId); };
  const pr = parsePullRequestUrl(session.pullRequestUrl);
  const reviews = live?.kind === "review" ? reviewsOf([...model.tiles.values()].flatMap(tile => tile.notes)) : [], putAway = (notes: readonly MapNote[]) => () => { onClose(); actions.dismissNotes(notes); };
  return <>
    {phone && <div className="m2-behind-note" onClick={onClose} />}
    <section ref={panel} tabIndex={-1} role="dialog" aria-label={noteTitle(note)} className={`m2-panel attention-pane m2-open-note m2-open-${done || over ? "finished" : kind}`} style={place}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        event.preventDefault(); event.stopPropagation(); onClose();
      }}>
      <header><Mark state={mark} /><h2>{words}</h2><button type="button" className="m2-button" aria-label="Close the note" title="Close (Esc)" onClick={onClose}><Icon name="close" /></button></header>
      <div className="m2-body m2-today">
        {entry ? <InboxItemBody key={opened.key} entry={entry} layout="note" initiallyExpanded onDraft={onDraft} onReply={onReply} onOpenSession={id => { onClose(); actions.openAgent(id); }}
          onDismiss={async item => { await onDismiss(item); onClose(); }}
          onAnswer={async (item, answers) => { const result = await onAnswer(item, answers); if (result.ok) setDone(result.message); return result; }} />
          : <>
            <h3>{name}</h3>
            <p className="m2-note-computer">{computer.name}{computer.path === "offline" && ", offline"}</p>
            {(done || over) && <p role="status" className="m2-note-over">{done || (opened.entry ? "This is closed now: it was answered or dismissed." : `This is over: ${name} no longer waits for it.`)}</p>}
            {!done && <p className="m2-note-text">{note.text}</p>}
          </>}
        {(pr || session.preview || !entry) && <div className="m2-ways">
          {pr && <button type="button" className="m2-way" title={`Pull request ${pr.number}`} onClick={go(actions.openReview)}><Icon name="pr" />Look at the changes</button>}
          {session.preview && <button type="button" className="m2-way" onClick={go(actions.openPreview)}><Icon name="preview" />Open the page</button>}
          {!entry && <button type="button" className="m2-way" onClick={go(actions.openAgent)}><Icon name="terminal" />Open the terminal</button>}
          {live && awayWord(live) && <button type="button" className="m2-way" onClick={putAway([live])}>Dismiss</button>}
          {reviews.length > 1 && <button type="button" className="m2-way" onClick={putAway(reviews)}>Dismiss all {reviews.length} reviews</button>}
        </div>}
      </div>
    </section>
  </>;
}
