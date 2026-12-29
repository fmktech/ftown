import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import type { StageBarProps } from "./StageBar";
import "./stage.css";

/* What two terminals beside each other need besides the terminals. */

interface LiveProps { get: () => Omit<StageBarProps, "now"> | undefined; listen: (tell: () => void) => () => void }
/**
 * Stands where the right terminal is going to be while the left one gets its first screen. It has the keyboard meanwhile: what is typed for
 * the agent at the right must never reach the left one. Letters go nowhere here, and it says so.
 */
export function WaitPlace({ live, left }: { live: LiveProps; /** Set when it goes away with the keyboard. */ left: RefObject<boolean> }) {
  const bar = useSyncExternalStore(live.listen, live.get), place = useRef<HTMLDivElement>(null), [typed, setTyped] = useState(0);
  useLayoutEffect(() => { const own = place.current; return () => { if (own && own === document.activeElement) left.current = true; }; }, [left]);
  return <div ref={place} tabIndex={0} data-wait="" className="m2 m2-wait" data-look={bar?.look} onKeyDown={event => { if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); setTyped(count => count + 1); } }}>
      <p role="status">Opening {bar?.tile.name ?? "the agent"}…{typed > 0 && <b>{typed === 1 ? "1 letter was" : `${typed} letters were`} not sent. Type when the terminal is here.</b>}</p>
    </div>;
}

/** Text that waits for a line would be given up with its terminal. */
export function AskFirst({ c, asked: { standing, close, go }, look, onKeep }: { c: DashboardController; asked: NonNullable<DashboardController["replacing"]>; look: string; onKeep: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null), agent = c.sessions.find(session => session.id === standing), name = agent?.name || agent?.prompt?.slice(0, 36) || "this agent";
  const { waits } = c, keep = useRef(onKeep); keep.current = onKeep;
  useLayoutEffect(() => { const own = dialog.current; own?.showModal(); own?.focus(); return () => own?.close(); }, []);
  // The line came back while the question was open: the text has arrived, and nothing is lost any more.
  useEffect(() => {
    const timer = window.setInterval(() => { if (!waits(standing)) { if (close) keep.current(); else go(); } }, 300);
    return () => window.clearInterval(timer);
  }, [waits, standing, close, go]);
  return <dialog ref={dialog} tabIndex={-1} className="m2 m2-ask-first" data-look={look} aria-labelledby="m2-ask-first" onCancel={event => { event.preventDefault(); onKeep(); }}>
    <h2 id="m2-ask-first">Text for {name} has not been sent yet</h2>
    <p>It waits for the connection. If you {close ? "close this terminal" : "open another agent here"} now, it is not sent.</p>
    <div><button type="button" className="m2-way" onClick={onKeep}>Keep it open</button><button type="button" className="m2-way" onClick={go}>{close ? "Close it" : "Open the other agent"}</button></div>
  </dialog>;
}

/** To the other terminal and back: Ctrl and the letter `;`, wherever a keyboard has it. On a German one that is Shift and comma. */
export const isSideKey = (event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "isComposing">) =>
  event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && (event.key === ";" || (event.code === "Semicolon" && !/^[\x20-\x7e]$/.test(event.key)));
