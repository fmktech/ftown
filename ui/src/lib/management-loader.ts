import { stylesBesideThePage } from "./late-styles";
import { saveLoadedFiles } from "./workspace-offline";

/* The way to the Skills page and the model routing. Nothing of them is imported here: the first terminal must not wait for them. */

export type Management = typeof import("@/components/management");
let loading: Promise<Management> | undefined, here: Management | undefined;

/** Asked for once. After a failure the next call asks again. The low priority leaves the line to the terminal. */
export function loadManagement(): Promise<Management> {
  if (!loading) stylesBesideThePage();
  loading ??= import(/* webpackFetchPriority: "low" */ "@/components/management").then(file => {
    here = file;
    void saveLoadedFiles().catch(() => {}); // Without it only the saved page misses them.
    return file;
  }, error => { loading = undefined; throw error; });
  return loading;
}
export const managementHere = (): Management | undefined => here;
/** Each time a terminal is drawn, or when a computer is ready and none is open: so they are here before the net is needed for them. */
export function managementSoon(): void { loadManagement().catch(() => {}); }
