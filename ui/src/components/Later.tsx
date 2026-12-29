"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { loadManagement, managementHere, type Management } from "@/lib/management-loader";

/** A window whose code may still be on its way. Nearly always it is here already. */
export function Later({ name, close, children }: { name: string; close: () => void; children: (parts: Management) => ReactNode }) {
  const [parts, setParts] = useState(managementHere), [failed, setFailed] = useState(false), alive = useRef(false);
  const load = useCallback(() => {
    setFailed(false);
    loadManagement().then(file => { if (alive.current) setParts(file); }, () => { if (alive.current) setFailed(true); });
  }, []);
  const missing = !parts;
  useEffect(() => {
    if (!missing) return;
    alive.current = true; load();
    window.addEventListener("online", load);
    return () => { alive.current = false; window.removeEventListener("online", load); };
  }, [missing, load]);
  return parts ? children(parts) : <Waiting name={name} close={close} failed={failed} again={load} />;
}

function Waiting({ name, close, failed, again }: { name: string; close: () => void; failed: boolean; again: () => void }) {
  const ref = useRef<HTMLDialogElement>(null), title = useId();
  useEffect(() => {
    const dialog = ref.current, before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    // The window itself opens right after this, and gives the keyboard back to the same place.
    return () => { dialog?.close(); before?.focus(); };
  }, []);
  return <dialog ref={ref} aria-labelledby={title} onCancel={event => { event.preventDefault(); close(); }}
    className="m-auto w-[min(420px,calc(100%-32px))] rounded-lg border border-[var(--border-muted)] bg-[var(--bg-surface)] p-5 text-[var(--text-primary)]">
    <h2 id={title} className="text-lg font-semibold">{name}</h2>
    <p role="status" className="my-3">{failed ? "This could not be loaded. Check the connection." : "Loading…"}</p>
    <div className="flex flex-wrap gap-2">
      {failed && <button type="button" className="btn-accent min-h-11 px-4" onClick={again}>Try again</button>}
      {failed && <button type="button" className="btn-ghost min-h-11 px-4" onClick={() => window.location.reload()}>Load page again</button>}
      <button type="button" className="btn-ghost min-h-11 px-4" onClick={close}>Close</button>
    </div>
  </dialog>;
}
