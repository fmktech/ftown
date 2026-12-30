import { useLayoutEffect } from "react";
import { onlyClassic } from "./map-loader";

/* Light or dark, for the whole page: one attribute at the root, read by app/look.css alone. The map, its windows and the pages before it follow the
   device, so they need no attribute. Today's page is dark on every device, and so are the windows opened from it. */

const set = (dark: boolean) => { const root = document.documentElement; if (dark) root.dataset.look = "dark"; else delete root.dataset.look; };
/** While the page of the workspace is shown. Before the first picture of a change, and without building anything anew. */
export function useLook(classic: boolean): void {
  useLayoutEffect(() => { set(classic); }, [classic]);
  // Locked or signed out: as at a start.
  useLayoutEffect(() => () => set(onlyClassic()), []);
}
