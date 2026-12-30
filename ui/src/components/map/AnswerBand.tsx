import { useEffect, useId, useRef, useState } from "react";
import type { AttentionAnswerEntry } from "../../../../bridge/src/attention-prompt-protocol";
import type { AttentionAnswerSubmitResult } from "../AttentionAnswerForm";
import { InboxItemBody, inboxItemKey, isWithParent, useKeptDrafts, type DescribeClosed, type InboxEntry } from "../SessionInbox";
import { Icon, Mark } from "./icons";
import "./bars.css";
import "./stage.css";

const SHOW_RESULT_MS = 6_000, OWN_MS = 3_000;

export interface AnswerBandProps {
  /** The agent in the terminal. */
  sessionId: string;
  /** What is open of this agent, most urgent first; also what is first with its manager. */
  entries: readonly InboxEntry[];
  look: "light" | "dark";
  describeClosed?: DescribeClosed;
  onDismiss: (entry: InboxEntry) => Promise<void>;
  onReply: (entry: InboxEntry, message: string) => Promise<void>;
  onAnswer: (entry: InboxEntry, answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult>;
  /** What the agent wants from the person, by its card. It stands here only while nothing is open of it. */
  waits?: { kind: "review" | "question"; text: string; onDismiss: () => void };
  /** Somebody types into this terminal on a phone, so nothing here may change its size: the line keeps its place ("line"), or does not come yet ("none"). */
  hold?: "line" | "none";
  /** Goes up when the person asks for what waits: it opens. */
  asked?: number;
  /** Puts the keyboard back into the terminal. */
  onTerminal: () => void;
}

/**
 * The open question of the agent in the terminal: one line below it. It opens only when asked, and then lies over the terminal,
 * so that neither what is typed nor the size of the terminal changes. Shown again for another agent it is one line.
 */
export function AnswerBand({ sessionId, entries, look, describeClosed, onDismiss, onReply, onAnswer, waits, hold, asked = 0, onTerminal }: AnswerBandProps) {
  const { kept, onDraft } = useKeptDrafts(entries, describeClosed);
  const all = [...entries, ...kept.filter(entry => entry.session.id === sessionId)];
  // By the item and not by the agent: when it is gone the line is folded, and the next question does not open by itself.
  const [opened, setOpened] = useState<string | null>(null), [chosen, setChosen] = useState<string | null>(null);
  const [writing, setWriting] = useState<string | null>(null);
  const [result, setResult] = useState<{ sessionId: string; message: string } | null>(null);
  const panelId = useId(), toggle = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null), band = useRef<HTMLElement>(null), hadFocus = useRef(false), ownUntil = useRef(0);
  useEffect(() => { if (!result) return; const timer = setTimeout(() => setResult(null), SHOW_RESULT_MS); return () => clearTimeout(timer); }, [result]);
  const at = Math.max(0, all.findIndex(entry => inboxItemKey(entry) === chosen)), entry = all[at], itemKey = entry && inboxItemKey(entry), open = !!entry && opened === itemKey;
  // The keyboard goes to the terminal only after the person's own sending or dismissing. What goes away by itself, or is switched off, may
  // do so in the middle of a sentence: then the focus waits on the band, where a letter or a space does nothing.
  const terminal = useRef(onTerminal); terminal.current = onTerminal;
  useEffect(() => {
    if (!hadFocus.current || document.activeElement !== document.body) return;
    if (open) band.current?.focus({ preventScroll: true });
  });
  useEffect(() => () => {
    const own = Date.now() < ownUntil.current, had = hadFocus.current;
    ownUntil.current = 0; hadFocus.current = false;
    if (had) setTimeout(() => { if (document.activeElement !== document.body) return; if (own) terminal.current(); else band.current?.focus({ preventScroll: true }); });
  }, [itemKey]);
  // A phone's keyboard leaves little room: the button that sends stays in view while somebody writes.
  const showSend = () => { if (document.activeElement?.tagName === "TEXTAREA" && panel.current?.contains(document.activeElement)) panel.current.querySelector("[type=submit]")?.scrollIntoView?.({ block: "nearest" }); };
  useEffect(() => {
    if (!open || !panel.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(showSend); observer.observe(panel.current);
    return () => observer.disconnect();
  }, [open, itemKey]);
  const lastAsked = useRef(asked);
  useEffect(() => { if (lastAsked.current === asked) return; lastAsked.current = asked; if (itemKey) { setOpened(itemKey); setChosen(itemKey); } }, [asked, itemKey]);
  const now = result?.sessionId === sessionId ? result.message : null, before = useRef(now);
  if (!hold) before.current = now;
  const said = hold ? before.current : now;
  const only = said ? <div className="m2 m2-band-host" data-look={look}><p className="m2-band-result" role="status">{said}</p></div> : null;
  // Text somebody began is kept here, though its question is closed: then the line stands already, and goes only when they are done with it.
  if (hold === "none" && all.length === entries.length) return only;
  // It was answered elsewhere while somebody types here.
  if (hold && !entry && !waits) return <section className="m2 m2-band-host" data-look={look} aria-label="Closed">
    {said && <p className="m2-band-result" role="status">{said}</p>}
    <div className="m2-band" data-kind="parent"><p className="m2-band-text">This is closed.</p></div>
  </section>;
  if (!entry && waits) return <section className="m2 m2-band-host" data-look={look} aria-label={`Open ${waits.kind}`}>
    {said && <p className="m2-band-result" role="status">{said}</p>}
    <div className="m2-band" data-kind={waits.kind}><Mark state={waits.kind === "review" ? "review" : "asks"} /><p className="m2-band-text" title={waits.text}>{waits.text}</p>
      <button type="button" className="m2-button m2-band-open" aria-label={`Dismiss the ${waits.kind}`} onClick={() => { waits.onDismiss(); onTerminal(); }}>Dismiss</button></div>
  </section>;
  if (!entry) return only;

  const { notice } = entry, withParent = isWithParent(notice), question = !!notice.prompt;
  const text = notice.prompt?.questions[0]?.question ?? (notice.message || notice.title);
  const fold = () => { hadFocus.current = false; setOpened(null); setChosen(null); setWriting(null); onTerminal(); };
  /** The item can be gone before the answer to the sending arrives, or a moment after it. If it stays, what happens to it later is not the person's doing. */
  const own = async <T,>(doing: Promise<T>) => { ownUntil.current = Infinity; try { const done = await doing; if (ownUntil.current) ownUntil.current = Date.now() + OWN_MS; return done; } catch (failure) { ownUntil.current = 0; throw failure; } };
  return (
    <section ref={band} tabIndex={-1} className="m2 m2-band-host" data-look={look} data-writing={(open && writing === itemKey) || undefined} aria-label={question ? "Open question" : "Open message"}
      onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) hadFocus.current = false; }}
      onKeyDown={event => { if (open && event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); fold(); } }}>
      {said && <p className="m2-band-result" role="status">{said}</p>}
      <div ref={panel} id={panelId} className="m2-band-panel m2-today" hidden={!open} onInput={() => requestAnimationFrame(showSend)}
        onFocus={event => { hadFocus.current = true; if (event.target.tagName === "TEXTAREA") setWriting(itemKey); showSend(); }}>
        <InboxItemBody key={itemKey} layout="card" hideOpenSession entry={entry} onDraft={onDraft} onOpenSession={fold}
          onDismiss={item => own(onDismiss(item))} onReply={(item, message) => own(onReply(item, message))}
          onAnswer={async (item, answers) => { const done = await own(onAnswer(item, answers)); if (!done.ok) ownUntil.current = 0; if (done.ok) setResult({ sessionId: item.session.id, message: done.message }); return done; }} />
      </div>
      <div className="m2-band" data-kind={withParent ? "parent" : question ? "question" : "review"}>
        {withParent ? <Icon name="up" small /> : <Mark state={question ? "asks" : "review"} />}
        {/* Open, the panel above says it in full. */}
        <p className="m2-band-text" title={open ? undefined : text}>{withParent && <b>With its manager{open ? "" : ": "}</b>}{!open && text}</p>
        {all.length > 1 && <button type="button" className="m2-button" aria-label={`${at + 1} of ${all.length}, show the next one`} title="Show the next one" onClick={() => { const next = inboxItemKey(all[(at + 1) % all.length]); setChosen(next); if (open) setOpened(next); }}>{at + 1} of {all.length}<Icon name="right" small /></button>}
        <button ref={toggle} type="button" className="m2-button m2-band-open" aria-expanded={open} aria-controls={panelId} onClick={() => { if (open) { fold(); return; } setOpened(itemKey); setChosen(itemKey); /* It stays in front, whatever comes. */ }}>
          {open ? "Close" : question ? "Answer" : "Show"}<Icon name={open ? "down" : "up"} small />
        </button>
      </div>
    </section>
  );
}
