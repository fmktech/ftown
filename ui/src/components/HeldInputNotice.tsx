"use client";

import { useState } from "react";
import type { HeldInputView } from "@/lib/direct-transport/contract";

/** Keys as a person can read them. */
function readable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?|\n/g, "⏎\n").replace(/\x1b\[[\d;]*[A-Za-z~]|\x1bO./g, "␛").replace(/\x7f/g, "⌫").replace(/[\x00-\x08\x0b-\x1f]/g, key => String.fromCharCode(0x2400 + key.charCodeAt(0)));
}

/** Input typed while the computer was not connected. It can be a password, so it is shown only when asked for. */
export function HeldInputNotice({ view, connected, text, onSend, onDiscard, onCopy }: {
  view: HeldInputView; connected: boolean; text: () => string; onSend: () => void; onDiscard: () => void; onCopy: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const waiting = view.state === "waiting", count = `${view.characters.toLocaleString("en-US")} character${view.characters === 1 ? "" : "s"}`;
  // Keep the keyboard in the terminal: a button that takes the focus would end typing.
  const button = (label: string, onClick: () => void, className = "btn-ghost", disabled = false) =>
    <button type="button" className={`${className} min-h-9 shrink-0 px-2 py-1`} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={onClick}>{label}</button>;
  return (
    <div data-testid="held-input" onClick={event => event.stopPropagation()} className="absolute bottom-3 left-3 z-10 max-w-[min(420px,calc(100%_-_24px))] rounded-md px-3 py-2 text-xs shadow-lg"
      style={{ background: "var(--bg-elevated)", border: "1px solid var(--border-muted)", color: "var(--text-primary)" }}>
      <p role="status">{waiting ? `${count} not sent` : `${count} not sent yet`}</p>
      {waiting && open && <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap" style={{ overflowWrap: "anywhere" }}>{readable(text())}</pre>}
      <div className="mt-1 flex flex-wrap gap-1">
        {waiting && button("Send", onSend, "btn-accent", !connected)}
        {waiting && button(open ? "Hide" : "Show", () => setOpen(!open))}
        {waiting && button("Copy", () => onCopy(text()))}
        {button("Discard", onDiscard)}
      </div>
    </div>
  );
}
