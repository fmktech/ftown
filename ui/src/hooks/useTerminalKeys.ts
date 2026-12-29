import { useCallback, useEffect, useState, type RefObject } from "react";

/** A field that types into the terminal: its own, the one of a phone's keys, or the one for a text to paste. Not the answer to a question. */
const FIELD = ".xterm textarea, .touch-control-bar input, .touch-control-bar textarea";

/**
 * Whether the terminal in `stage` has the keyboard. The page asks where the focus is and not who told it: with another window or app in front
 * the focus stays where it is, and whoever comes back types on. The answer changes only when the finger is up and its tap has arrived, so
 * that nothing moves away under it. `release`: the person asked for what waits, so it need not wait any longer.
 */
export function useTerminalKeys(stage: RefObject<HTMLElement | null>, on: boolean) {
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    if (!on) { setTyping(false); return; }
    let pressed = false, frame = 0;
    const look = () => { frame = 0; const at = document.activeElement; setTyping(!!at && !!stage.current?.contains(at) && at.matches(FIELD)); };
    const soon = () => { if (!pressed && !frame) frame = requestAnimationFrame(look); };
    const gained = (event: FocusEvent) => { if (event.target instanceof Element && event.target.matches(FIELD)) look(); else soon(); };
    const down = () => { pressed = true; cancelAnimationFrame(frame); frame = 0; }, up = () => { pressed = false; soon(); };
    look();
    document.addEventListener("focusin", gained); document.addEventListener("focusout", soon);
    document.addEventListener("pointerdown", down, true); for (const end of ["pointerup", "pointercancel"]) document.addEventListener(end, up, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("focusin", gained); document.removeEventListener("focusout", soon);
      document.removeEventListener("pointerdown", down, true); for (const end of ["pointerup", "pointercancel"]) document.removeEventListener(end, up, true);
    };
  }, [stage, on]);
  const release = useCallback(() => {
    const at = document.activeElement;
    if (at instanceof HTMLElement && stage.current?.contains(at) && at.matches(FIELD)) at.blur();
    setTyping(false);
  }, [stage]);
  return { typing, release };
}
