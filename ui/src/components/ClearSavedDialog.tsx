"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";

/** The question before saved data goes. Escape, a click outside and Cancel all mean no. */
export function ClearSavedDialog({ title, text, onConfirm, onClose }: { title: string; text: string; onConfirm: (shared: boolean) => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null), keep = useRef<HTMLButtonElement>(null);
  const [shared, setShared] = useState(true);
  const titleId = useId(), textId = useId();
  useLayoutEffect(() => { const dialog = ref.current; dialog?.showModal(); keep.current?.focus(); return () => dialog?.close(); }, []);
  return <dialog ref={ref} aria-labelledby={titleId} aria-describedby={textId} className="computers-dialog p-4 font-mono" style={{ width: "min(26rem, calc(100vw - 2rem))" }}
    onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <h2 id={titleId} className="text-sm font-semibold">{title}</h2>
    <p id={textId} className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">{text}</p>
    <label className="my-3 flex min-h-11 items-center gap-2 text-xs"><input type="checkbox" checked={shared} onChange={event => setShared(event.target.checked)} />
      Also clear what all accounts of this browser share: environment variables, defaults for new sessions,
      folders, computer names and addresses, and view choices (order, hidden and folded projects, reviewed files, closed previews)</label>
    <div className="flex flex-wrap justify-end gap-2">
      <button ref={keep} type="button" className="btn-ghost min-h-11 px-3.5" onClick={onClose}>Cancel</button>
      <button type="button" className="btn-danger min-h-11 px-3.5" onClick={() => onConfirm(shared)}>Clear</button>
    </div>
  </dialog>;
}
