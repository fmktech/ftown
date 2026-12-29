"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useManagement } from "@/hooks/useManagement";
import type { Management } from "@/lib/management-loader";

/** A window whose code may still be on its way. Nearly always it is here already. */
export function Later({ name, close, children }: { name: string; close: () => void; children: (parts: Management) => ReactNode }) {
  const { parts, failed, again } = useManagement();
  return parts ? children(parts) : <Waiting name={name} close={close} failed={failed} again={again} />;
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
    <StillLoading failed={failed} again={again} close={close} />
  </dialog>;
}

/** What stands in the place of such a part until it is here. */
export function StillLoading({ failed, again, close }: { failed: boolean; again: () => void; close?: () => void }) {
  // Once shown, "Try again" stays, so who pressed it keeps the keyboard.
  const [missed, setMissed] = useState(failed), box = useRef<HTMLDivElement>(null);
  if (failed && !missed) setMissed(true);
  // The buttons go when the part is here. The keyboard then goes to the frame around them, not to nowhere. A dialog gives it back by itself.
  useLayoutEffect(() => {
    const buttons = box.current;
    return () => {
      const frame = buttons?.contains(document.activeElement) ? buttons.parentElement?.closest<HTMLElement>("[tabindex],dialog") : null;
      if (frame && frame.localName !== "dialog") frame.focus({ preventScroll: true });
    };
  }, []);
  return <>
    <p role="status" className="my-3">{failed ? "This could not be loaded. Check the connection." : "Loading…"}</p>
    <div ref={box} className="flex flex-wrap gap-2">
      {missed && <button type="button" className="btn-accent min-h-11 px-4 aria-disabled:opacity-60" aria-disabled={!failed} onClick={() => { if (failed) again(); }}>Try again</button>}
      {missed && <button type="button" className="btn-ghost min-h-11 px-4" onClick={() => window.location.reload()}>Load page again</button>}
      {close && <button type="button" className="btn-ghost min-h-11 px-4" onClick={close}>Close</button>}
    </div>
  </>;
}
