import type { MapFace } from "@/components/map";
import { saveLoadedFiles } from "./workspace-offline";

/* The switch of the map and the way to its code. Nothing of the map itself is imported here: today's page must not load it. */

const PREFIX = "ftown:map2:";
let loading: Promise<typeof MapFace> | undefined;

/** Asked for once. After a failure the next call asks again. Not `React.lazy`: a missing file there counts as a crash of the page. */
export function loadMap(): Promise<typeof MapFace> {
  loading ??= import("@/components/map").then(file => {
    void saveLoadedFiles().catch(() => {}); // Without it the map is missing offline, and today's page opens.
    return file.MapFace;
  }, error => { loading = undefined; throw error; });
  return loading;
}
export function mapIsOn(account: string): boolean {
  try { return localStorage.getItem(PREFIX + account) === "true"; } catch { return false; }
}
export function storeMapOn(account: string, on: boolean): void {
  try { if (on) localStorage.setItem(PREFIX + account, "true"); else localStorage.removeItem(PREFIX + account); } catch { /* Private window: only until the next load. */ }
}
/** Beside the connection and not after it, when this browser uses the map for any workspace. */
export function preloadMap(): void {
  try {
    if (Object.keys(localStorage).some(key => key.startsWith(PREFIX) && localStorage.getItem(key) === "true")) loadMap().catch(() => {});
  } catch { /* The page asks later. */ }
}
