"use client";

import { useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

export interface SessionConfirmDialogProps {
  action: "stop" | "remove";
  sessionId: string;
  name: string;
  running: boolean;
  /** The agent is in the middle of something right now. */
  working: boolean;
  /** The name of the session's computer while it cannot be reached: a command would be lost, so none is sent. */
  offlineComputer?: string;
  onConfirm: () => void;
  onClose: () => void;
}

/** One short question before a session is stopped or removed. Escape, a click outside and the first button all mean no. */
export function SessionConfirmDialog({ action, sessionId, name, running, working, offlineComputer, onConfirm, onClose }: SessionConfirmDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const titleId = useId(), textId = useId();
  /** After a removal the session's own row is gone: the row to go to instead. */
  const nextRowRef = useRef<HTMLElement | null>(null);
  // A layout effect: its cleanup runs while the dialog is still in the page, so closing it gives the focus back to the
  // button that opened it. The row menu is gone by then, so that path returns to the session's row.
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    keepRef.current?.focus();
    return () => {
      dialog?.close();
      if (nextRowRef.current) { nextRowRef.current.querySelector<HTMLElement>("[data-session-select]")?.focus(); return; }
      if (document.activeElement && document.activeElement !== document.body && !dialog?.contains(document.activeElement)) return;
      Array.from(document.querySelectorAll<HTMLElement>("[data-session-row]")).find(row => row.dataset.sessionRow === sessionId)
        ?.querySelector<HTMLElement>("[data-session-select]")?.focus();
    };
  }, [sessionId]);
  const stop = action === "stop";
  const text = offlineComputer ? `${offlineComputer} is offline. You can ${action} this session when it is back.` : stop
    ? working ? "It is working now. The work in progress is interrupted." : "The agent stops. You can run it again later."
    : `${running ? "It is still running and is stopped first. " : ""}It leaves the list, and the dashboard cannot bring it back.`;
  const confirm = () => {
    if (offlineComputer) return;
    if (!stop) {
      const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-session-row]"));
      const index = rows.findIndex(row => row.dataset.sessionRow === sessionId);
      nextRowRef.current = index < 0 ? null : rows[index + 1] ?? rows[index - 1] ?? null;
    }
    onConfirm();
    onClose();
  };
  return createPortal(<dialog ref={ref} aria-labelledby={titleId} aria-describedby={textId} className="computers-dialog p-4 font-mono"
    style={{ width: "min(22rem, calc(100vw - 2rem))" }}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <h2 id={titleId} className="text-sm font-semibold break-words">{stop ? "Stop" : "Remove"} “{name}”?</h2>
    <p id={textId} aria-live="polite" className="mt-1.5 mb-4 text-xs leading-relaxed text-[var(--text-secondary)]">{text}</p>
    <div className="flex flex-wrap justify-end gap-2">
      <button ref={keepRef} type="button" className="btn-ghost min-h-11 px-3.5 md:min-h-9" onClick={onClose}>{stop ? "Keep running" : "Keep session"}</button>
      <button type="button" className="btn-danger min-h-11 px-3.5 md:min-h-9 aria-disabled:cursor-not-allowed aria-disabled:opacity-40" aria-disabled={!!offlineComputer} onClick={confirm}>{stop ? "Stop session" : "Remove session"}</button>
    </div>
  </dialog>, document.body);
}
