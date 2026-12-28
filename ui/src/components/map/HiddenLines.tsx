import { hiddenWords, type HiddenWaiting } from "./hidden";
import { Icon } from "./icons";

/** After "Hide project". It stays until it is closed: nobody has to be quick to take it back. It does not take the keyboard: an Enter too many would undo it. */
export function HiddenNow({ name, onUndo, onClose }: { name: string; onUndo: () => void; onClose: () => void }) {
  return <div className="m2-gone" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
    <p role="status">{name ? `${name} is` : "The agents without a project are"} hidden on the map and in the list.</p>
    <button type="button" className="m2-way" onClick={onUndo}>Undo</button>
    <button type="button" className="m2-button" aria-label="Close" title="Close" onClick={onClose}><Icon name="close" /></button>
  </div>;
}

/** The last line of what waits, on a phone. */
export function HiddenWaits({ found, onShow }: { found: HiddenWaiting; onShow: () => void }) {
  if (!found.sessions.length) return null;
  const words = hiddenWords(found), show = found.sessions.length === 1 ? "Show it" : "Show them";
  return <button type="button" className="m2-hidden-waits" aria-label={`${words}. ${show}`} onClick={onShow}>{words}<b>{show}</b></button>;
}
