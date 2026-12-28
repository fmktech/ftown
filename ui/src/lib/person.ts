/*
 * One rule for the map: what arrives by itself (an agent, a link's agent, a new question, a list, a computer, the map's own file) never takes the
 * keyboard and never changes what is in front once the person has typed, tapped or pressed a key. It offers itself with a button or a number.
 * Who waits for something keeps `acts()` from the moment it was asked for, and looks again when it is there: `MapView.bring` does so for agents.
 */
let count = 0;
const listeners = new Set<() => void>();
/** What stands around the map, as "Unlock with passkey", may be the very thing that brings what is waited for. */
const beside = (target: EventTarget | null) => target instanceof Element && target.closest("[data-beside]") !== null;
if (typeof document !== "undefined") for (const kind of ["pointerdown", "click", "keydown", "input"]) document.addEventListener(kind, event => {
  if (beside(event.target)) return;
  count++;
  for (const tell of [...listeners]) tell();
}, true);

/** How often the person has done something on this page. */
export const acts = () => count;
export function onAct(tell: () => void): () => void { listeners.add(tell); return () => { listeners.delete(tell); }; }
