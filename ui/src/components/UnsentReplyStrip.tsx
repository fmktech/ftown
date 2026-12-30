"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { watchClosed, type BegunReplies, type ClosedReply, type Question } from "@/lib/begun-replies";
import { useStillTyped } from "./AttentionDrafts";

/** The program below gets another size when the line comes or goes: never under somebody's fingers. */
const PAUSE_MS = 3_000;

/**
 * A reply that was begun for a question which was closed elsewhere. One line between the bar and the terminal of its agent, so it covers nothing.
 * `answered`: the computer has answered this page at least once. `lastUse`: when the person last used this terminal. One for each agent: give it a key.
 */
export function UnsentReplyStrip({ replies, answered, session: { bridgeId, sessionId }, lastUse, onCopy }: {
  replies: BegunReplies; answered: boolean; session: { bridgeId: string; sessionId: string }; lastUse: () => number; onCopy: (text: string) => void;
}) {
  const stillTyped = useStillTyped();
  const raw = useSyncExternalStore(watchClosed, () => answered ? JSON.stringify(replies.closed({ bridgeId, sessionId })) : "[]", () => "[]");
  // The closed item itself shows the text as long as it is on this page.
  const found = useMemo(() => (JSON.parse(raw) as ClosedReply[]).filter(({ question }) => !stillTyped(question)), [raw, stillTyped]);
  // What is known when the agent is opened stands there from the start.
  const [shown, setShown] = useState<readonly ClosedReply[]>(found), [open, setOpen] = useState<string | null>(null);
  const shownNow = useRef(shown); shownNow.current = shown;
  const last = useRef(lastUse); last.current = lastUse;
  useEffect(() => {
    // Another text in the same line changes no size.
    if (!!found.length === !!shownNow.current.length) { setShown(found); return; }
    let timer: ReturnType<typeof setTimeout>;
    const look = () => { const left = last.current() + PAUSE_MS - Date.now(); if (left > 0) timer = setTimeout(look, left); else setShown(found); };
    look();
    return () => clearTimeout(timer);
  }, [found]);
  const remove = useCallback((question: Question) => { setShown(now => now.filter(one => one.question.eventId !== question.eventId)); setOpen(null); replies.drop(question); }, [replies]);
  const first = shown[0];
  if (!first) return null;
  const unfolded = open === first.question.eventId;
  // The keyboard stays in the terminal. The second click of a double click would act on the next text, which nobody has seen yet.
  const button = (label: string, onClick: () => void) => <button type="button" className="btn-ghost min-h-11 shrink-0 px-3" onMouseDown={event => event.preventDefault()} onClick={event => { if (event.detail < 2) onClick(); }}>{label}</button>;
  return (
    <div data-testid="unsent-reply" className="on-terminal relative z-[13] flex shrink-0 flex-wrap items-center gap-x-3 px-3 py-1 text-xs" style={{ background: "var(--bg-elevated)", borderBottom: "1px solid var(--border-muted)", color: "var(--text-primary)" }}>
      <p role="status" className="min-w-0 flex-[1_1_200px]">{first.how === "maybe" ? "Your reply may have arrived." : "Your reply was not sent."} The question was closed.{shown.length > 1 && ` And ${shown.length - 1} more.`}</p>
      <div className="flex gap-1">
        {button(unfolded ? "Hide" : "Show", () => setOpen(unfolded ? null : first.question.eventId))}
        {button("Copy", () => onCopy(first.text))}
        {button("Remove", () => remove(first.question))}
      </div>
      {/* Over the terminal, or its size would change a second time. The person asked for it. */}
      {unfolded && <pre className="absolute inset-x-0 top-full m-0 max-h-40 overflow-auto whitespace-pre-wrap px-3 py-2 shadow-lg" style={{ background: "var(--bg-elevated)", borderBottom: "1px solid var(--border-muted)", overflowWrap: "anywhere" }}>{first.text}</pre>}
    </div>
  );
}
