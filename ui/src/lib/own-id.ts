import { createContext, useContext } from "react";

/** Before the ids of everything around one open agent. Empty for the first, so that its ids stay what they always were. */
export const OwnIds = createContext("");
/** Two agents can stand side by side: an id made here is on the page once, and a label or a tab finds its own field. */
export function useOwnId(): (id: string) => string {
  const before = useContext(OwnIds);
  return id => before + id;
}
