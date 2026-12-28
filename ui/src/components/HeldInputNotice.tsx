"use client";

import { useState } from "react";
import type { HeldInputView } from "@/lib/direct-transport/contract";

/** Keys as a person can read them. */
function readable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?|\n/g, "⏎\n").replace(/\x1b\[[\d;]*[A-Za-z~]|\x1bO./g, "␛").replace(/\x7f/g, "⌫").replace(/[\x00-\x08\x0b-\x1f]/g, key => String.fromCharCode(0x2400 + key.charCodeAt(0)));
}

/** Input typed while the computer was not connected. It can be a password, so it is shown only when asked for. */
export function HeldInputNotice({ view, text, onSend, onDiscard, onCopy }: {
  view: HeldInputView; text: () => string; onSend: () => void; onDiscard: () => void; onCopy: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const waiting = view.state === "waiting", number = (value: number) => value.toLocaleString("en-US");
  const others = view.characters - (view.key ? 1 : 0), characters = `${number(others)} character${others === 1 ? "" : "s"}`;
  const count = `${view.key ? others ? `${view.key} and ${characters}` : view.key : characters}${view.lines ? ` in ${number(view.lines)} lines` : ""}`;
  const more = `${view.later ? `, and ${number(view.later)} typed later` : ""}${view.full ? ". No more fits." : ""}`;
  // Keep the keyboard in the terminal: a button that takes the focus would end typing.
  // The second click of a double click would act on the next text, which nobody has seen yet.
  const button = (label: string, onClick: () => void, className = "btn-ghost", disabled = false) =>
    <button type="button" className={`${className} touch-area min-h-9 shrink-0 px-2 py-1`} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={event => { if (event.detail < 2) onClick(); }}>{label}</button>;
  return (
    <div data-testid="held-input" onClick={event => event.stopPropagation()} className="absolute bottom-3 left-3 z-10 max-w-[min(420px,calc(100%_-_24px))] rounded-md px-3 py-2 text-xs shadow-lg"
      style={{ background: "var(--bg-elevated)", border: "1px solid var(--border-muted)", color: "var(--text-primary)" }}>
      <p role="status">{waiting ? `${count} not sent${more}` : `${count} not ${view.state === "unconfirmed" ? "confirmed" : "sent"} yet`}</p>
      {waiting && open && <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap" style={{ overflowWrap: "anywhere" }}>{readable(text())}</pre>}
      <div className="mt-1 flex flex-wrap gap-x-1 gap-y-2">
        {waiting && button("Send", () => { setOpen(false); onSend(); }, "btn-accent", !view.canSend)}
        {waiting && button(open ? "Hide" : "Show", () => setOpen(!open))}
        {waiting && button("Copy", () => onCopy(text()))}
        {button("Discard", () => { setOpen(false); onDiscard(); })}
      </div>
    </div>
  );
}
