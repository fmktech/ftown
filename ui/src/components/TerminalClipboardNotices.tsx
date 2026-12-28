"use client";

import { useEffect } from "react";
import type { PasteNotice, SessionClipboard } from "@/hooks/useSessionClipboard";
import { COPY_MODES, type CopyMode } from "@/lib/terminal-clipboard";

export type CopyNotice = { kind: "offer"; session: string; text: string } | { kind: "copied" } | { kind: "error"; text: string };

const DONE_MS = 2_500;
const ERROR_MS = 12_000;

function Notice({ text, percent, error, hideAfter, onHide, onCopy, onCancel }: { text: string; percent?: number; error?: boolean; hideAfter?: number; onHide: () => void; onCopy?: () => void; onCancel?: () => void }) {
  useEffect(() => {
    if (hideAfter === undefined) return;
    const timer = window.setTimeout(onHide, hideAfter);
    return () => window.clearTimeout(timer);
  }, [text, hideAfter, onHide]);
  return (
    <div className="pointer-events-auto flex items-center gap-2 rounded-md px-3 py-2 text-xs shadow-lg"
      style={{ background: "var(--bg-elevated)", border: `1px solid ${error ? "var(--status-error)" : "var(--border-muted)"}`, color: "var(--text-primary)" }}>
      <span style={{ overflowWrap: "anywhere" }}>{text}</span>
      {/* Not read aloud: a screen reader would say every step. */}
      {percent !== undefined && <span aria-hidden="true" className="shrink-0 tabular-nums">{percent} %</span>}
      {/* Keep the keyboard in the terminal: a button that takes the focus would end typing. */}
      {onCopy && <button type="button" className="btn-accent touch-area shrink-0 px-2 py-1" onMouseDown={event => event.preventDefault()} onClick={onCopy}>Copy</button>}
      {onCancel && <button type="button" className="btn-ghost touch-area shrink-0 px-2 py-1" onMouseDown={event => event.preventDefault()} onClick={onCancel}>Cancel</button>}
      {(onCopy || error) && <button type="button" className="btn-ghost touch-area shrink-0 px-1" aria-label="Dismiss" onMouseDown={event => event.preventDefault()} onClick={onHide}>×</button>}
    </div>
  );
}

/** One column for all lines over the terminal. The box stays in the page while empty: screen readers announce only what changes inside it. */
export function TerminalClipboardNotices({ input, missed, onHideMissed, paste, copy, onHideInput, onHidePaste, onHideCopy, onCopy }: {
  input: string | null; onHideInput: () => void;
  missed?: string | null; onHideMissed?: () => void;
  paste: PasteNotice | null; copy: CopyNotice | null; onHidePaste: () => void; onHideCopy: () => void; onCopy: (text: string) => void;
}) {
  const count = copy?.kind === "offer" ? [...copy.text].length : 0;
  return (
    <div role="status" onClick={event => event.stopPropagation()} className="pointer-events-none absolute right-3 top-3 z-10 flex max-w-[min(360px,calc(100%_-_24px))] flex-col items-end gap-2">
      {input && <div data-testid="terminal-input-notice"><Notice text={input} error onHide={onHideInput} /></div>}
      {missed && onHideMissed && <div data-testid="terminal-missed-input"><Notice text={missed} error onHide={onHideMissed} /></div>}
      {paste && <Notice text={paste.text} percent={paste.percent} onCancel={paste.cancel} error={paste.tone === "error"} onHide={onHidePaste}
        hideAfter={paste.tone === "busy" ? undefined : paste.tone === "done" ? DONE_MS : ERROR_MS} />}
      {copy?.kind === "offer" && <Notice text={`${copy.session} wants to copy ${count.toLocaleString("en-US")} character${count === 1 ? "" : "s"}`}
        onHide={onHideCopy} onCopy={() => onCopy(copy.text)} />}
      {copy?.kind === "copied" && <Notice text="Copied" hideAfter={DONE_MS} onHide={onHideCopy} />}
      {copy?.kind === "error" && <Notice text={copy.text} error hideAfter={ERROR_MS} onHide={onHideCopy} />}
    </div>
  );
}

/** What this browser does when a program in a terminal copies text. */
export function CopyModeSetting({ clipboard, className = "" }: { clipboard: Pick<SessionClipboard, "copyMode" | "setCopyMode">; className?: string }) {
  return (
    <label className={`flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] ${className}`}>
      Copy from terminal
      <select className="rounded border border-[var(--border-muted)] bg-[var(--bg-surface)] px-1 py-1 text-[var(--text-primary)]"
        value={clipboard.copyMode} onChange={event => clipboard.setCopyMode(event.target.value as CopyMode)}>
        {COPY_MODES.map(mode => <option key={mode.value} value={mode.value}>{mode.label}</option>)}
      </select>
    </label>
  );
}
