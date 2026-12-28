import type { DashboardController } from "@/hooks/dashboard/useDashboardController";

type Known = Pick<DashboardController, "bridgeIdentities" | "missingLists" | "offlineBridges" | "readyBridges" | "workspaceComputers">;
export interface Elsewhere { /** Few words, for the bar. */ text: string; detail: string }

/** What is wrong with other computers, for the bar over a terminal: the map that says it is covered then. `own` is told by the bar itself. */
export function elsewhere({ bridgeIdentities, missingLists, offlineBridges, readyBridges, workspaceComputers }: Known, own?: string): Elsewhere | undefined {
  const name = (id: string) => bridgeIdentities.get(id)?.name || readyBridges.find(bridge => bridge.bridgeId === id)?.hostname || id;
  // One whose agents were never listed is known only from the workspace. While it is being connected it is not away yet; a locked one has its own line.
  const never = (workspaceComputers ?? []).filter(computer => !computer.online && !computer.connecting && !computer.needsUnlock && computer.path !== "Reconnecting").map(computer => computer.bridgeId);
  const away = [...new Set([...offlineBridges.keys(), ...never])].filter(id => id !== own).map(name);
  const unlisted = readyBridges.map(bridge => bridge.bridgeId).filter(id => missingLists.get(id) === "failed").map(name);
  if (!away.length && !unlisted.length) return undefined;
  // The missing list first: trying again helps there. The news before the name, which a narrow bar cuts.
  const text = unlisted.length ? `${unlisted.length > 1 ? `${unlisted.length} lists missing` : `List missing: ${unlisted[0]}`}${away.length ? `, ${away.length} more` : ""}`
    : away.length > 1 ? `${away.length} computers offline` : `Offline: ${away[0]}`;
  return { text, detail: [unlisted.length > 0 && `The agents on ${and(unlisted)} could not be loaded.`, away.length > 0 && `${and(away)} ${away.length > 1 ? "are" : "is"} offline.`].filter(Boolean).join(" ") };
}
const and = (names: string[]) => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
