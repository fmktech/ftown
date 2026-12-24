export type JumpKey = "search" | "next";
type Press = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "isComposing">;

export const isApplePlatform = () => /Mac|iPhone|iPad|iPod/.test(navigator.platform);

/**
 * ⌘K and ⌘J on a Mac; Ctrl+Shift+K and Ctrl+Shift+J elsewhere. Ctrl+K, Ctrl+J and Alt+letter belong to the programs in
 * the terminal. Ctrl+Shift+letter does not: like copy and paste, it is where a terminal window keeps its own keys.
 */
export function jumpKey(event: Press, apple: boolean): JumpKey | null {
  if (event.isComposing || event.altKey) return null;
  if (apple ? !event.metaKey || event.ctrlKey || event.shiftKey : !event.ctrlKey || !event.shiftKey || event.metaKey) return null;
  // A layout without Latin letters has no K or J to press: there the position of the key counts.
  const letter = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() : event.code === "KeyK" ? "k" : event.code === "KeyJ" ? "j" : "";
  return letter === "k" ? "search" : letter === "j" ? "next" : null;
}

export const jumpKeyLabel = (key: JumpKey, apple: boolean) => `${apple ? "⌘" : "Ctrl+Shift+"}${key === "search" ? "K" : "J"}`;
