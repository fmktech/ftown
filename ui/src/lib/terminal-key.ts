import { isApplePlatform } from "./terminal-clipboard";

/** The letter decides. The key's position counts only on layouts without Latin letters: on Dvorak it types K. */
export const isCtrlV = ({ key, code, ctrlKey, metaKey, altKey, shiftKey }: KeyboardEvent): boolean =>
  ctrlKey && !metaKey && !altKey && !shiftKey && (key.toLowerCase() === "v" || (code === "KeyV" && !/^[a-z]$/i.test(key)));

/** Begin or are part of a character: accents, AltGr, Chinese, dictation, a keyboard on the glass. A lone modifier says nothing yet. */
const NOT_YET = new Set(["Dead", "Process", "Unidentified", "Compose", "AltGraph", "Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"]);

/**
 * Whether a key pressed in the field for typing on a touch device is one for the terminal: a named key, or Ctrl with a character. The
 * characters themselves, Enter and Backspace come through the field, and everything with Cmd belongs to the browser.
 */
export function isTerminalKey(event: KeyboardEvent): boolean {
  const { key, keyCode, isComposing, metaKey, ctrlKey, altKey } = event;
  // 229: a program that puts characters together has the key.
  if (isComposing || keyCode === 229 || metaKey || NOT_YET.has(key) || key === "Enter" || key === "Backspace") return false;
  // Pastes the text of this device into the field, except on Apple's, where Ctrl+V does nothing by itself.
  if (isCtrlV(event) && !isApplePlatform()) return false;
  // Ctrl with Alt is AltGr on some keyboards, and types a character.
  return [...key].length > 1 || (ctrlKey && !altKey);
}

/**
 * Presses the same key in xterm's own field: xterm translates it, as on a device without touch, also for programs that ask for other arrow
 * keys. True: it took the key.
 */
export function pressInXterm(field: HTMLTextAreaElement, event: KeyboardEvent): boolean {
  const { key, code, location, repeat, ctrlKey, shiftKey, altKey } = event;
  // It does not rise: who listens further out hears the real one, if xterm leaves it.
  const copy = new KeyboardEvent("keydown", { key, code, location, repeat, ctrlKey, shiftKey, altKey, bubbles: false, cancelable: true });
  // xterm goes by this old number, which a made event does not have.
  Object.defineProperty(copy, "keyCode", { value: event.keyCode });
  return !field.dispatchEvent(copy);
}
