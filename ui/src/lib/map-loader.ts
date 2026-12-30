import type { MapFace } from "@/components/map";
import { stylesBesideThePage } from "./late-styles";
import { saveLoadedFiles } from "./workspace-offline";

/* The switch of the map and the way to its code. Nothing of the map itself is imported here: today's page must not load it. */

const PREFIX = "ftown:map2:";
let loading: Promise<typeof MapFace> | undefined;

/** Asked for once. After a failure the next call asks again. Not `React.lazy`: a missing file there counts as a crash of the page. */
export function loadMap(): Promise<typeof MapFace> {
  if (!loading) stylesBesideThePage();
  loading ??= import("@/components/map").then(file => {
    void saveLoadedFiles().catch(() => {}); // Without it the map is missing offline, and today's page opens.
    return file.MapFace;
  }, error => { loading = undefined; throw error; });
  return loading;
}
/**
 * Which page this account starts with on this device. The word is kept under PREFIX + account:
 * "true": the map, chosen by hand. "default": the map, because it is the first page. "false": today's page, chosen by hand.
 * "failed:<build>": the map had an error in that build of the page; another build tries it once more.
 * No word, but other entries of the map: it was switched off in a release that only deleted the word.
 * Older releases take every word but "true" as off.
 */
export type MapStart = "map" | "classic" | "failed" | "left";
const FAILED = `failed:${process.env.FTOWN_UI_BUILD_ID ?? ""}`;
function startOf(word: string | null, traces: () => boolean): MapStart {
  if (word === "false") return "classic";
  if (word === FAILED) return "failed";
  return word === null && traces() ? "left" : "map";
}
/** The map's own entries stand under the word: `<word>:camera`. */
const isTrace = (key: string, word: string) => key.startsWith(`${word}:`) && /^[a-z-]+$/.test(key.slice(word.length + 1));
export function mapStart(account: string): MapStart {
  const word = PREFIX + account;
  // A browser that keeps nothing: the map each time, and the other page until the next load.
  try { return startOf(localStorage.getItem(word), () => Object.keys(localStorage).some(key => isTrace(key, word))); } catch { return "map"; }
}
function store(account: string, word: string): void { try { localStorage.setItem(PREFIX + account, word); } catch { /* Private window: only until the next load. */ } }
/** By hand. */
export const chooseMap = (account: string, on: boolean) => store(account, on ? "true" : "false");
/** The map had an error while it ran. */
export const mapFailed = (account: string) => store(account, FAILED);
/** Before the map writes anything else: its entries without a word would mean that it was left. What the person chose stays. */
export function mapComes(account: string): void {
  try { const word = localStorage.getItem(PREFIX + account); if (word === null || word.startsWith("failed:")) store(account, "default"); } catch { /* As above. */ }
}
/** Whether the map has been here before, or was asked for. Not knowing counts as no. */
export function mapKnown(account: string): boolean { try { return localStorage.getItem(PREFIX + account) !== null; } catch { return false; } }
const TOLD = "ftown:mapTold";
/** One line, once on this device: that the map is the first page, and where the other one is. Not for who chose. */
export function mapNews(account: string): "first" | "left" | null {
  try {
    if (localStorage.getItem(TOLD)) return null;
    return localStorage.getItem(PREFIX + account) === "default" ? "first" : mapStart(account) === "left" ? "left" : null;
  } catch { return null; } // It would come with every load.
}
/** It was on the screen. */
export function newsSeen(): void { try { localStorage.setItem(TOLD, "1"); } catch { /* As above. */ } }
/** Every known account of this browser starts with today's page. lib/look.ts says the same in the head of the page. */
export function onlyClassic(): boolean {
  try {
    const known = new Set(Object.keys(localStorage).filter(key => key.startsWith(PREFIX)).map(key => key.slice(PREFIX.length).replace(/:[a-z-]+$/, "")));
    return known.size > 0 && ![...known].some(account => mapStart(account) === "map");
  } catch { return false; } // It cannot be known: the map is the first page.
}
/** Beside the connection and not after it, and before the account is known. Not in a browser in which every known account starts with today's page. */
export function preloadMap(): void {
  if (onlyClassic()) return;
  loadMap().catch(() => {}); // The page asks again.
}
