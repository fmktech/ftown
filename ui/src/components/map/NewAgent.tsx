import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { MapActions } from "./types";

const SHOW_MS = 5_000;
/** Why no agent can be started now, or null. A context: it reaches tiles and heads that are otherwise not drawn again. */
export const NoStart = createContext<string | null>(null);

/** Starts an agent in a project. Without a computer it is off, and a press says why: a tooltip is not seen on a phone. */
export function NewAgent({ name, title, project, actions, keys, className = "", children }: { name: string; title?: string; project: string; actions: MapActions; keys?: string; className?: string; children: ReactNode }) {
  const why = useContext(NoStart), [host, setHost] = useState<Element | null>(null);
  useEffect(() => { if (!host) return; const timer = setTimeout(() => setHost(null), SHOW_MS); return () => clearTimeout(timer); }, [host]);
  useEffect(() => { if (!why) setHost(null); }, [why]);
  return <>
    <button type="button" className={`m2-button ${className}`} aria-disabled={!!why || undefined} aria-label={why ? `${name}. ${why}` : name} aria-keyshortcuts={keys} title={why ?? title}
      onClick={event => { if (why) setHost(event.currentTarget.closest(".m2")); else actions.newAgent(project); }}>{children}</button>
    {why && host && createPortal(<p role="status" className="m2-why">{why}</p>, host)}
  </>;
}
